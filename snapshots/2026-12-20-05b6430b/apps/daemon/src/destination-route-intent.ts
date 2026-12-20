import { parseDestination, type DestinationRouteIntent, type RoutingDestination } from '@irp/routing';

const ROUTE_INTENTS: readonly DestinationRouteIntent[] = [
  'direct',
  'vpn-required',
  'vpn-preferred',
  'unknown',
];

/**
 * Attach only an explicitly compiled/observed route intent to a destination.
 * No geolocation, domain-list or traffic-class guess is made here. Invalid explicit
 * values throw so the caller can fail closed rather than silently choose a route.
 */
export const destinationWithRouteIntent = (
  destinationValue: string,
  intentValue: unknown,
): RoutingDestination => {
  const destination = parseDestination(destinationValue);
  if (intentValue === undefined) return destination;
  if (typeof intentValue !== 'string' || !ROUTE_INTENTS.includes(intentValue as DestinationRouteIntent))
    throw new Error('destination routeIntent must be direct, vpn-required, vpn-preferred or unknown');
  if (intentValue === 'unknown') return destination;
  return {
    ...destination,
    metadata: {
      ...(destination.metadata ?? {}),
      routeIntent: intentValue,
    },
  };
};
