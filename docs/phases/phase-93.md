# Phase 93 — Advanced Routing Control

## Status

**Implemented with exact-SHA CI evidence on main `73ce56669ab5ca0c2064489319a646409c7d2e27`.** Advanced ranking and bounded intent-derived route preferences are implemented in the canonical fabric selection boundary. Package unit tests pass under the successful CI on that SHA. This does not claim live traffic engineering or device-level routing validation.

## Objective

Provide policy-bounded advanced routing control that selects, ranks, and re-selects routes using existing fabric, intent, and safety mechanisms without introducing a parallel routing authority or decision engine.

## Dependencies

- Phase 88 — Multi-Path Connectivity Management
- Phase 89 — Gateway Intelligence & Selection
- Phase 90 — DNS / Tunnel / Proxy Orchestration Integration
- Phase 91 — Application-Aware Path Selection
- Phase 92 — Connectivity Service Assurance
- Phase 75 — Decision Orchestration
- Phase 77 — Safety, Rollback & Recovery Kernel

## Canonical owner

- `@irp/resilience-runtime` — fabric route selection, decision orchestration, safety-bounded re-selection
- Consumed by the bounded closed-loop controller
- Tests: resilience-runtime fabric and closed-loop tests

## Scope

- Extend existing fabric route selection with advanced ranking criteria (health, freshness, failure-domain diversity, application affinity, cost/latency proxies) while remaining pure and deterministic.
- Support intent-derived route preferences and constraints without new policy engines.
- Route any re-routing or failover through the existing safety kernel and closed-loop; no direct mutations.
- Preserve fail-closed behavior on stale, low-trust, or insufficiently diverse candidates.
- Expose routing decisions as auditable outcomes.

## Non-goals

- New routing protocol or data-plane implementation.
- Unbounded or continuous background route optimization outside closed-loop bounds.
- Predictive or ML-driven routing (later phases).
- Production multi-region or live traffic engineering evidence.

## Evidence map

| Criterion | Location |
|-----------|----------|
| Advanced route ranking by health/freshness/diversity/application affinity | `packages/resilience-runtime/tests/phase-93-advanced-routing.test.ts` |
| Intent-constrained route preference | same |
| Fail-closed on invalid intent, stale, or insufficient candidates | same |
| Re-routing remains within existing fabric.select / safety boundary | `packages/resilience-runtime/src/fabric.ts` |

## Acceptance criteria

1. Route selection can rank candidates using multiple fabric attributes without side effects.
2. Intent/policy constraints can influence ranking or filtering deterministically.
3. Insufficient or stale candidates cause fail-closed behavior.
4. Any routing change is routed through existing safety and closed-loop boundaries.
5. Unit tests covering ranking, constraint application, and fail-closed behavior pass.
6. Architecture guards continue to forbid competing routing or decision authorities.

## Verification boundary

- Package unit tests for `@irp/resilience-runtime`.
- Exact-SHA CI on main `73ce56669ab5ca0c2064489319a646409c7d2e27` (successful, including Validate repository and Linux gates).
- No claim of live advanced routing or traffic engineering until device/runtime validation exists.

## Rollback considerations

- Additive ranking/preference logic within existing fabric.select; disable by not compiling the corresponding intent constraints.
- Any future routing extension must be safe-by-default, disableable, and must not weaken closed-loop stop conditions or fabric integrity.

## Related issues

- Tracking: open roadmap workstream
- External blockers remain in issues #323 and hardware/provider gates

### Supported intent-routing vocabulary

The fabric consumes only these bounded, read-only compiled-intent values: target or
constraint `routing.application` (with `application`, `workload`, and `service`
target aliases), and numeric constraints `routing.maximumCost` and
`routing.minimumTrust`. `routing.preferredFailureDomain` and
`routing.requiredCapability` are also supported as singular deterministic
preferences. Unknown intent constraints are never interpreted as route authority.
Invalid numeric routing constraints fail selection closed. Fabric selection creates
audit evidence only; admission, transactions, mutations, verification, and recovery
remain owned by the existing canonical runtime and safety kernel.

Disposition: source and unit-test evidence complete; exact-SHA CI verified on main `73ce566`. External runtime/release gates remain open under #323.
