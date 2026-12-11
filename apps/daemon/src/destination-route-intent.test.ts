import { describe, expect, it } from 'vitest';
import { destinationWithRouteIntent } from './destination-route-intent.js';

describe('destinationWithRouteIntent', () => {
  it('preserves a validated explicit route intent for the canonical RoutingEngine', () => {
    expect(destinationWithRouteIntent('example.com', 'vpn-required')).toMatchObject({
      kind: 'hostname',
      value: 'example.com',
      metadata: { routeIntent: 'vpn-required' },
    });
    expect(destinationWithRouteIntent('192.0.2.10', 'direct')).toMatchObject({
      kind: 'ip',
      value: '192.0.2.10',
      metadata: { routeIntent: 'direct' },
    });
  });

  it('does not impose a path policy when intent is absent or explicitly unknown', () => {
    expect(destinationWithRouteIntent('example.com', undefined).metadata).toBeUndefined();
    expect(destinationWithRouteIntent('example.com', 'unknown').metadata).toBeUndefined();
  });

  it('fails closed for malformed explicit intent values', () => {
    expect(() => destinationWithRouteIntent('example.com', 'bypass')).toThrow(/routeIntent/);
    expect(() => destinationWithRouteIntent('example.com', 42)).toThrow(/routeIntent/);
  });
});
