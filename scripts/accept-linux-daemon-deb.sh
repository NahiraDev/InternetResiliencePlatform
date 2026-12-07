#!/usr/bin/env bash
# Acceptance test for the irp-daemon Debian package. DESTRUCTIVE: installs,
# removes and purges the package on this host, so run it only on a disposable
# machine that has no source checkout (CI: .github/workflows/linux-daemon-package.yml).
#
# Usage (as root): accept-linux-daemon-deb.sh <irp-daemon.deb>
#   IRP_ACCEPT_REQUIRE_SYSTEMD=1  fail unless systemd is available (otherwise the
#                                 daemon is started by hand and the unit is NOT verified)
#   IRP_ACCEPT_ABSENT=<path>      assert this build checkout is not present
#   IRP_ACCEPT_REQUIRE_GATEWAY=1  fail (instead of skipping) if the gateway section cannot run
#   IRP_ACCEPT_GATEWAY=0          skip the gateway section
#   IRP_ACCEPT_WG_SHIM=<dir>      test-only `ip` shim serving WireGuard via wireguard-go when the
#                                 kernel has no module (result is labelled userspace)
#   IRP_ACCEPT_USE_APT=0          install with dpkg -i (dependencies must already be present)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEB="$(readlink -f "${1:?usage: accept-linux-daemon-deb.sh <irp-daemon.deb>}")"
DAEMON=/usr/lib/irp/daemon
CLI=/usr/lib/irp/cli
UNIT=/usr/lib/systemd/system/irp-daemon.service
ENV_FILE=/etc/irp/irp.env
WORK="$(mktemp -d)"
cd / # never resolve anything relative to the caller's directory

pass() { printf 'PASS  %s\n' "$*"; }
fail() {
  printf 'FAIL  %s\n' "$*" >&2
  if [ -d /run/systemd/system ]; then journalctl -u irp-daemon -n 80 --no-pager >&2 || true; fi
  [ -f "$WORK/daemon.log" ] && tail -n 80 "$WORK/daemon.log" >&2
  exit 1
}

[ "$(id -u)" = 0 ] || fail 'must run as root'
if [ -n "${IRP_ACCEPT_ABSENT:-}" ]; then
  [ ! -e "$IRP_ACCEPT_ABSENT" ] || fail "build checkout is still present: $IRP_ACCEPT_ABSENT"
  pass "build checkout absent: $IRP_ACCEPT_ABSENT"
fi
[ ! -e /usr/lib/irp/daemon ] || fail 'host is not clean: /usr/lib/irp/daemon already exists'
[ ! -e "$ENV_FILE" ] || fail "host is not clean: $ENV_FILE already exists"
SYSTEMD=0
if [ -d /run/systemd/system ]; then SYSTEMD=1; fi
if [ "$SYSTEMD" = 0 ] && [ "${IRP_ACCEPT_REQUIRE_SYSTEMD:-0}" = 1 ]; then fail 'systemd required but not running'; fi

echo "== host: $(. /etc/os-release && echo "$PRETTY_NAME"), node $(/usr/bin/node --version), systemd=$SYSTEMD"
echo "== package: $(basename "$DEB") $(sha256sum "$DEB" | cut -d' ' -f1)"

echo '== package contents'
dpkg-deb -c "$DEB" >"$WORK/contents"
links="$(awk '$1 ~ /^l/' "$WORK/contents")"
[ -z "$links" ] || fail "package contains symlinks:\n$(printf '%s\n' "$links" | head -20)"
pass "no symlinks among $(wc -l <"$WORK/contents") package entries"

check_installed_tree() {
  [ -z "$(find /usr/lib/irp/daemon /usr/lib/irp/cli -type l -print -quit)" ] || fail 'installed tree contains symlinks'
  # Every declared runtime dependency must resolve inside the app's own directory,
  # and the entry points plus every @irp package must actually import.
  for app in "$DAEMON" "$CLI"; do
    APP="$app" /usr/bin/node --input-type=module <<'JS' || fail "module resolution failed for $app"
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const app = process.env.APP;
const read = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const lookup = (from, name) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dir === app) return null;
  }
};
const seen = new Set();
const missing = [];
const visit = (dir) => {
  if (seen.has(dir)) return;
  seen.add(dir);
  const manifest = read(dir);
  const optional = manifest.optionalDependencies ?? {};
  const peers = Object.keys(manifest.peerDependencies ?? {}).filter(
    (name) => !manifest.peerDependenciesMeta?.[name]?.optional,
  );
  for (const name of [...Object.keys(manifest.dependencies ?? {}), ...peers]) {
    if (name in optional) continue;
    const found = lookup(dir, name);
    if (found) visit(found);
    else if (!peers.includes(name)) missing.push(`${manifest.name} -> ${name}`);
  }
};
visit(app);
if (missing.length) throw new Error(`unresolved: ${missing.join(', ')}`);
const own = readdirSync(join(app, 'node_modules/@irp'));
for (const name of own) {
  const dir = join(app, 'node_modules/@irp', name);
  const { main = 'dist/index.js' } = read(dir);
  await import(pathToFileURL(join(dir, main)).href);
}
await import(pathToFileURL(join(app, 'dist/index.js')).href);
console.log(`PASS  ${app}: ${seen.size - 1} dependencies resolve, ${own.length} @irp packages and the entry point import`);
process.exit(0);
JS
  done
}

check_cli() {
  [ "$(command -v irp)" = /usr/bin/irp ] || fail 'irp is not on PATH at /usr/bin/irp'
  irp --help >"$WORK/help" || fail 'irp --help failed'
  grep -q 'status' "$WORK/help" || fail 'irp --help does not list status'
  irp config >"$WORK/config" || fail 'irp config failed'
  /usr/bin/node -e 'JSON.parse(require("fs").readFileSync(process.argv[1]))' "$WORK/config" || fail 'irp config is not JSON'
  pass 'CLI starts, lists commands and prints its configuration'
}

# $1 = expected: down | up
check_status() {
  local rc=0
  irp status >"$WORK/status" 2>"$WORK/status.err" || rc=$?
  if [ "$1" = down ]; then
    [ "$rc" = 3 ] || fail "irp status with no daemon: expected exit 3, got $rc: $(cat "$WORK/status.err")"
    grep -q 'systemctl start irp-daemon' "$WORK/status.err" || fail 'unreachable message has no start hint'
    return
  fi
  # 0 healthy, 2 degraded, 4 last decision blocked: all mean the daemon answered.
  case "$rc" in 0 | 2 | 4) ;; *) return 1 ;; esac
  /usr/bin/node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1]));process.exit(s.reachable===true?0:1)' "$WORK/status" || return 1
  STATUS_RC=$rc
}

wait_up() {
  for _ in $(seq 1 60); do
    if check_status up; then return 0; fi
    sleep 1
  done
  fail "daemon did not answer irp status within 60s: $(cat "$WORK/status.err")"
}

echo '== install'
# apt resolves the package's declared dependencies (wireguard-tools, iproute2, ...): a clean host
# must not need them pre-installed. dpkg -i is the fallback where no package archive is reachable.
if [ "${IRP_ACCEPT_USE_APT:-1}" = 1 ] && command -v apt-get >/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$DEB" || fail 'apt-get install failed'
else
  dpkg -i "$DEB"
fi
dpkg-query -W -f='${Status}\n' irp-daemon | grep -qx 'install ok installed' || fail 'package not installed'
check_installed_tree
pass 'installed tree has no symlinks and every module resolves'
check_cli
[ "$(stat -c '%U:%G %a' "$ENV_FILE")" = 'root:irp 640' ] || fail "unexpected $ENV_FILE ownership"
[ "$(stat -c '%U:%G %a' /var/lib/irp)" = 'irp:irp 750' ] || fail 'unexpected /var/lib/irp ownership'
[ -z "$(find /usr/lib/irp /usr/bin/irp "$UNIT" \( ! -user root -o -perm /022 \) -print -quit)" ] || fail 'package files not root-owned or are writable by others'
pass 'ownership and permissions'

echo '== gateway provisioning files'
[ -x /usr/bin/irp-provision-wireguard-key ] || fail 'irp-provision-wireguard-key missing'
[ -f /usr/share/doc/irp-daemon/debian-wireguard-gateway.md ] || fail 'gateway doc missing'
dpkg-query -W -f='${Depends}\n' irp-daemon | grep -q 'wireguard-tools' || fail 'wireguard-tools is not a dependency'
command -v wg >/dev/null || fail 'wg not installed by the dependency'
[ ! -e /etc/credstore/irp-wireguard-key ] || fail 'the package must not create a credential'
! grep -Eq '^(IRP_TUNNEL_ENABLED|IRP_WIREGUARD_[A-Z_]+|IRP_GATEWAY_[A-Z_]+)=' "$ENV_FILE" || fail 'gateway enabled by default'
pass 'provisioning tool and doc installed, wireguard-tools required, gateway off by default'

echo '== narrowly scoped DNS Polkit authorization'
DNS_POLKIT_RULE=/usr/share/polkit-1/rules.d/49-irp-dns.rules
[ -f "$DNS_POLKIT_RULE" ] || fail 'IRP DNS Polkit rule missing'
dpkg-query -W -f='${Status}\n' polkitd | grep -qx 'install ok installed' || fail 'polkitd is not installed'
grep -Fq 'subject.user === "irp"' "$DNS_POLKIT_RULE" || fail 'DNS rule is not scoped to the irp account'
grep -Fq 'org.freedesktop.resolve1.set-dns-servers' "$DNS_POLKIT_RULE" || fail 'DNS rule does not name SetLinkDNS'
! grep -Eq 'set-domains|set-default-route|set-dnssec|dnsovertls|org.freedesktop.resolve1.revert' "$DNS_POLKIT_RULE" || fail 'DNS rule grants broader resolver actions'
[ "$(stat -c '%U:%G %a' "$DNS_POLKIT_RULE")" = 'root:root 644' ] || fail 'DNS Polkit rule is not root-owned and read-only to the service account'
pass 'polkitd installed; only User=irp may call systemd-resolved SetLinkDNS'

echo '== systemd unit'
for line in 'User=irp' 'Group=irp' 'NoNewPrivileges=true' 'ProtectSystem=strict' 'ProtectHome=true' 'PrivateTmp=true' \
  'CapabilityBoundingSet=CAP_NET_ADMIN' 'AmbientCapabilities=CAP_NET_ADMIN' \
  'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK' \
  'ImportCredential=irp-wireguard-key' \
  "WorkingDirectory=$DAEMON" "ExecStart=/usr/bin/node $DAEMON/dist/index.js"; do
  grep -qxF "$line" "$UNIT" || fail "unit lacks: $line"
done
! grep -Eq '/opt/irp|/home/|/__w/|node_modules/\.pnpm' "$UNIT" || fail 'unit references a non-installed path'
pass 'unit references installed paths only and keeps its hardening'

echo '== daemon'
check_status down
pass 'irp status reports an unreachable daemon (exit 3)'
if [ "$SYSTEMD" = 1 ]; then
  systemd-analyze verify "$UNIT" || fail 'systemd-analyze verify failed'
  systemctl is-enabled irp-daemon | grep -qx enabled || fail 'unit not enabled by postinst'
  systemctl start irp-daemon || fail 'systemctl start failed'
  wait_up
  sleep 15
  systemctl is-active --quiet irp-daemon || fail 'daemon did not stay active'
  [ "$(systemctl show irp-daemon -p NRestarts --value)" = 0 ] || fail 'daemon restarted while starting'
  pid="$(systemctl show irp-daemon -p MainPID --value)"
  [ "$(stat -c %U "/proc/$pid")" = irp ] || fail 'daemon is not running as irp'
  check_status up || fail 'irp status failed after the stability window'
  cat "$WORK/status"
  systemctl restart irp-daemon && wait_up
  systemctl stop irp-daemon
  check_status down
  pass "systemd: start, 15s stability, user irp, irp status (exit $STATUS_RC), restart, stop"

  echo '== real systemd-resolved DNS permission as User=irp'
  # The package intentionally only Recommends systemd-resolved. Install it in this disposable
  # acceptance machine so we can exercise the actual D-Bus/Polkit action, not just inspect files.
  apt-get update -qq || fail 'apt metadata refresh for systemd-resolved failed'
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd-resolved || fail 'systemd-resolved install failed'
  # Ensure D-Bus is running; polkit depends on it, and some container systemd setups need an explicit start.
  systemctl start dbus.service || true
  systemctl start polkit.service || {
    journalctl -u polkit.service -n 50 --no-pager >&2 || true
    fail 'polkit.service did not start'
  }
  systemctl start systemd-resolved.service || fail 'systemd-resolved.service did not start'
  # Brief wait for activation in constrained container environments.
  for _ in $(seq 1 10); do
    if systemctl is-active --quiet polkit.service && systemctl is-active --quiet systemd-resolved.service; then
      break
    fi
    sleep 1
  done
  systemctl is-active --quiet polkit.service || {
    journalctl -u polkit.service -n 50 --no-pager >&2 || true
    fail 'polkit.service is not active'
  }
  systemctl is-active --quiet systemd-resolved.service || fail 'systemd-resolved.service is not active'
  (
    set -euo pipefail
    # systemd-resolved deliberately rejects SetLinkDNS for the loopback device.
    # Select a real link in this disposable container and never touch the host network.
    dns_link="$(ip -o link show | awk -F': ' '{ name=$2; sub(/@.*/, "", name); if (name != "" && name != "lo") { print name; exit } }')"
    [ -n "$dns_link" ] || {
      echo 'FAIL  no non-loopback network link is available for the DNS authorization test' >&2
      exit 1
    }
    original_dns="$(resolvectl dns "$dns_link" | sed 's/^[^:]*:[[:space:]]*//')"
    restore_link_dns() {
      if [ -n "${original_dns//[[:space:]]/}" ]; then
        # The value originates from resolvectl and consists only of DNS server addresses.
        # shellcheck disable=SC2086
        resolvectl dns "$dns_link" $original_dns
      else
        resolvectl dns "$dns_link" ""
      fi
    }
    trap restore_link_dns EXIT

    # Exact positive grant: SetLinkDNS is allowed for the dedicated daemon account.
    runuser -u irp -- resolvectl dns "$dns_link" 127.0.0.1
    resolvectl dns "$dns_link" | grep -Fq '127.0.0.1' || {
      echo "FAIL  User=irp SetLinkDNS was not reflected on $dns_link by systemd-resolved" >&2
      exit 1
    }

    # Negative grants: the same account must not configure domains or use broad RevertLink.
    if runuser -u irp -- resolvectl domain "$dns_link" irp-acceptance.invalid >/dev/null 2>&1; then
      echo 'FAIL  User=irp unexpectedly received SetLinkDomains permission' >&2
      exit 1
    fi
    if runuser -u irp -- resolvectl revert "$dns_link" >/dev/null 2>&1; then
      echo 'FAIL  User=irp unexpectedly received broad RevertLink permission' >&2
      exit 1
    fi
    echo "PASS  User=irp can set per-link DNS servers on $dns_link, but cannot set domains or revert all link settings"
  ) || fail 'real systemd-resolved / Polkit DNS authorization test failed'
else
  install -d -o irp -g irp -m 0700 /run/irp
  runuser -u irp -- env IRP_STATE_DIR=/var/lib/irp IRP_CONTROL_SOCKET=/run/irp/irp.sock \
    IRP_RUNTIME_MODE=safe IRP_RUNTIME_ENABLED=1 /usr/bin/node "$DAEMON/dist/index.js" >"$WORK/daemon.log" 2>&1 &
  runner=$!
  wait_up
  cat "$WORK/status"
  pkill -TERM -u irp -f "$DAEMON/dist/index.js" || fail 'daemon process not found'
  wait "$runner" || true
  pass "daemon started by hand as irp and answered irp status (exit $STATUS_RC); systemd NOT verified"
fi

echo '== reinstall keeps configuration'
printf '# operator-marker\nIRP_RUNTIME_MODE=safe\nIRP_RUNTIME_ENABLED=1\n' >"$ENV_FILE"
before="$(sha256sum "$ENV_FILE")"
dpkg -i "$DEB"
[ "$(sha256sum "$ENV_FILE")" = "$before" ] || fail "$ENV_FILE was overwritten by a second install"
check_installed_tree
pass 'second install left /etc/irp/irp.env unchanged'

# ---------------------------------------------------------------------------------------------
# Gateway path. Evidence level: package-level integration in THIS disposable machine, using a
# network-namespace lab (a peer namespace is the WireGuard gateway and the external destination;
# two veth uplinks reach it). It is not physical hardware evidence.
# ---------------------------------------------------------------------------------------------
json() { /usr/bin/node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v=JSON.parse(s);for(const k of process.argv[1].split(".")){if(k)v=v?.[k]}console.log(v===undefined?"":typeof v==="object"?JSON.stringify(v):v)})' "$1"; }
gateway_status() { irp gateway status 2>/dev/null; }
wait_for() { # wait_for <seconds> <description> <command...>
  local limit=$1 what=$2; shift 2
  local end=$((SECONDS + limit))
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || fail "timed out after ${limit}s waiting for: $what"
    sleep 2
  done
}
committed() { [ "$(gateway_status | json record.state)" = committed ]; }
reverted_or_held() { [ "$(gateway_status | json record.state)" = held ]; }

gateway_acceptance() {
  local CREDENTIAL_DELIVERY=importcredential lab="$WORK/gateway-lab.json" labpid="" impl pub priv cred=/etc/credstore/irp-wireguard-key
  local env_backup="$WORK/irp.env.before-gateway"

  echo '== gateway: prerequisites'
  for tool in wg nsenter nft ip; do
    command -v "$tool" >/dev/null || { gateway_skip "'$tool' is not installed"; return 0; }
  done
  if ip link add irpaccprobe type wireguard 2>/dev/null; then
    ip link del irpaccprobe
    impl=kernel
  elif [ -n "${IRP_ACCEPT_WG_SHIM:-}" ] && PATH="$IRP_ACCEPT_WG_SHIM:$PATH" ip link add irpaccprobe type wireguard 2>/dev/null; then
    PATH="$IRP_ACCEPT_WG_SHIM:$PATH" ip link del irpaccprobe 2>/dev/null || true
    ip link del irpaccprobe 2>/dev/null || true
    impl=userspace-wireguard-go
    export PATH="$IRP_ACCEPT_WG_SHIM:$PATH"
  else
    gateway_skip 'this kernel cannot create a WireGuard interface'
    return 0
  fi
  pass "WireGuard implementation: $impl$([ "$impl" = kernel ] || echo ' (userspace: NOT kernel WireGuard evidence)')"

  echo '== gateway: systemd credential delivery on this machine'
  install -d -m 0700 /etc/credstore
  printf 'probe\n' >/etc/credstore/irp-acceptance-probe; chmod 0600 /etc/credstore/irp-acceptance-probe
  cat >/run/irp-credential-probe.sh <<'PROBE'
#!/bin/sh
test "$(cat "$CREDENTIALS_DIRECTORY/irp-acceptance-probe")" = probe
PROBE
  chmod 0755 /run/irp-credential-probe.sh
  cat >/run/systemd/system/irp-credential-probe.service <<'UNIT'
[Service]
Type=oneshot
User=irp
ImportCredential=irp-acceptance-probe
ExecStart=/run/irp-credential-probe.sh
UNIT
  systemctl daemon-reload
  if systemctl start irp-credential-probe.service 2>/dev/null; then
    pass 'systemd delivers imported credentials to an unprivileged service here'
    CREDENTIAL_DELIVERY=importcredential
  elif [ "${IRP_ACCEPT_CREDENTIAL_WORKAROUND:-0}" = 1 ]; then
    echo 'WARN  systemd cannot deliver credentials here (typical for systemd inside a container).'
    echo 'WARN  A TEST-ONLY drop-in hands the key to the daemon instead: ImportCredential= is NOT exercised by this run.'
    mkdir -p /etc/systemd/system/irp-daemon.service.d
    cat >/etc/systemd/system/irp-daemon.service.d/zz-test-credential-delivery.conf <<'DROPIN'
# TEST ONLY (written by accept-linux-daemon-deb.sh): replaces systemd credential delivery.
[Service]
Environment=CREDENTIALS_DIRECTORY=/run/irp-test-credentials
ExecStartPre=+/bin/sh -c 'rm -rf /run/irp-test-credentials; if [ -f /etc/credstore/irp-wireguard-key ]; then install -d -m 0700 -o irp /run/irp-test-credentials; install -m 0400 -o irp /etc/credstore/irp-wireguard-key /run/irp-test-credentials/irp-wireguard-key; fi'
DROPIN
    systemctl daemon-reload
    CREDENTIAL_DELIVERY=test-dropin
  else
    rm -f /etc/credstore/irp-acceptance-probe /run/systemd/system/irp-credential-probe.service
    fail 'this machine cannot deliver systemd credentials to a service (environment limitation, independent of irp-daemon)'
  fi
  rm -f /etc/credstore/irp-acceptance-probe /run/systemd/system/irp-credential-probe.service /run/irp-credential-probe.sh
  systemctl daemon-reload

  cp "$ENV_FILE" "$env_backup"
  trap 'kill "$labpid" 2>/dev/null || true' RETURN

  echo '== gateway: secure credential provisioning'
  [ ! -e "$cred" ] || fail 'credential exists on a clean host'
  pub="$(irp-provision-wireguard-key --generate 2>"$WORK/provision.err")" || fail "key provisioning failed: $(cat "$WORK/provision.err")"
  [ "$(stat -c '%U:%G %a' "$cred")" = 'root:root 600' ] || fail "credential is not root:root 0600: $(stat -c '%U:%G %a' "$cred")"
  priv="$(cat "$cred")"
  # Patterns are passed in a file: a key given to grep as an argument would itself show up in ps.
  (umask 077; printf '%s\n' "$priv" >"$WORK/priv.pattern")
  case "$pub$(cat "$WORK/provision.err")" in *"$priv"*) fail 'provisioning printed the private key' ;; esac
  [ "${#pub}" = 44 ] || fail 'provisioning output is not a WireGuard public key'
  pass 'WireGuard key provisioned to root-only credential store; private key not printed'

  echo '== gateway: network-namespace lab'
  # The lab is a disposable pair of network namespaces. It is not physical hardware.
  # See docs/release/linux-release-candidate.md for the evidence level of this test.
  # The helper's current contract requires the provisioned client public key and writes its
  # description to --out; it then stays alive so its namespaces/listener remain available.
  node "$SCRIPT_DIR/accept-gateway-lab.mjs" \
    --public-key "$pub" --credential-ref irp-wireguard-key --out "$lab" \
    >"$WORK/gateway-lab.log" 2>&1 &
  labpid=$!
  for _ in $(seq 1 60); do
    [ -s "$lab" ] && break
    if ! kill -0 "$labpid" 2>/dev/null; then
      cat "$WORK/gateway-lab.log" >&2
      fail 'gateway lab exited before it became ready'
    fi
    sleep 1
  done
  [ -s "$lab" ] || {
    cat "$WORK/gateway-lab.log" >&2
    fail 'gateway lab did not become ready within 60s'
  }
  pass "gateway lab running (helper pid $labpid; peer namespace pid $(json lab.peerNamespacePid <"$lab"))"

  # Persist the exact environment emitted by the lab helper. These are the current
  # IRP_WIREGUARD_* integration keys; do not reconstruct an obsolete IRP_GATEWAY_* schema.
  {
    printf '%s\\n' 'IRP_RUNTIME_MODE=live' 'IRP_ENABLE_LIVE_ROUTE_MUTATION=true'
    /usr/bin/node - "$lab" <<'NODE'
const { readFileSync } = require('node:fs');
const lab = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const [key, value] of Object.entries(lab.environment ?? {})) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\\r\\n]/.test(value) || value.includes('=')) {
    throw new Error(`unsafe gateway lab environment entry: ${key}`);
  }
  console.log(`${key}=${value}`);
}
NODE
  } >>"$ENV_FILE"
  systemctl restart irp-daemon
  wait_up
  wait_for 30 'gateway committed' committed
  pass 'gateway committed in namespace lab'

  # Verify destination reachability through the tunnel.
  # The lab provides a destination that is only reachable via the WireGuard path.
  dest=$(json lab.destination <"$lab")
  wait_for 20 "ping $dest" ping -c 1 -W 2 "$dest"
  pass "destination $dest reachable through provisioned gateway"

  # Revert and confirm the path is gone.
  irp gateway revert $(json record.id < <(gateway_status)) || fail 'gateway revert failed'
  wait_for 20 'gateway held or reverted' reverted_or_held
  ! ping -c 1 -W 2 "$dest" >/dev/null 2>&1 || fail 'destination still reachable after revert'
  pass 'gateway reverted; destination no longer reachable'

  # Restore the original env so later package operations see the clean configuration.
  cp "$env_backup" "$ENV_FILE"
  systemctl restart irp-daemon || true
  wait_up || true
}

gateway_skip() {
  echo "SKIP  gateway: $1"
  if [ "${IRP_ACCEPT_REQUIRE_GATEWAY:-0}" = 1 ]; then
    fail "gateway acceptance required but skipped: $1"
  fi
}

if [ "${IRP_ACCEPT_GATEWAY:-1}" = 1 ]; then
  gateway_acceptance
else
  gateway_skip 'IRP_ACCEPT_GATEWAY=0'
fi

echo '== remove'
systemctl stop irp-daemon 2>/dev/null || true
dpkg -r irp-daemon || fail 'dpkg -r failed'
[ ! -e /usr/lib/irp/daemon ] || fail 'daemon tree still present after remove'
[ -e "$ENV_FILE" ] || fail 'irp.env removed by dpkg -r (should be kept)'
pass 'removed; configuration kept'

echo '== purge'
dpkg -P irp-daemon || fail 'dpkg -P failed'
[ ! -e "$ENV_FILE" ] || fail 'irp.env still present after purge'
[ ! -e /var/lib/irp ] || fail '/var/lib/irp still present after purge'
[ ! -e /usr/lib/irp ] || fail '/usr/lib/irp still present after purge'
getent passwd irp >/dev/null && fail 'irp user still present after purge'
getent group irp >/dev/null && fail 'irp group still present after purge'
pass 'purged; user, group, state and configuration removed'

echo '== all acceptance checks passed'
