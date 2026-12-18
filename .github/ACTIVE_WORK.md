# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
- Reviewed main SHA: `7049cd96bf059d81ca494e224f10106bddc35141` (includes PR #658 lockfile + network-intelligence repair, merged). Exact-SHA CI on `7049cd96` is queued (runner backlog); not yet green on GitHub. The `ERR_PNPM_BROKEN_LOCKFILE` (duplicated `minimatch@11.0.13` + orphaned `eslint@10.16.0` snapshot refs) that failed every `pnpm install --frozen-lockfile` job on `05693673` (System Assurance run 50381309061) is fixed by #658 and verified locally: `pnpm install --frozen-lockfile` PASS, `pnpm production:assure` (System Assurance) PASS 6/6, typecheck 82/82, lint 82/82, daemon/linux-client/resilience-runtime/network-intelligence test suites all pass.
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices on main (in addition to those listed below): PR #658 (ci: repair broken lockfile and network-intelligence merge damage on `05693673`).
- **Local Linux validation against `7049cd96` (PR #658 source), namespace + disposable Debian 13 container evidence — not physical hardware:**
  - Packaged-daemon namespace soak (`scripts/soak-linux-daemon.mjs`, `unshare -n`, 10 min, 6 rounds): PASS — 6/6 failovers verified (max 5025 ms), 108 samples, 0 scheduler failures, 0 violations; 12/12 opt-in controlled-failback checks passed (dwell gate first return 134626 ms, probe gate 19062 ms); committed routes preserved across SIGKILL + restart; route journal + capacity/decision/incident state files persisted; RSS 98956–118264 KB, fds 99–100. Report: `/tmp/opencode/soak-report-1797630184.json`.
  - Debian 13 package lifecycle acceptance (`scripts/accept-linux-daemon-deb.sh` in Debian 13 systemd container, `IRP_ACCEPT_CREDENTIAL_WORKAROUND=1` for container systemd credential limitation): PASS — apt install with dependency resolution, root-owned no-symlink layout, `User=irp` + hardened systemd unit, CLI on PATH, `irp status` exit 3 before start / degraded after, 15s stability, restart, stop; config preserved across reinstall; credential root-only & never logged; gateway accepted on kernel WireGuard (handshake both sides, destination via tunnel, endpoint pinned), recovered after SIGKILL, reverted cleanly by operator (idempotent, survives restart), survives upgrade; remove/reinstall leaves no broken paths; purge removes user/group/state/config. Live systemd-resolved/DNS test skipped in this container (no external package mirror); Polkit rule file verified installed and scoped to `User=irp`/`SetLinkDNS` only. Report: `/tmp/opencode/acceptance-debian13-1797631244.log`.
  - DNS/Polkit integration suite (`apps/daemon/src/linux-dns-polkitt.integration.test.ts`, 15/15 tests pass in Debian 13 container with real systemd-resolved + polkitd + D-Bus): irp service account can SetLinkDNS via packaged Polkit rule; unauthorized identities denied ("Interactive authentication required"); DNS state changes on link and is restored; DnsRestoreJournal captures/readbacks/restores resolvers; daemon startup restore consumes pending journal record; restore failure keeps record and reports pending; no unauthorized DNS mutation. Daemon tests run as `irp` with `CAP_NET_ADMIN`. Container evidence only; not physical hardware.
- Open master/workstream trackers: #272, #323, #411, #463. #410 is CLOSED and must not be reopened without evidence of a regressed acceptance criterion.

## Current priority order

1. **Linux real usability and external validation (#323):** validate clean Debian 13 installation, daemon/systemd lifecycle, kernel/real-interface behavior, restart and interrupted-transaction recovery, operator revert, and a real runtime soak.
2. **Real alternate egress (#463):** choose and integrate an actual authorized provider/partner/community capacity source; connect discovery, entitlement, reservation, tunnel lifecycle, real metering, destination verification and release through the canonical runtime.
3. **API durability and hosted database (#410/#411):** #410's PostgreSQL repository implementation and integration suites were validated by the exact-SHA `Validate repository` job on `73ce566`; reconcile the tracker against its acceptance criteria. #411 remains separate owner-approved production database, pooling, backup and restore work.
4. Continue only with the smallest end-to-end work item that advances one of these outcomes.

Do not create a new phase or broad refactor as a substitute for closing a concrete integration gap.

## Active agent slots

| Slot | Role                            | Scope                                               | Rule                                             |
| ---- | ------------------------------- | --------------------------------------------------- | ------------------------------------------------ |
| A    | Linux implementation owner      | One Linux runtime/package issue                     | One owner per affected package/files             |
| B    | Runtime/CI verifier             | Exact-SHA CI, runtime and failure evidence          | May not weaken or skip required tests            |
| C    | Architecture reviewer           | Ownership, contracts and dependency direction       | Review before any architecture evolution         |
| D    | Egress integration owner        | #463 real capacity source/runtime path              | No synthetic provider, fake credentials or usage |
| E    | Documentation/integration owner | Current state, handoffs and cross-PR reconciliation | Never treat historical docs as current truth     |

Slots are coordination roles, not a requirement to launch five agents. Use only the smallest number of agents needed.

## Coordination rules

- One agent owns a file/package at a time. Announce scope and inspect existing branches/PRs before editing.
- Every task must identify the user-visible outcome, canonical owner, current implementation gap, non-goals and acceptance evidence.
- The canonical architecture is in `docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md`; do not create a competing control plane or decision authority.
- Read `AGENTS.md`, `PROJECT_STATE.md`, this file, `.github/AGENT_PROTOCOL.md`, `docs/PRODUCT_GOALS.md` and the relevant subsystem/phase contract before work.
- Check current `main`, open PRs, issue state and exact-SHA CI. Do not rely on an agent's pasted summary or stale SHA.
- Extend existing canonical owners. Search for current implementation and consumers before adding abstractions or files.
- Keep changes narrow; no unrelated formatting, cosmetic redesign, speculative frameworks or duplicate documentation.
- A green build or unit test is not proof of runtime, hardware, external-provider or production readiness.
- Never claim a capability from source presence, mocks, simulations or test fixtures alone.
- Keep Vercel/deployment work out of the Linux critical path unless the owner explicitly changes priorities.
- Agents may commit/push feature branches and open PRs when authorized. No merge, release, tag, production deployment, paid infrastructure activation or provider purchase without explicit owner approval.
- If a task needs hardware, external credentials, paid services, destructive network changes or an architecture decision, isolate the blocker and report it; do not silently substitute a mock.
- Every handoff must include base/head SHA, PR, exact tests/CI, runtime evidence, known limitations and the next concrete dependency.

## Current active change

- **Branch `feature/issue-463-multi-gateway-wireguard-failover`** (base `fba34f89`, issue #463): enrolled multi-gateway WireGuard selection — host-held enrollment file with per-gateway endpoint/peer key/credential/interface, owner consent (`enabled`) and operator trust (`trusted`); one WireGuard provider per gateway behind one authorized-provider tunnel plane; gateway plane decoupled gateway id from underlay source id with legacy behavior preserved; enrollment re-read each synchronize with removal = revocation. New required namespace E2E (`gateway-two-gateways.integration.test.ts` in the `linux-gateway-e2e` job + manifest) proves peer-observed egress, measured switch on owner stop, and revoked-gateway refusal. Operator surface: `irp gateway list|validate`. Local evidence (Node 24, namespace): resilience-runtime 1167 passed, gateway-registry 147 passed, tunnel 47 passed, linux-client 311 passed, daemon 203 passed, CLI 49 passed; two-gateway + legacy egress/chain + one daemon gateway E2E scenario passed under `unshare`; architecture check, eslint and per-package tsc clean. Not pushed/merged; physical hardware, a real gateway provider and hosted PostgreSQL remain external blockers. Direct Mode (PR #630) is merged on main; Docker Publish stays red at the fail-closed Trivy gate.
- **Merged PR #630** (record): Direct Mode delivery, fast failover wake, capacity operator activation, live DNS readback verification, fail-closed control channel fix. Exact-SHA CI status for `fba34f89` is recorded in the baseline above.
- Dependabot alert clearance on branch `fix/dependabot-security-alerts` (base main `4a8253230ca468d7b8e306676003c94e26bf3f30`): clears all 10 open Dependabot alerts (2 critical `tinypool`, 8 moderate `vitest`/`@vitest/mocker`/`glob`/`minimatch`) by updating parents within existing ranges — workspace overrides `vitest`/`@vitest/coverage-v8` 3.2.7 → 4.1.12 (root/metrics exact pins aligned; tinypool and the test-exclude/glob@10/minimatch@9 path leave the graph) and `@fastify/static` 10.1.5 → 10.1.12 (glob ^14 → minimatch ^11.0.8), plus `typescript-eslint` updated within `^8.72.2` to the latest 8.x (minimatch ^11.0.1). Lockfile regenerated with pnpm 11.21.0. Local evidence: `pnpm audit` 0 vulnerabilities (was 2 critical + 8 moderate); full turbo test 88/88 tasks under vitest 4.1.12; typecheck 82/82; lint 82/82; `pnpm validate`, `architecture:check`/`guards` clean; daemon build clean. The `@opentelemetry/api` peer warning (`pnpm peers check`) is pre-existing and unchanged. Dependabot's own grouped update run on `4a825323` failed (manifest-only bump against the overrides) and is superseded by this branch.
- Read-only Supabase verification confirms 9/9 migrations and `DeviceCommand` with RLS/policy already present; do not reapply migrations or recreate tables. The `irp_runtime` role still needs an owner-set password. The connected Vercel account exposes no IRP project, so production variables/readiness remain unverified.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
- Read-only Supabase verification confirms 9/9 migrations and `DeviceCommand` with RLS/policy already present; do not reapply migrations or recreate tables. The `irp_runtime` role still needs an owner-set password. The connected Vercel account exposes no IRP project, so production variables/readiness remain unverified.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md` section 4). Do not represent namespace or container evidence as hardware evidence.
