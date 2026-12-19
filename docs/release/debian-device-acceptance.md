# Debian 13 Physical Device Acceptance

**Status: NOT YET EXECUTED ON PHYSICAL HARDWARE.** This is the operator runbook and evidence contract for the first Linux release candidate; completing the CI workflows does not complete this checklist.

## Reference target

- OS: Debian 13 (trixie)
- Architecture: amd64
- Package: `irp-daemon_<version>_amd64.deb`
- Service: `irp-daemon.service`
- Runtime: Node.js 24+ (the packaged daemon carries its runtime dependencies)
- Service identity: dedicated non-root `irp` user/group
- Initial operating mode: safe/observe-only

This runbook concerns the packaged daemon (`irp-daemon`). The separate _Linux Primary Device_ CI job also validates the `@irp/linux-client` package/service; its success must not be confused with physical acceptance of the daemon.

## Evidence already available from CI

Keep these evidence classes separate:

1. **Linux Primary Device CI:** Debian 13 build-container checks for the Linux client, its package contract, typecheck/lint/tests/build and smoke test.
2. **Linux Daemon Package CI:** builds the self-contained daemon `.deb`; a disposable Debian 13 systemd container runs the package acceptance helper (install, service lifecycle, same-artifact package replacement/reinstall including a simulated earlier symlinked layout, removal and purge). The helper defaults to a read-only preflight that captures baseline JSON; host mutation requires explicit `--authorize-destructive` (or `IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1`), and CI passes that flag and uploads the resulting evidence JSON. This does not establish a version-to-version production upgrade or hardware acceptance.
3. **Network-namespace E2E/soak:** tests route and tunnel behavior in disposable namespaces. The packaged daemon soak deliberately refuses to run outside an isolated network namespace.
4. **Physical device:** still pending. Only this runbook's real-device evidence can close the device-level release gate.

The latest exact-SHA branch evidence is for `fix/linux-gateway-e2e-and-failback-soak` head `9070e87eac9b4dc779f68ad0730b6076c5eb1bb3`: `CI` ([run 50362260878](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362260878)) and `Linux Daemon Package` ([run 50362267434](https://github.com/NahiraDev/InternetResiliencePlatform/actions/runs/50362267434)) passed all jobs on 2026-12-18, including the packaged namespace soak (9/9 failovers, max 5033 ms, 137 samples, 0 scheduler failures, 12/12 opt-in failback checks, 0 violations). Main `2e66b96d` had failed the two Linux jobs; the branch is not merged and these remain isolated namespace/container evidence, not physical hardware. Re-check the linked GitHub Actions runs for any newer head before starting a device session.

## Safety and test-host requirements

- Use a dedicated, disposable Debian 13 amd64 device or a restorable disk image. Do **not** run the destructive package acceptance script on a daily-use workstation, production server or a device whose network access you cannot recover locally.
- Have local console access or a separately tested out-of-band recovery path before any live route test. Do not rely on the uplink being tested for recovery.
- Back up any existing IRP configuration/state and record the original route and DNS state before install.
- Use two genuinely independent, already-working uplinks for failover testing (for example, Ethernet plus a separate tether). Two veth interfaces or two interfaces sharing the same upstream are not independent physical-uplink evidence.
- Never paste private keys, provider credentials, bearer tokens or unredacted user data into the report.

## 1. Capture the target and baseline

Record the test date/time, device model, NIC models, firmware if relevant, Debian release, kernel, architecture, Node version, systemd version and network manager. Capture:

```bash
cat /etc/os-release
uname -a
dpkg --print-architecture
node --version
systemctl --version
ip -br link
ip -4 route show table main
ip -6 route show table main
resolvectl status 2>&1 || true
systemctl is-active NetworkManager systemd-networkd 2>&1 || true
```

Record which uplink is active, which routes/DNS were present before IRP, whether WireGuard kernel support exists, and whether both candidate uplinks can independently reach the chosen probe service.

## 2. Verify and install the exact package

Use the package and checksum produced by the same exact-SHA Linux Daemon Package workflow. Record the workflow run URL, artifact name, package version and SHA-256. Verify the checksum before installation:

```bash
sha256sum -c irp-daemon_<version>_amd64.deb.sha256
dpkg-deb --info irp-daemon_<version>_amd64.deb
sudo apt install ./irp-daemon_<version>_amd64.deb
sudo systemctl status irp-daemon --no-pager
sudo irp status
```

Acceptance:

- package installs from the artifact, not a source checkout;
- `irp-daemon.service` is enabled and starts;
- process runs as `irp`, not root;
- `systemctl show irp-daemon -p CapabilityBoundingSet -p AmbientCapabilities` reports `CAP_NET_ADMIN CAP_NET_RAW` and no `CAP_SYS_ADMIN` (`CAP_NET_RAW` is used only for the marked gateway underlay ICMP probe);
- status is reachable and reports safe/observe-only mode;
- no route or DNS mutation occurs merely because the package was installed;
- no secrets or tunnel credentials are silently generated or enabled by default.

## 3. Reboot and service recovery

- Reboot the device.
- Confirm the service returns active and `sudo irp status` responds.
- Confirm the original default route, foreign routes and DNS configuration are not unexpectedly changed.
- Restart the service with `sudo systemctl restart irp-daemon`; verify it returns healthy and the status socket is reachable.
- Record journal output and any recovery/blocker state:

```bash
sudo systemctl is-active irp-daemon
sudo systemctl show irp-daemon -p MainPID -p NRestarts
sudo irp status
sudo journalctl -u irp-daemon -b --no-pager
```

Do not create a crash during an active host mutation unless the test plan has a console recovery path and the operator explicitly intends to exercise transaction recovery.

## 4. Interface, route and DNS observation

With the daemon still in safe mode:

- verify it discovers all expected physical interfaces and their link state;
- verify reported routes match `ip route` and do not claim ownership of foreign routes;
- verify reported DNS state matches the host resolver;
- verify normal connectivity observation remains available;
- verify unavailable capabilities are reported as blockers, not as successful operations.

The shipped service runs as `User=irp`; DNS write under that identity is limited to the exact packaged root-owned Polkit rule (`org.freedesktop.resolve1.set-dns-servers` only) and stays fail-closed without it. Readiness also requires `resolvectl`, the system D-Bus socket (`/run/dbus/system_bus_socket`) and the systemd-resolved runtime socket (`/run/systemd/resolve/io.systemd.Resolve`); a missing socket is reported as an authorization blocker and no DNS mutation is attempted. Do not work around this by running the entire daemon as root.

## 5. Real two-uplink failover/failback (controlled maintenance window)

This is the only section that mutates the host default route. It is optional until the operator has confirmed console recovery, independent uplinks, the exact probe destination and explicit authorization.

The current implementation manages the IPv4 and/or IPv6 default route in the main table; the two families are independent and may each be enabled alone or both together. It does not implement policy routing or per-destination split routing. Each family is off by default and requires at least two real interface names and a TCP probe endpoint (IPv4 or IPv6 literal) independently reachable through each uplink of that family. The documented IPv4 controls are:

- `IRP_UPLINK_FAILOVER_ENABLED=1`
- `IRP_UPLINK_FAILOVER_INTERFACES=<preferred>,<secondary>`
- `IRP_UPLINK_FAILOVER_PROBE_HOST=<IPv4-address>`
- `IRP_UPLINK_FAILOVER_PROBE_PORT=<TCP-port>`
- optional `IRP_UPLINK_FAILOVER_FAILURE_THRESHOLD` (default 2)

The independent IPv6 controls are:

- `IRP_UPLINK_FAILOVER_IPV6_ENABLED=1`
- `IRP_UPLINK_FAILOVER_IPV6_INTERFACES=<preferred>,<secondary>`
- `IRP_UPLINK_FAILOVER_IPV6_PROBE_HOST=<IPv6-address>`
- `IRP_UPLINK_FAILOVER_IPV6_PROBE_PORT=<TCP-port>`
- optional `IRP_UPLINK_FAILOVER_IPV6_FAILURE_THRESHOLD` (default 2)

Both families require `IRP_RUNTIME_MODE=live` and `IRP_ENABLE_LIVE_ROUTE_MUTATION=true`, plus effective `CAP_NET_ADMIN`. `IRP_GATEWAY_SELECTION_ENABLED` must remain disabled; uplink failover and gateway selection both manage routes and cannot be enabled together.

Only after reviewing the original routes and the recovery plan:

1. Enable the above settings for the chosen family (IPv4, IPv6 or both) in the approved test configuration and restart the service.
2. Verify status reports live authorization and the intended two interfaces for each enabled family; do not proceed if any blocker remains.
3. With the preferred uplink's physical link still up, interrupt only its upstream path to the configured probe and confirm that family's default route moves to the secondary path and the post-change destination probe succeeds. Repeat separately for each enabled family: testing IPv4 does not prove IPv6 (or vice versa).
4. Restore the preferred upstream and record behavior with that family's failback disabled (the default): the route must not move back automatically.
5. In a separate run, explicitly test controlled failback with `IRP_UPLINK_FAILBACK_ENABLED=1` (or `IRP_UPLINK_FAILBACK_IPV6_ENABLED=1`), success threshold 3 and dwell 120000 ms. Confirm the route for that family does not return until both the repeated-probe gate and dwell gate pass.
6. Test physical link-down separately. The kernel may already move traffic when a link disappears; this is not evidence that IRP's upstream-health failover ran.
7. Confirm no foreign default route in either family is removed/modified, only one IRP-owned route exists per enabled family, and status reports the owned routes accurately. Local uplink failover has no operator revert command; after stopping the daemon, remove an IRP-owned route manually as described in [Uplink failover](../operations/linux-uplink-failover.md).
8. Restore the original configuration and confirm final route and DNS state.

Stop immediately and use local console recovery if route state differs from the expected transaction or connectivity cannot be independently verified. IRP never stops, disables or reconfigures NetworkManager or systemd-networkd; Direct Mode reports an active route manager as a note, and acceptance evidence records their before/after active states under `managerPreservation`. Do not test NetworkManager/systemd-networkd interactions on a host where losing connectivity would strand the operator.

## 6. Upgrade, removal and reinstall

On the disposable acceptance target:

- upgrade to a newer package from the same controlled build process;
- confirm `/etc/irp/irp.env` and intended credentials are preserved across upgrade;
- confirm the service restarts and returns to the expected safe/live state;
- remove the package and verify the service stops;
- reinstall and verify the package returns to a clean working state;
- test purge only after preserving any configuration/state that must be retained.

`scripts/accept-linux-daemon-deb.sh` has two modes:

- **Read-only preflight (default):** validates the target, package identity, host cleanliness, required tools and DNS/Polkit prerequisites, and prints/writes baseline JSON (OS/kernel/architecture, interfaces, routes, DNS including D-Bus/resolved sockets, NetworkManager/systemd-networkd/systemd-resolved states, installed packages and tools). It changes nothing and exits 0 for `READY` or 1 for `BLOCKED`:

  ```bash
  bash scripts/accept-linux-daemon-deb.sh \
    --evidence-json /tmp/irp-accept-preflight.json \
    irp-daemon_<version>_amd64.deb
  ```

- **Destructive package acceptance (explicit opt-in):** requires `--authorize-destructive` or `IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1`; it installs, exercises, removes and purges the package, and writes JSON evidence (`preflight` baseline, `events`, `summary`, `hostAfter`, `managerPreservation`) to `--evidence-json <path>` (default `/tmp/irp-accept-evidence-<epoch>.json`). Run it only on a disposable target with a recoverable image, as root, with `IRP_ACCEPT_REQUIRE_SYSTEMD=1` (and, for CI-style gateway coverage, `IRP_ACCEPT_REQUIRE_GATEWAY=1`):

  ```bash
  sudo IRP_ACCEPT_REQUIRE_SYSTEMD=1 IRP_ACCEPT_REQUIRE_GATEWAY=1 \
    bash scripts/accept-linux-daemon-deb.sh --authorize-destructive \
    --evidence-json /tmp/irp-accept-evidence.json \
    irp-daemon_<version>_amd64.deb
  ```

Its gateway checks use a namespace lab; they do not prove physical uplink failover. It never stops, disables or reconfigures NetworkManager or systemd-networkd, and records their before/after state separately from systemd-resolved.

## 7. Physical host soak

The packaged `scripts/soak-linux-daemon.mjs` harness intentionally refuses to run outside an isolated network namespace so it cannot change the operator's host networking. Do not bypass that guard.

For physical acceptance, leave the packaged daemon running on the target device under its intended systemd unit and collect:

- total duration and start/end timestamps;
- daemon restarts, crashes, socket availability and status transitions;
- memory/file-descriptor trend;
- route/DNS snapshots before, during and after the soak;
- each observed physical uplink event and recovery result;
- operator intervention and any unexplained connectivity loss.

A manually observed host soak must be labelled as such and must not be represented as the automated namespace soak report.

## Evidence record (complete for every device run)

- Result: PASS / FAIL / BLOCKED
- Device model and NICs:
- Debian 13 release / kernel / architecture:
- Network manager and resolver:
- Package version / SHA-256:
- Main commit SHA and GitHub workflow run URLs:
- Physical uplinks and their independent upstreams:
- Original and final route/DNS snapshots:
- Install / reboot / restart / diagnostics / upgrade / remove results:
- Acceptance JSON evidence (preflight baseline, events, summary, hostAfter, managerPreservation):
- NetworkManager/systemd-networkd before/after state (untouched):
- Failover and failback configuration (redact sensitive values):
- Start/end time and soak duration:
- Relevant redacted journal excerpt and attached logs:
- Failures, recovery actions and operator:
- Reviewer and acceptance date:

## Release rule

The physical-device gate remains **OPEN** until a real Debian 13 amd64 run has reproducible evidence for installation, reboot persistence, daemon recovery, interface/route/DNS observation, real uplink behavior where two independent links are available, package lifecycle and a host soak. Namespace CI, a systemd container, a test fixture or documentation alone cannot close it. Kernel WireGuard must be explicitly recorded as kernel-backed on the target kernel if gateway-mode release evidence depends on it.
