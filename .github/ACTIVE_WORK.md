# Active Work

Canonical coordination record for parallel agents. Keep this file short and factual. Detailed product intent lives in [`docs/PRODUCT_GOALS.md`](../docs/PRODUCT_GOALS.md); verified implementation truth lives in [`PROJECT_STATE.md`](../PROJECT_STATE.md).

## Current baseline

- Repository: `NahiraDev/InternetResiliencePlatform`
- Default branch: `main`
- Reviewed main SHA: `baa91479e436e33d3f36a4c3f4d8a35fda7ae976` (merge of PR #659 feature/linux-dns-polkit-integration). Previous baseline `7049cd96` (PR #658) is ancestor. Exact-SHA CI on the new head is pending/queued.
- Product status: prerelease / developer-preview; not production-certified.
- Immediate delivery target: real Linux Full Client, Debian 13 reference platform.
- Canonical production orchestration authority: `@irp/resilience-runtime`.
- Latest merged slices: PR #659 (DNS/Polkit readiness fail-closed, acceptance evidence tooling, NetworkManager preservation notes), PR #658 (lockfile repair).
- **Container/namespace evidence (not physical hardware):** DNS/Polkit integration suite 15/15 pass in disposable Debian 13 with real systemd-resolved + polkitd + D-Bus; packaged acceptance and namespace soak previously green on ancestor commits. Physical Debian 13 hardware (#323) and real provider egress (#463) remain external blockers.
- Open master/workstream trackers: #272, #323, #411, #463.
- Open PRs: #660 (runtime lab readiness diagnostics, dirty/conflicted), #661 (core integration evidence gate, dirty/conflicted).

## Current priority order

1. **Linux real usability and external validation (#323):** validate clean Debian 13 installation, daemon/systemd lifecycle, kernel/real-interface behavior, restart and interrupted-transaction recovery, operator revert, and a real runtime soak.
2. **Real alternate egress (#463):** choose and integrate an actual authorized provider/partner/community capacity source; connect discovery, entitlement, reservation, tunnel lifecycle, real metering, destination verification and release through the canonical runtime.
3. **API durability and hosted database (#411):** owner-approved production database, pooling, backup and restore work.
4. Resolve or supersede conflicted open PRs #660/#661 after verifying unique value, then continue smallest end-to-end work that advances the above.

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

- Merged: feature/linux-dns-polkit-integration (PR #659) into main at `baa91479`. DNS readiness fails closed without system D-Bus and systemd-resolved runtime sockets; Direct Mode notes active NetworkManager/systemd-networkd without mutating them; MPTCP ownership refusal for NetworkManager-owned endpoints; acceptance defaults to read-only preflight with explicit destructive opt-in and JSON evidence.
- Open conflicted PRs requiring resolution or supersession: #660, #661.
- Physical-device acceptance and a real egress provider remain external tasks (see `PROJECT_STATE.md`). Do not represent namespace or container evidence as hardware evidence.
