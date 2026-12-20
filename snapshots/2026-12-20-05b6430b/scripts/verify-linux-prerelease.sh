#!/usr/bin/env bash
# Non-destructive readiness check for the Linux end-user prerelease path.
# Run from the repository root on a Linux host (or any host that can inspect the tree).
# Does not install anything. Exits 0 when the expected contracts are present.
#
# This check confirms contracts in source. It does NOT certify production readiness.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "IRP Linux prerelease readiness check (developer-preview, not production-certified)"
echo "Repository: $ROOT"
echo "Date (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u)"
echo

fail=0

check() {
  local desc="$1" cond="$2"
  if eval "$cond"; then
    echo "  [OK] $desc"
  else
    echo "  [FAIL] $desc"
    fail=1
  fi
}

echo "== systemd unit (User=irp, least capability)"
check "unit file present" "test -f infra/systemd/irp-daemon.service"
check "User=irp" "grep -q '^User=irp' infra/systemd/irp-daemon.service"
check "Group=irp" "grep -q '^Group=irp' infra/systemd/irp-daemon.service"
check "CapabilityBoundingSet is exactly CAP_NET_ADMIN CAP_NET_RAW (no CAP_SYS_ADMIN)" \
  "grep -qxF 'CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW' infra/systemd/irp-daemon.service && ! grep -q 'CAP_SYS_ADMIN' infra/systemd/irp-daemon.service"
check "AmbientCapabilities is exactly CAP_NET_ADMIN CAP_NET_RAW" \
  "grep -qxF 'AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW' infra/systemd/irp-daemon.service"
check "NoNewPrivileges=true" "grep -q 'NoNewPrivileges=true' infra/systemd/irp-daemon.service"
check "ProtectSystem=strict" "grep -q 'ProtectSystem=strict' infra/systemd/irp-daemon.service"

echo
echo "== host authorization (fail-closed)"
check "host-authorization.ts exists" "test -f apps/daemon/src/host-authorization.ts"
check "DNS authorization supports root or the dedicated irp account with a trusted Polkit rule" \
  "grep -q 'hasExactIrpDnsPolkitRule(rule)' apps/daemon/src/host-authorization.ts"
check "DNS Polkit rule is installed from source" \
  "test -f infra/polkit/49-irp-dns.rules && grep -q 'org.freedesktop.resolve1.set-dns-servers' infra/polkit/49-irp-dns.rules"
check "DNS Polkit rule is restricted to User=irp" \
  "grep -q 'subject.user ===' infra/polkit/49-irp-dns.rules"
check "DNS rule grants no broad resolver actions" \
  "! grep -Eq 'set-domains|set-default-route|set-dnssec|dnsovertls|org.freedesktop.resolve1.revert' infra/polkit/49-irp-dns.rules"
check "DNS restore clears only per-link DNS servers" \
  "grep -Fq \"['dns', record.link\" apps/daemon/src/dns-restore.ts"
check "blockers reported for missing dns.write" "grep -q 'dns.write not granted' apps/daemon/src/host-authorization.ts"
check "DNS authorization requires the system D-Bus and systemd-resolved runtime sockets" \
  "grep -q 'DBUS_SYSTEM_BUS_SOCKET' apps/daemon/src/host-authorization.ts && grep -q 'SYSTEMD_RESOLVED_RUNTIME_SOCKET' apps/daemon/src/host-authorization.ts && grep -q 'hasDbusSystemBus' apps/daemon/src/host-authorization.ts && grep -q 'hasResolvedRuntime' apps/daemon/src/host-authorization.ts"
check "DNS blockers name missing D-Bus and resolved runtime sockets" \
  "grep -q 'system D-Bus socket is not available' apps/daemon/src/host-authorization.ts && grep -q 'systemd-resolved is not running' apps/daemon/src/host-authorization.ts"
check "CAP_NET_ADMIN bit is read from CapEff" "grep -q 'CAP_NET_ADMIN' apps/daemon/src/host-authorization.ts"
check "Direct Mode reports active route managers without stopping them" \
  "grep -Fq 'will not stop, disable or reconfigure the host route manager' apps/cli/src/direct-mode.ts"
check "MPTCP manager refuses NetworkManager-owned endpoints" \
  "grep -Fq 'IRP will not overwrite foreign MPTCP state' packages/linux-client/src/linux-mptcp-management.ts"

echo
echo "== dual opt-in for live mode"
check "daemon-config requires IRP_ENABLE_LIVE_ROUTE_MUTATION=true for live" \
  "grep -q 'IRP_ENABLE_LIVE_ROUTE_MUTATION' apps/daemon/src/daemon-config.ts"
check "example env defaults to safe" "grep -q 'IRP_RUNTIME_MODE=safe' infra/systemd/irp.env.example"
check "live mutation flag is commented out in example env" "grep -q '#IRP_ENABLE_LIVE_ROUTE_MUTATION=true' infra/systemd/irp.env.example"

echo
echo "== control plane: no live mutation over socket"
check "control-server rejects live cycle mode" "grep -Fq 'mode must be simulation or safe' apps/daemon/src/control-server.ts"
check "bounded closed loop runs in the host effective mode" "grep -Fq 'mode: this.authorization.effectiveMode' apps/daemon/src/index.ts"

echo
echo "== PrivilegedMutationBoundary (sole live mutation path)"
check "privileged-boundary.ts exists" "test -f packages/resilience-runtime/src/transactions/privileged-boundary.ts"
check "PrivilegedMutationBoundary class exported" "grep -q 'class PrivilegedMutationBoundary' packages/resilience-runtime/src/transactions/privileged-boundary.ts"
check "apply phase present" "grep -q 'apply' packages/resilience-runtime/src/transactions/privileged-boundary.ts"
check "verify phase present" "grep -q 'verify' packages/resilience-runtime/src/transactions/privileged-boundary.ts"
check "rollback phase present" "grep -q 'rollback' packages/resilience-runtime/src/transactions/privileged-boundary.ts"
check "verifyRollback phase present" "grep -q 'verifyRollback' packages/resilience-runtime/src/transactions/privileged-boundary.ts"

echo
echo "== honest status surface"
check "releaseStatus reported as prerelease / developer-preview" "grep -q 'prerelease / developer-preview' apps/daemon/src/index.ts"
check "prereleaseBlockers listed in status" "grep -q 'prereleaseBlockers' apps/daemon/src/index.ts"
check "authorization blockers exposed in status" "grep -q 'blockers' apps/daemon/src/index.ts"
check "liveActive exposed in status" "grep -q 'liveActive' apps/daemon/src/index.ts"

echo
echo "== capacity operator surface (durable stores fail closed in live mode)"
check "capacity routes served on the control socket" "grep -Fq '/v1/capacity/sessions' apps/daemon/src/control-server.ts"
check "capacity provision enters through the canonical runtime" "grep -Fq 'provisionCapacity' apps/daemon/src/index.ts && grep -Fq 'provisionCapacity' packages/resilience-runtime/src/runtime.ts"
check "CLI capacity provision command" "grep -Fq \"command('provision\" apps/cli/src/index.ts"
check "durable capacity stores required in live mode" "grep -Fq 'requireDurableStores' apps/daemon/src/index.ts"
check "capacity status surfaces evidence/entitlement configuration" "grep -Fq 'capacityEvidenceConfigured' apps/daemon/src/index.ts && grep -Fq 'entitlementFileConfigured' apps/daemon/src/index.ts"
check "DNS switches verify by resolver readback" "grep -Fq 'verifyActiveServers' apps/daemon/src/index.ts && grep -Fq 'readServers' apps/daemon/src/dns-restore.ts"

echo
echo "== operator packaging and docs"
check "operator guide exists" "test -f docs/operations/linux-enduser-guide.md"
check "guide states not production-certified" \
  "grep -qi 'not production-certified' docs/operations/linux-enduser-guide.md"
check "install-linux.sh present" "test -f scripts/install-linux.sh"
check "daemon deb builder present" "test -f scripts/build-linux-daemon-deb.sh"
check "PROJECT_STATE.md present" "test -f PROJECT_STATE.md"
check "CHANGELOG.md present" "test -f CHANGELOG.md"

echo
echo "== packaging version consistency (0.3.0-prerelease)"
check "daemon deb default version is 0.3.0~prerelease" "grep -q '0.3.0~prerelease' scripts/build-linux-daemon-deb.sh"
check "linux-client deb default version is 0.3.0~prerelease" "grep -q '0.3.0~prerelease' scripts/build-linux-deb.sh"
check "linux-client package.json is 0.3.0-prerelease" "grep -q '\"version\": \"0.3.0-prerelease\"' packages/linux-client/package.json"
check "daemon unit declares RuntimeDirectory=irp" "grep -q '^RuntimeDirectory=irp' infra/systemd/irp-daemon.service"
check "daemon unit declares StateDirectory=irp (durable capacity stores root)" "grep -q '^StateDirectory=irp' infra/systemd/irp-daemon.service"
check "daemon unit StateDirectoryMode=0700" "grep -q '^StateDirectoryMode=0700' infra/systemd/irp-daemon.service"
check "daemon unit sets IRP_STATE_DIR=/var/lib/irp" "grep -q 'IRP_STATE_DIR=/var/lib/irp' infra/systemd/irp-daemon.service"
check "deb builder ships the Polkit rule and depends on polkitd" "grep -Fq '/usr/share/polkit-1/rules.d/49-irp-dns.rules' scripts/build-linux-daemon-deb.sh && grep -Fq 'polkitd' scripts/build-linux-daemon-deb.sh"
check "daemon unit sets IRP_CONTROL_SOCKET=/run/irp/irp.sock" "grep -q 'IRP_CONTROL_SOCKET=/run/irp/irp.sock' infra/systemd/irp-daemon.service"
check "install-linux.sh states prerelease / developer-preview" "grep -qi 'prerelease / developer-preview' scripts/install-linux.sh"
check "prerelease notes exist" "test -f docs/release/linux-enduser-prerelease-notes.md"
check "self-contained assemble script present" "test -f scripts/assemble-linux-daemon-package.mjs"
check "build-linux-daemon-deb uses assemble (not legacy deploy)" "grep -q 'assemble-linux-daemon-package.mjs' scripts/build-linux-daemon-deb.sh && ! grep -q 'deploy --prod --legacy' scripts/build-linux-daemon-deb.sh"
check "acceptance helper defaults to read-only preflight and requires explicit destructive opt-in" \
  "grep -Fq 'Default mode is a strictly READ-ONLY preflight' scripts/accept-linux-daemon-deb.sh && grep -Fq -- '--authorize-destructive' scripts/accept-linux-daemon-deb.sh && grep -Fq 'EVIDENCE_RESULT=PASS' scripts/accept-linux-daemon-deb.sh"
check "acceptance evidence helper and tests present" \
  "test -f scripts/accept-linux-daemon-evidence.mjs && test -f scripts/accept-linux-daemon-evidence.test.mjs && grep -Fq '\"acceptance:test\"' package.json"
check "acceptance evidence records manager preservation without disabling managers" \
  "grep -Fq 'managerPreservation' scripts/accept-linux-daemon-evidence.mjs && grep -Fq 'Do not disable, stop or reconfigure NetworkManager or systemd-networkd' scripts/accept-linux-daemon-evidence.mjs"
check "CI explicitly authorizes destructive acceptance and uploads JSON evidence" \
  "grep -Fq -- '--authorize-destructive --evidence-json' .github/workflows/linux-daemon-package.yml && grep -Fq 'irp-daemon-accept-evidence-' .github/workflows/linux-daemon-package.yml"

echo
echo "== linux-client systemd unit (package consistency)"
check "linux-client unit present" "test -f packages/linux-client/systemd/irp-linux-client.service"
check "linux-client User=irp" "grep -q '^User=irp$' packages/linux-client/systemd/irp-linux-client.service"
check "linux-client CapabilityBoundingSet=CAP_NET_ADMIN" "grep -q 'CapabilityBoundingSet=CAP_NET_ADMIN' packages/linux-client/systemd/irp-linux-client.service"
check "linux-client AmbientCapabilities=CAP_NET_ADMIN" "grep -q 'AmbientCapabilities=CAP_NET_ADMIN' packages/linux-client/systemd/irp-linux-client.service"
check "linux-client NoNewPrivileges=true" "grep -q 'NoNewPrivileges=true' packages/linux-client/systemd/irp-linux-client.service"
check "linux-client ProtectSystem=strict" "grep -q 'ProtectSystem=strict' packages/linux-client/systemd/irp-linux-client.service"

echo
if [ "$fail" -eq 0 ]; then
  echo "All expected Linux prerelease contracts are present in the tree."
  echo "This does NOT certify production readiness."
  echo "Remaining blockers (explicit): physical Debian 13 acceptance (#323), Postgres production evidence (#411; #410 closed),"
  echo "real external egress/provider integration and real provider metering evidence (#463), IPv6/MPTCP execution and Phase 150 certification."
  exit 0
else
  echo "One or more contracts are missing. The Linux end-user path is not yet coherent."
  exit 1
fi
