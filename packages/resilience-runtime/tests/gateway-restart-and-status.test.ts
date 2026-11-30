/**
 * What a gateway plane does with the record a previous process left behind, and what it is
 * allowed to claim. Real tunnels and routes are covered by the namespace tests.
 */
import { describe, expect, it } from 'vitest';
import { ConnectivityManager } from '@irp/connectivity';
import {
  GatewayRegistrySelectionPlane,
  type GatewayTransactionRecord,
  type GatewayTransactionStore,
} from '../src/index.js';

const memoryStore = (initial?: GatewayTransactionRecord) => {
  let record = initial;
  const store: GatewayTransactionStore = {
    read: () => record,
    write: (next) => {
      record = next;
    },
    clear: () => {
      record = undefined;
    },
  };
  return { store, current: () => record };
};

const record = (state: GatewayTransactionRecord['state']): GatewayTransactionRecord => ({
  schemaVersion: 1,
  state,
  gatewayId: 'gw',
  interfaceName: 'irpwg0',
  updatedAt: new Date().toISOString(),
});

const plane = (store: GatewayTransactionStore, tunnel: { present: boolean }) =>
  new GatewayRegistrySelectionPlane(new ConnectivityManager(), {
    enabled: true,
    transactionStore: store,
    tunnelRemoved: async () => !tunnel.present,
  });

describe('gateway recovery', () => {
  it('changes nothing without live authority and says it is pending', async () => {
    const memory = memoryStore(record('establishing'));
    const tunnel = { present: true };
    let discarded = false;
    const report = await plane(memory.store, tunnel).recover({
      allowMutation: false,
      discardOrphan: async () => (discarded = true),
    });
    expect(report.outcome).toBe('pending');
    expect(discarded).toBe(false);
    expect(memory.current()).toBeDefined();
  });

  it('keeps the record when leftover state cannot be removed', async () => {
    const memory = memoryStore(record('establishing'));
    const report = await plane(memory.store, { present: true }).recover({
      allowMutation: true,
      discardOrphan: async () => false,
    });
    expect(report.outcome).toBe('failed');
    expect(memory.current()).toBeDefined();
  });

  it('discards a committed record whose interface no longer exists', async () => {
    const memory = memoryStore(record('committed'));
    const report = await plane(memory.store, { present: false }).recover({ allowMutation: true });
    expect(report.outcome).toBe('discarded-stale');
    expect(memory.current()).toBeUndefined();
  });

  it('reports configured but neither connected nor operational before anything is established', async () => {
    const status = await plane(memoryStore().store, { present: false }).status();
    expect(status.configured).toBe(true);
    expect(status.connectedGatewayId).toBeUndefined();
    expect(status.operationalGatewayId).toBeUndefined();
    expect(status.committedGatewayId).toBeUndefined();
  });
});
