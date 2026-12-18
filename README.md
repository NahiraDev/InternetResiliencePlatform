# Internet Resilience Platform (IRP)

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E=24-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-11.21.0-F69220.svg?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-first-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**IRP is a local-first autonomous network operating system.** It is being built to observe and diagnose host connectivity, choose authorized paths for destinations and workloads, apply bounded and reversible network changes, verify real outcomes, and recover safely when a path fails.

IRP is not simply a VPN client, DNS switcher, monitoring dashboard or AI chatbot. Its goal is to make connectivity reliable while avoiding unnecessary routing changes, latency, overhead and manual intervention.

## Product mission and current truth

- **Full product goals:** [docs/PRODUCT_GOALS.md](docs/PRODUCT_GOALS.md)
- **Current verified implementation and blockers:** [PROJECT_STATE.md](PROJECT_STATE.md)
- **Current work ownership and priorities:** [.github/ACTIVE_WORK.md](.github/ACTIVE_WORK.md)
- **Agent contribution rules:** [AGENTS.md](AGENTS.md) and [.github/AGENT_PROTOCOL.md](.github/AGENT_PROTOCOL.md)
- **Canonical architecture:** [Superplatform Reference Architecture](docs/architecture/IRP-SUPERPLATFORM-REFERENCE-ARCHITECTURE.md)
- **Linux gateway/tunnel behavior:** [Gateway and tunnel architecture](docs/architecture/gateway-and-tunnel-architecture.md)
- **Current post-v1 planning:** [Master Roadmap V2](docs/roadmap/MASTER_ROADMAP_V2.md)

**Immediate delivery target:** Linux Full Client on Debian-based Linux, with Debian 13 as the reference platform. The repository is currently **prerelease / developer-preview** and is **not production-certified**. Do not infer production readiness from a green CI run or source-code presence.

The latest reviewed main baseline recorded by the project is `2e66b96d6e60c523f3c8d4eeadf33fc995b7cdd8` (PR #640 merge, 2026-12-18). Exact-SHA CI on that main baseline did not pass: two required Linux jobs failed (gateway end-to-end and packaged failback soak). The fixes are on branch `fix/linux-gateway-e2e-and-failback-soak` and were verified on exact head `9070e87eac9b4dc779f68ad0730b6076c5eb1bb3` by CI run [50362260878](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362260878) (all five jobs) and Linux Daemon Package run [50362267434](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362267434) (reproducible `.deb`, clean Debian 13 systemd install, packaged namespace soak); the branch is not merged and no image or release was published. Always re-check the live main SHA and exact-SHA checks before making implementation or release decisions; [PROJECT_STATE.md](PROJECT_STATE.md) records the last reconciliation and current branch/CI status.

## Product behavior being built

The intended control loop is:

```text
Observe → Measure → Correlate → Diagnose → Generate strategies
        → Decide → Policy / Authorization / Security / Safety
        → Plan / Reserve → Apply transactionally
        → Verify destination outcome → Commit or Roll back
        → Recover → Learn → Observe again
```

The long-term product should support destination-aware direct/local and international paths, multiple uplinks, and real authorized alternate egress without requiring the user to personally own a VPS. An alternate international route still requires a real reachable provider, partner/community gateway or independent uplink; software cannot manufacture bandwidth when no alternate path exists. MPTCP observation must not be described as active multipath or packet bonding.

## Architecture invariants

- `@irp/resilience-runtime` is the sole canonical production orchestration authority.
- Linux and future host clients use the canonical runtime composition and inject platform adapters.
- API, CLI, web, desktop, mobile, plugins and AI do not bypass the canonical policy/security/safety/transaction boundary.
- AI is advisory only.
- Important mutations require real outcome verification and rollback/recovery semantics.
- Never fabricate provider inventory, credentials, usage, throughput, latency or success.
- Extend existing canonical owners; do not create duplicate control planes, decision engines, registries, planners or transaction executors.

## Linux operator entry point

Before installing or enabling live behavior, read:

- [Linux end-user guide](docs/operations/linux-enduser-guide.md)
- [Running the daemon](docs/operations/running-the-daemon.md)
- [Platform verification status](docs/operations/platform-verification.md)
- [Linux primary platform contract](docs/release/linux-primary-platform.md)

Safe/observe-only behavior is the default. Live network mutation requires explicit opt-in and authorization. DNS writes remain fail-closed when the required host privilege is unavailable. Follow the operator revert/recovery instructions; do not manually delete IRP-managed routes or tunnel interfaces.

## Development

Requirements and supported tool versions are maintained in the repository's package metadata and [development guide](docs/development.md).

From the repository root:

```bash
pnpm install
pnpm validate
pnpm validate:docs
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

For Linux-specific package and runtime checks, consult [Linux operations](docs/operations/) and the relevant CI workflows. Privileged network tests must run only in their documented isolated environment.

## Repository map

```text
apps/                 API, daemon, web and CLI entry points
packages/             Runtime, connectivity, routing, gateway, tunnel and domain packages
clients/              Native platform clients
docs/                 Product, architecture, operations, phase and audit documentation
.github/              CI contracts, agent protocol and coordination
scripts/              Validation, packaging and repository automation
ops/                  Operational and deployment contracts
examples/             Runnable examples
```

## Important status caveat

Current capability status, known blockers, exact main SHA and evidence classification are maintained in [PROJECT_STATE.md](PROJECT_STATE.md). Roadmaps and phase documents describe intended structure and historical work; they do not prove that a capability is connected to a production runtime or verified on real hardware.

## License

Apache-2.0 — see [LICENSE](LICENSE).
