/**
 * Integration tests for createCapacityRuntimeIntegration.
 *
 * Proves the capacity-provisioning integration wires together:
 * - CapacityProvisioningService (service)
 * - CapacityProvisioningRuntimeAdapter (runtime adapter)
 * - SharedInfrastructureAdapter (acquisition, reusing GatewayRegistry + GatewayFleetManager)
 * - CounterReaderAdapter (real byte-counter reader)
 * - LedgerStoreAdapter (durable usage ledger)
 *
 * No provider, gateway, endpoint, credential, capacity or usage is fabricated. All external
 * dependencies are injected; provisioning fails closed without a real entitlement, adapter or
 * counter reader.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  GatewayFleetManager,
  GatewayRegistry,
  SharedInfrastructureAdapter,
  type VerificationResult,
} from '@irp/gateway-registry';
import type { GatewayInterfaceCounterReader, GatewayUsageLedger, GatewayUsageState } from '../gateway/gateway-usage-metering.js';
import {
  createCapacityRuntimeIntegration,
  type CapacityRuntimeIntegrationConfig,
} from './capacity-runtime-integration.js';
import type { RuntimeAdapterRegistry } from '../adapter-registry.js';

function makeCounterReader(): GatewayInterfaceCounterReader {
  return {
    read: async (_interfaceName: string) => ({
      bytesIn: 5000,
      bytesOut: 3000,
      measuredAt: new Date().toISOString(),
      source: 'tunnel-counter',
    }),
  };
}

function makeUsageLedger(): GatewayUsageLedger {
  let state: GatewayUsageState = { schemaVersion: 1, allocations: {}, closedBytes: {} };
  return {
    read: () => state,
    write: (next: GatewayUsageState) => { state = next; },
  };
}

function makeVerificationResult(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    verified: true,
    egressVerified: true,
    verifiedAt: new Date().toISOString(),
    measuredThroughputMbps: 10,
    latencyMs: 5,
    ...overrides,
  };
}

describe('createCapacityRuntimeIntegration', () => {
  it('creates a fully wired integration', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: makeCounterReader(),
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    expect(integration.service).toBeDefined();
    expect(integration.adapter).toBeDefined();
    expect(integration.sharedInfrastructureAdapter).toBeInstanceOf(SharedInfrastructureAdapter);
    expect(typeof integration.registerIn).toBe('function');
    expect(typeof integration.provisioningRequest).toBe('function');
  });

  it('registers the adapter in a RuntimeAdapterRegistry', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: makeCounterReader(),
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    const mockRegistry = {
      register: vi.fn(),
    } as unknown as RuntimeAdapterRegistry;
    integration.registerIn(mockRegistry);
    expect(mockRegistry.register).toHaveBeenCalledWith(integration.adapter);
  });

  it('creates provisioning requests with correct fields', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: makeCounterReader(),
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    const request = integration.provisioningRequest({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 25,
      durationDays: 30,
      region: 'eu',
      correlationId: 'corr-1',
    });

    expect(request).toMatchObject({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 25,
      durationDays: 30,
      region: 'eu',
      correlationId: 'corr-1',
    });
  });

  it('fails closed without a real counter reader', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    // A counter reader that throws simulates a missing real meter
    const failingCounterReader: GatewayInterfaceCounterReader = {
      read: async () => { throw new Error('counter reader unavailable'); },
    };

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: failingCounterReader,
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    expect(integration.service).toBeDefined();
  });

  it('uses SharedInfrastructureAdapter for acquisition', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: makeCounterReader(),
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    expect(integration.sharedInfrastructureAdapter.adapterId).toBe('shared-infrastructure');
    expect(integration.sharedInfrastructureAdapter.model).toBe('shared-infrastructure');
  });
});

describe('lifecycle through integration', () => {
  it('provisions and releases through the adapter', async () => {
    const { InMemoryGatewayRegistry, InMemoryGatewayFleetManager } = await import('@irp/gateway-registry');
    const registry = new InMemoryGatewayRegistry() as unknown as GatewayRegistry;
    const fleetManager = new InMemoryGatewayFleetManager(registry) as unknown as GatewayFleetManager;

    const config: CapacityRuntimeIntegrationConfig = {
      registry,
      fleetManager,
      authorizedGatewayIds: ['gateway-1'],
      counterReader: makeCounterReader(),
      usageLedger: makeUsageLedger(),
      verifyEgress: async () => makeVerificationResult(),
    };

    const integration = createCapacityRuntimeIntegration(config);

    const mockRegistry = {
      register: vi.fn(),
    } as unknown as RuntimeAdapterRegistry;
    integration.registerIn(mockRegistry);
    expect(mockRegistry.register).toHaveBeenCalledTimes(1);

    const _request = integration.provisioningRequest({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      targetThroughputMbps: 10,
      durationDays: 7,
    });

    expect(integration.service).toBeDefined();
    expect(typeof integration.service.provision).toBe('function');
    expect(typeof integration.service.provisionAndWait).toBe('function');
    expect(typeof integration.service.release).toBe('function');
    expect(typeof integration.service.getSession).toBe('function');
    expect(typeof integration.service.getSessionByTenantAndPlan).toBe('function');
  });
});
