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

**Live repository status (2026-12-23):** main is `63cc480ee745022784a365dc5465247cb95f6343`; PR #708 (documentation reconciliation) and PR #709 (two Linux DNS-probe test assertions) are now open against this baseline; neither is merged. PR #700 (destination-aware Linux HTTPS path scoring) and PR #707 (first candidate-interface `resolvectl` DNS attempt) are merged. PR #707 is a partial DNS slice, not full resolver-path recovery.

Exact-main CI run [51287396529](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396529) is **failing** in two Linux client assertions added with #701 (`linux-https-destination-probe.test.ts`, lines 481 and 506: expected `reachable`, received `ok`). The same run's namespace E2E, gateway E2E and architecture jobs passed. [System Assurance](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396257), [Runtime Lab](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396108) and [Linux Daemon Package](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/51287396252) succeeded on the same SHA. Vercel deployment is separately blocked and is not the local Linux gate.

Open delivery trackers: #272 (master mission), #323 (physical Linux and final evidence), #411 (deferred hosted database operations), #463 (real authorized international egress), #701 (complete destination-bound DNS/recovery), and #702 (managed community TCP transport). The repository remains **prerelease / developer-preview** and is **not production-certified**. Do not infer the finished no-touch international-access experience from merged source, a tunnel process, a green package build or namespace tests.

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
