# Capacity and Egress Security Review (Issue #463, Gate G10)

**Status:** in-repository review completed — external provider-terms and owner sign-off pending.
**Review date:** 2026-12-21
**Reviewed base:** `feature/issue-463-capacity-auto-replacement` at `c410c055` plus uncommitted G6/G8/G10 source work on that branch.
**Scope:** the in-repository capacity acquisition/provisioning, entitlement, metering and operator-surface code paths added for issue #463, including the tenant-facing one-click capacity API (gate G8) and the durable capacity audit sink (gate G10). This review does **not** certify a real provider, tunnel or external egress; gate G9 (real-environment evidence) remains blocked and separate.

This review is evidence for gate **G10** of #463 ("credential isolation, provider-term compliance, community-node trust/quarantine, tenant isolation, audit trail, fail-closed behavior"). It records what the current code enforces, which regression tests prove it, and which risks remain external. It does not change the canonical architecture or introduce a new authority.

## 1. Controls and evidence

### 1.1 Fail-closed admission (no invented capacity)

- `packages/gateway-registry/src/capacity-admission.ts` is the single read-only admission rule for "may this gateway be offered as consumable capacity now". It refuses with explicit codes `not-active`, `not-trusted`, `no-provider`, `no-capacity-evidence`, `no-tunnel-credential`, `unsupported-protocol`, `evidence-stale`, `evidence-expired`, `evidence-invalid`, `not-in-fleet`, `fleet-not-active`, `under-maintenance`, `no-headroom`, `no-entitlement`.
- `packages/gateway-registry/src/shared-infrastructure-adapter.ts` no longer synthesizes offers, endpoints, credentials, latency or throughput; a missing or stale fact is a refusal.
- Regression tests: `packages/gateway-registry/src/capacity-admission.test.ts` (including "never invents capacity: an offer carries only what the evidence states"), `packages/gateway-registry/src/shared-infrastructure-adapter.test.ts` ("discovers offers only from authorized, active, trusted gateways with fresh evidence and fleet headroom", "rejects stale provider capacity evidence", "rejects capacity evidence that does not contain its terms and provenance", "acquires only the current canonical offer and uses its real endpoint and host-held credential reference", "rejects a tampered offer gateway ID", "preserves a failed real egress verification instead of reporting success", "rejects measured throughput below the advertised capacity class").

### 1.2 Entitlement and tenant isolation

- `packages/gateway-registry/src/entitlement-admission.ts` (`evaluateEntitlementAdmission`) checks exact scope equality, status, expiry and quota before any reservation, using `entitlement.usedBytes + locallyMeteredBytes` (measured bytes only; never plan estimates).
- Quota exhaustion, revoked or expired entitlements are release triggers (`ENTITLEMENT_REVOCATION_CODES`), so an ineligible tenant loses its established gateway rather than continuing to consume capacity.
- `packages/resilience-runtime/src/capacity/capacity-provisioning-runtime-adapter.ts` resolves a session for execution only when its `tenantId` and `planId` match the request (exact correlation preferred); it never substitutes another session for the same tenant/plan, and never an arbitrary tenant's session.
- Regression tests: `packages/gateway-registry/src/entitlement-admission.test.ts`; `packages/resilience-runtime/src/capacity/capacity-provisioning-recovery.test.ts` ("CapacityProvisioningService idempotency and tenant/plan ambiguity", including rejection of ambiguous `getSessionByTenantAndPlan`); `packages/resilience-runtime/src/capacity/capacity-provisioning.test.ts`.

### 1.3 Credential isolation

- Provider/partner credentials are referenced, never embedded: `CapacityOffer.termsRef` and the host-held `credentialRef` are opaque references. The gateway enrollment file requires `credentialRef` to be a simple systemd credential name (`packages/linux-client/src/linux-gateway-enrollment.ts`), and the WireGuard provider reads the private key only from `CREDENTIALS_DIRECTORY` loaded by systemd (`packages/linux-client/src/linux-wireguard.ts`), never from process environment.
- The daemon control socket directory is created `0700` and the socket `0600` by default (`apps/daemon/src/control-server.ts`), and it never accepts a live-execution request over the socket; live mode is daemon configuration only.
- The operator-facing capacity projection (`apps/daemon/src/capacity-control.ts`, `summarizeCapacitySession`) is an explicit allowlist: it omits `tunnelConfig`, `acquisitionResult.credentialsRef`, provider metadata, allocation `fencingToken`, `operationalProof` and `usageBaseline`. Security regression tests were added in `apps/daemon/src/capacity-control.test.ts`: sensitive canaries (credential ref, tunnel private/preshared keys, provider API key/metadata token, fencing token) must not appear in the serialized summary, and every projection level must expose only its whitelisted keys (the strict key assertions also fail if a future field is added without review).
- Capacity mutations over the control socket require the daemon to be running with `authorization.liveActive` (`assertCapacityMutationAuthorized`, `apps/daemon/src/index.ts`); otherwise the request is refused with 403.

### 1.4 Community-node trust, consent and quarantine

- Community/shared gateways participate only through explicit operator/owner enrollment with `enabled` and `trusted` flags; admission refuses untrusted, inactive or stale records. Re-reading the enrollment file makes removal or untrusting a revocation (`packages/linux-client/src/linux-gateway-enrollment.test.ts`).
- Two-gateway namespace E2E (`packages/linux-client/src/gateway-two-gateways.integration.test.ts`, run by the `linux-gateway-e2e` CI job) verifies peer-observed egress, measured switch on owner stop and refusal of a revoked gateway. This is namespace evidence, not public-provider capacity.

### 1.5 Audit trail

- Capacity operator actions emit runtime audit events: `daemon.capacity-provision`, `daemon.capacity-release-failed`, `daemon.capacity-release`, `daemon.capacity-rollback`, `daemon.capacity-recovery`, `daemon.capacity-replace` (`apps/daemon/src/index.ts`). Payloads contain identifiers, state, outcome and counts; they do not include tunnel configuration, credentials or fencing tokens.
- Emission is best-effort after the mutation commits so a lost audit event never masks a committed or cleaned-up outcome; the returned operator response still carries the outcome.
- **Durable audit sink (issue #463 gate G10):** `FileCapacityAuditLog` (`apps/daemon/src/capacity-audit-log.ts`) appends each emitted capacity event as fsync'd JSON-lines to `<stateDirectory>/capacity-audit.jsonl` (owner-only 0600), complementing the runtime's bounded in-memory `EvidencePreservingEventSink` which loses the trail on restart. It adds no authority and is not a second event bus — it only records the curated, non-sensitive events the daemon already emitted; corrupt/torn lines are skipped on read, never fabricated. Regression tests: `apps/daemon/src/capacity-audit-log.test.ts` (6 tests) plus a daemon host integration test proving `emitCapacityEvent` persists to `capacity-audit.jsonl` (`apps/daemon/src/index.test.ts`).
- Session lifecycle transitions remain inside `@irp/resilience-runtime` transactions (privileged mutation boundary with epoch fencing and rollback verification).

### 1.6 Provider terms

- `termsRef` is mandatory (non-empty) on `CapacityOffer` validation (`packages/gateway-registry/src/capacity-contracts.ts`) and on gateway service capacity profiles (`packages/gateway-registry/src/index.ts`); a profile without terms is refused and never offered. The operator projection surfaces `termsRef` so an operator can inspect which terms govern an active offer.
- No code auto-accepts provider terms, purchases capacity or activates a paid provider.

## 2. Residual risks and open items

| Item | Disposition |
| --- | --- |
| Provider/partner contract and terms review for an actual capacity source | **External / owner action.** Must be completed for the chosen provider before #463 can close; the code only enforces that a terms reference exists and is preserved. |
| Durable, centralized audit sink for capacity events | **Built locally (G10).** `FileCapacityAuditLog` persists capacity events to `<stateDirectory>/capacity-audit.jsonl` (owner-only 0600, fsync before append). Cloud control-plane audit upload/orchestration remains part of the unbuilt cloud control-plane work in `PROJECT_STATE.md` §4. |
| One-click customer activation surface (G8) | **Evidenced in source/tests.** `apps/api/src/capacity-api.ts` provides `POST /api/v1/capacity/provision` plus read routes (`GET /api/v1/capacity`, `GET /api/v1/capacity/sessions`, `GET /api/v1/capacity/sessions/:id`). Tenant id is derived server-side from the authenticated principal (`org:` / `principal:`). Caller-supplied tenant values are never trusted. Optional `deviceId` is verified against the `Device` table (fail closed). Provisioning delegates to the daemon over the control socket (`POST /v1/capacity/provision`); the API never calls the capacity service directly. Panel UI: `apps/web/index.html` + `apps/web/src/app.js` member `member-capacity` view. Regression tests: `apps/api/src/capacity-api.test.ts`, `apps/api/src/unified-product-api.test.ts` (`capacity.provision` manifest entry). No real provider session has been operated; G9 remains blocked. |
| Real provider-backed tunnel → external destination → measured throughput (G6 outcome result / G9) | **Blocked externally.** No authorized provider, credentials or physical Linux host evidence exists; namespace and unit tests prove only the tested namespace behavior. |
| Physical host acceptance (#323) | **Blocked externally** (hardware). |

## 3. How to re-verify

```bash
pnpm --filter @irp/gateway-registry test -- capacity-admission.test.ts entitlement-admission.test.ts shared-infrastructure-adapter.test.ts
pnpm --filter @irp/resilience-runtime test -- capacity-provisioning.test.ts capacity-provisioning-recovery.test.ts
pnpm --filter @irp/daemon test -- capacity-control.test.ts capacity-audit-log.test.ts
pnpm --filter @irp/linux-client test -- linux-gateway-enrollment.test.ts
pnpm --filter @irp/api test -- capacity-api.test.ts unified-product-api.test.ts
pnpm --filter @irp/web test
```

## 4. Conclusion

In-repository G10 controls (fail-closed admission, measured-only entitlement, credential references and redacted operator projection, tenant/plan-scoped session ownership, enrollment trust/revocation, capacity audit events with durable `FileCapacityAuditLog` sink, required terms reference) are implemented and covered by the tests listed above. G8 (tenant-facing one-click capacity surface) is implemented in source and tests, with no privileged work in the interface layer — all privileged provisioning is delegated to the daemon control socket and the canonical `@irp/resilience-runtime` mutation boundary. G10 is **not** fully closed until an actual provider's terms/contract are reviewed and signed off by the owner and cloud-deployed audit upload exists. Keep #463 open.
