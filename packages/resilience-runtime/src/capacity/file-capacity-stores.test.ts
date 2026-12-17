import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Allocation, Entitlement } from '@irp/gateway-registry';
import {
  FileAllocationStore,
  FileEntitlementStore,
  FileProvisioningSessionStore,
} from './file-capacity-stores.js';
import {
  CapacityProvisioningService,
  InMemoryProvisioningSessionStore,
  type CapacityProvisioningDependencies,
  type ProvisioningSession,
} from './capacity-provisioning.js';

const entitlement = (overrides: Partial<Entitlement> = {}): Entitlement => ({
  entitlementId: 'ent-1',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  scope: 'bandwidth.mbps.10.region.us',
  quotaBytes: 1_000,
  usedBytes: 0,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  renewal: { autoRenew: false },
  status: 'active',
  ...overrides,
});

const allocation = (overrides: Partial<Allocation> = {}): Allocation => ({
  allocationId: 'alloc-1',
  offerId: 'offer-1',
  entitlementId: 'ent-1',
  tenantId: 'tenant-1',
  reservedThroughputMbps: 10,
  reservedBytes: 1_000,
  startAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  fencingToken: 'fence-1',
  decisionEpoch: 1,
  status: 'reserved',
  ...overrides,
});

const session = (overrides: Partial<ProvisioningSession> = {}): ProvisioningSession => ({
  sessionId: 'session-1',
  tenantId: 'tenant-1',
  planId: 'plan-1',
  state: 'ACTIVE',
  decisionEpoch: 1,
  correlationId: 'corr-1',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'irp-capacity-stores-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('FileEntitlementStore', () => {
  it('persists entitlements and measured usage across a restart', async () => {
    const path = join(dir, 'entitlements.jsonl');
    const store = new FileEntitlementStore(path);
    await store.put(entitlement());
    await store.updateUsage('ent-1', 400);
    store.close();

    const reopened = new FileEntitlementStore(path);
    expect(await reopened.get('ent-1')).toMatchObject({ usedBytes: 400, status: 'active' });

    await reopened.updateUsage('ent-1', 600);
    reopened.close();

    const again = new FileEntitlementStore(path);
    expect(await again.get('ent-1')).toMatchObject({ usedBytes: 1_000, status: 'exhausted' });
    expect(
      await again.getByTenantAndScope('tenant-1', 'bandwidth.mbps.10.region.us'),
    ).toMatchObject({ entitlementId: 'ent-1', usedBytes: 1_000 });
    again.close();
  });

  it('fails instead of silently dropping usage for an unknown entitlement', async () => {
    const store = new FileEntitlementStore(join(dir, 'entitlements.jsonl'));
    await expect(store.updateUsage('missing', 1)).rejects.toThrow(/no entitlement missing/);
    store.close();
  });

  it('reconciles cumulative ledger totals idempotently and survives a restart', async () => {
    const path = join(dir, 'entitlements.jsonl');
    const store = new FileEntitlementStore(path);
    await store.put(entitlement({ quotaBytes: 0 }));
    await store.reconcileUsage('ent-1', 'alloc-1', 400);
    await store.reconcileUsage('ent-1', 'alloc-1', 400);
    expect(await store.get('ent-1')).toMatchObject({ usedBytes: 400 });
    store.close();

    const reopened = new FileEntitlementStore(path);
    // Replaying the same ledger total after a crash must not charge it twice.
    await reopened.reconcileUsage('ent-1', 'alloc-1', 400);
    expect(await reopened.get('ent-1')).toMatchObject({ usedBytes: 400 });
    await reopened.reconcileUsage('ent-1', 'alloc-1', 650);
    expect(await reopened.get('ent-1')).toMatchObject({ usedBytes: 650 });
    // The reconciliation sidecar is internal and never leaks through the public contract.
    expect(await reopened.get('ent-1')).not.toHaveProperty('appliedUsageByAllocation');
    await expect(reopened.reconcileUsage('ent-1', 'alloc-1', 500)).rejects.toThrow(
      /below the already applied total/,
    );
    reopened.close();
  });
});

describe('FileAllocationStore', () => {
  it('persists reservations and releases across a restart', async () => {
    const path = join(dir, 'allocations.jsonl');
    const store = new FileAllocationStore(path);
    await store.put(allocation());
    store.close();

    const reopened = new FileAllocationStore(path);
    expect(await reopened.get('alloc-1')).toMatchObject({ status: 'reserved' });
    await reopened.release('alloc-1');
    reopened.close();

    const again = new FileAllocationStore(path);
    expect(await again.get('alloc-1')).toMatchObject({ status: 'released' });
    await expect(again.release('missing')).rejects.toThrow(/no allocation missing/);
    again.close();
  });
});

describe('FileProvisioningSessionStore', () => {
  it('persists sessions and resolves the exact correlation id after a restart', async () => {
    const path = join(dir, 'sessions.jsonl');
    const store = new FileProvisioningSessionStore(path);
    // Target is written first; tenant/plan lookup alone would return the newer session.
    await store.put(session({ sessionId: 'session-target', correlationId: 'corr-target' }));
    await store.put(session({ sessionId: 'session-other', correlationId: 'corr-other' }));
    store.close();

    const reopened = new FileProvisioningSessionStore(path);
    expect(await reopened.findByTenantAndPlan('tenant-1', 'plan-1')).toMatchObject({
      sessionId: 'session-other',
    });
    expect(await reopened.findByCorrelationId('corr-target')).toMatchObject({
      sessionId: 'session-target',
    });
    reopened.close();
  });

  it('returns copies so callers cannot mutate durable state without put', async () => {
    const store = new FileProvisioningSessionStore(join(dir, 'sessions.jsonl'));
    await store.put(session());
    const first = await store.get('session-1');
    first!.state = 'FAILED';
    expect(await store.get('session-1')).toMatchObject({ state: 'ACTIVE' });
    store.close();
  });

  it('lists every session for a tenant/plan so ambiguity is visible', async () => {
    const store = new FileProvisioningSessionStore(join(dir, 'sessions.jsonl'));
    await store.put(session({ sessionId: 'session-a', correlationId: 'corr-a' }));
    await store.put(session({ sessionId: 'session-b', correlationId: 'corr-b' }));
    await store.put(session({ sessionId: 'session-c', planId: 'plan-2' }));

    const rows = await store.findAllByTenantAndPlan('tenant-1', 'plan-1');

    expect(rows.map((row) => row.sessionId).sort()).toEqual(['session-a', 'session-b']);
    store.close();
  });

  it('fails closed on a corrupt middle record instead of dropping durable session state', () => {
    const path = join(dir, 'sessions.jsonl');
    const store = new FileProvisioningSessionStore(path);
    store.close();
    writeFileSync(path, `${JSON.stringify(session())}\n{ corrupt\n${JSON.stringify(session({ sessionId: 'session-2' }))}\n`);

    expect(() => new FileProvisioningSessionStore(path)).toThrow(/unreadable record on line 2/);
  });

  it('lists the latest persisted row per session for restart recovery', async () => {
    const store = new FileProvisioningSessionStore(join(dir, 'sessions.jsonl'));
    await store.put(session({ sessionId: 'session-1', state: 'PROVISIONED' }));
    await store.put(session({ sessionId: 'session-1', state: 'ACTIVE' }));
    await store.put(session({ sessionId: 'session-2', state: 'RELEASED' }));
    const rows = await store.list();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.sessionId === 'session-1')).toMatchObject({ state: 'ACTIVE' });
    store.close();
  });

  it('lets the service resolve the exact correlation id rather than the newest tenant/plan session', async () => {
    const path = join(dir, 'sessions.jsonl');
    const store = new FileProvisioningSessionStore(path);
    await store.put(session({ sessionId: 'session-target', correlationId: 'corr-target' }));
    await store.put(session({ sessionId: 'session-other', correlationId: 'corr-other' }));
    store.close();

    const reopened = new FileProvisioningSessionStore(path);
    const service = new CapacityProvisioningService({
      sessionStore: reopened,
    } as unknown as CapacityProvisioningDependencies);

    await expect(
      service.getSessionByCorrelationId('corr-target', 'tenant-1', 'plan-1'),
    ).resolves.toMatchObject({ sessionId: 'session-target' });
    reopened.close();
  });

  it('does not let a newer terminal session hide an older active session', async () => {
    const path = join(dir, 'sessions-ambiguity.jsonl');
    const store = new FileProvisioningSessionStore(path);
    await store.put(session({ sessionId: 'session-active', state: 'ACTIVE' }));
    await store.put(session({ sessionId: 'session-failed', state: 'FAILED' }));
    store.close();

    const reopened = new FileProvisioningSessionStore(path);
    const service = new CapacityProvisioningService({
      sessionStore: reopened,
    } as unknown as CapacityProvisioningDependencies);
    await expect(service.getSessionByTenantAndPlan('tenant-1', 'plan-1')).resolves.toMatchObject({
      sessionId: 'session-active',
    });
    reopened.close();
  });

  it('reports ambiguity instead of choosing among multiple active sessions', async () => {
    const path = join(dir, 'sessions-multiple.jsonl');
    const store = new FileProvisioningSessionStore(path);
    await store.put(session({ sessionId: 'session-active-1', correlationId: 'corr-a' }));
    await store.put(session({ sessionId: 'session-active-2', correlationId: 'corr-b' }));
    store.close();

    const reopened = new FileProvisioningSessionStore(path);
    const service = new CapacityProvisioningService({
      sessionStore: reopened,
    } as unknown as CapacityProvisioningDependencies);
    await expect(service.getSessionByTenantAndPlan('tenant-1', 'plan-1')).rejects.toThrow(
      /multiple active provisioning sessions/,
    );
    reopened.close();
  });

  it('returns undefined for terminal-only history and equivalent results from file and memory stores', async () => {
    const path = join(dir, 'sessions-terminal.jsonl');
    const fileStore = new FileProvisioningSessionStore(path);
    await fileStore.put(session({ sessionId: 'session-released', state: 'RELEASED' }));
    const memoryStore = new InMemoryProvisioningSessionStore();
    await memoryStore.put(session({ sessionId: 'session-released', state: 'RELEASED' }));

    const fileService = new CapacityProvisioningService({
      sessionStore: fileStore,
    } as unknown as CapacityProvisioningDependencies);
    const memoryService = new CapacityProvisioningService({
      sessionStore: memoryStore,
    } as unknown as CapacityProvisioningDependencies);
    await expect(
      fileService.getSessionByTenantAndPlan('tenant-1', 'plan-1'),
    ).resolves.toBeUndefined();
    await expect(
      memoryService.getSessionByTenantAndPlan('tenant-1', 'plan-1'),
    ).resolves.toBeUndefined();
    fileStore.close();
  });
});
