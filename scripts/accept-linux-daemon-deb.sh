#!/usr/bin/env bash
# Acceptance tooling for the irp-daemon Debian package.
#
# Default mode is a strictly READ-ONLY preflight: it validates the target and
# captures host/route/DNS/network-manager/tool baselines as machine-readable
# JSON without installing, removing, starting or reconfiguring anything.
#
# Mutation of the host (install, service lifecycle, DNS test, gateway lab,
# upgrade, remove and purge) requires explicit authorization via
# `--authorize-destructive` or IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1 and must run
# only on a disposable machine with no source checkout.
#
# Usage:
#   accept-linux-daemon-deb.sh [--evidence-json <path>] <irp-daemon.deb>
#       Read-only preflight; prints JSON to stdout (exit 0 when ready).
#   accept-linux-daemon-deb.sh --authorize-destructive [--evidence-json <path>] <irp-daemon.deb>
#       Explicitly authorized destructive acceptance on a disposable machine.
#       Writes JSON evidence to --evidence-json (default: /tmp/irp-accept-evidence-<epoch>.json).
#   Upstream CI (.github/workflows/linux-daemon-package.yml) passes the explicit flag.
#
# Environment:
#   IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1  equivalent to --authorize-destructive
#   IRP_ACCEPT_EVIDENCE_JSON=<path>     write JSON evidence to this path
#   IRP_ACCEPT_REQUIRE_SYSTEMD=1        fail unless systemd is available (otherwise the
#                                       daemon is started by hand and the unit is NOT verified)
#   IRP_ACCEPT_ABSENT=<path>            assert this build checkout is not present
#   IRP_ACCEPT_REQUIRE_GATEWAY=1        fail (instead of skipping) if the gateway section cannot run
#   IRP_ACCEPT_GATEWAY=0                skip the gateway section
#   IRP_ACCEPT_WG_SHIM=<dir>            test-only `ip` shim serving WireGuard via wireguard-go when the
#                                       kernel has no module (result is labelled userspace)
#   IRP_ACCEPT_USE_APT=0                install with dpkg -i (dependencies must already be present)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$SCRIPT_DIR/accept-linux-daemon-evidence.mjs"
MODE=""
AUTHORIZED="${IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE:-0}"
AUTH_SOURCE=""
if [ "$AUTHORIZED" = 1 ]; then AUTH_SOURCE="IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1"; fi
EVIDENCE_FILE="${IRP_ACCEPT_EVIDENCE_JSON:-}"
DEB_ARG=""

usage() {
  cat >&2 <<'USAGE'
Usage: accept-linux-daemon-deb.sh [--preflight | --authorize-destructive]
                                  [--evidence-json <path>] <irp-daemon.deb>

Default is read-only preflight (JSON on stdout, no host mutation).
Host mutation additionally requires --authorize-destructive or
IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1 on a disposable test machine.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --preflight) MODE=preflight; shift ;;
    --authorize-destructive)
      MODE=destructive
      AUTHORIZED=1
      AUTH_SOURCE="--authorize-destructive"
      shift
      ;;
    --evidence-json)
      EVIDENCE_FILE="${2:?--evidence-json requires a path}"
      shift 2
      ;;
    --evidence-json=*)
      EVIDENCE_FILE="${1#*=}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        [ -z "$DEB_ARG" ] || { usage; exit 2; }
        DEB_ARG="$1"
        shift
      done
      ;;
    -*)
      echo "FAIL  unknown option: $1" >&2
      usage
      exit 2
      ;;
    *)
      [ -z "$DEB_ARG" ] || { echo 'FAIL  exactly one package path is accepted' >&2; usage; exit 2; }
      DEB_ARG="$1"
      shift
      ;;
  esac
done
[ -n "$DEB_ARG" ] || { usage; exit 2; }
DEB="$(readlink -f "$DEB_ARG")"
[ -f "$DEB" ] || { echo "FAIL  package not found: $DEB_ARG" >&2; exit 2; }
if [ -z "$MODE" ]; then
  if [ "$AUTHORIZED" = 1 ]; then MODE=destructive; else MODE=preflight; fi
fi
if [ "$MODE" = destructive ] && [ "$AUTHORIZED" != 1 ]; then
  echo 'FAIL  destructive acceptance requires explicit authorization (--authorize-destructive or IRP_ACCEPT_AUTHORIZE_DESTRUCTIVE=1)' >&2
  exit 2
fi
if [ "$MODE" = preflight ] && [ "$AUTHORIZED" = 1 ]; then
  # An explicit --preflight stays read-only even if the env var is set.
  AUTHORIZED=0
  AUTH_SOURCE=""
fi

WORK="$(mktemp -d)"
NODE_BIN=/usr/bin/node
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi

preflight_fallback() {
  local reason="$1"
  local stamp authorized payload
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  authorized=false
  if [ "$AUTHORIZED" = 1 ]; then authorized=true; fi
  payload="$(printf '{"schemaVersion":1,"tool":"scripts/accept-linux-daemon-deb.sh","generatedAt":"%s","mode":"%s","result":"BLOCKED","readOnly":true,"blockers":[{"id":"tooling","detail":"%s"}],"authorization":{"destructiveAuthorized":%s},"note":"No host mutation was performed; the acceptance evidence helper or Node.js runtime is unavailable."}' \
    "$stamp" "$MODE" "$reason" "$authorized")"
  if [ -n "$EVIDENCE_FILE" ]; then
    mkdir -p "$(dirname "$EVIDENCE_FILE")" 2>/dev/null || true
    printf '%s\n' "$payload" >"$EVIDENCE_FILE" 2>/dev/null || true
  fi
  printf '%s\n' "$payload"
  exit 1
}

if [ ! -f "$HELPER" ]; then
  echo "FAIL  acceptance evidence helper missing: $HELPER" >&2
  preflight_fallback "missing helper $HELPER"
fi
if [ -z "$NODE_BIN" ]; then
  echo 'FAIL  Node.js runtime is required for preflight/evidence generation' >&2
  preflight_fallback 'Node.js runtime is not available'
fi

export IRP_EVIDENCE_DEB="$DEB"
export IRP_EVIDENCE_MODE="$MODE"

if [ "$MODE" = preflight ]; then
  preflight_rc=0
  "$NODE_BIN" "$HELPER" preflight >"$WORK/preflight.json" || preflight_rc=$?
  if [ -n "$EVIDENCE_FILE" ]; then
    mkdir -p "$(dirname "$EVIDENCE_FILE")" 2>/dev/null || true
    cp "$WORK/preflight.json" "$EVIDENCE_FILE" || {
      echo "FAIL  could not write evidence JSON: $EVIDENCE_FILE" >&2
      exit 1
    }
  fi
  cat "$WORK/preflight.json"
  rm -rf "$WORK"
  exit "$preflight_rc"
fi

DAEMON=/usr/lib/irp/daemon
CLI=/usr/lib/irp/cli
UNIT=/usr/lib/systemd/system/irp-daemon.service
ENV_FILE=/etc/irp/irp.env
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
EVENTS_FILE="$WORK/events.tsv"
: >"$EVENTS_FILE"
if [ -z "$EVIDENCE_FILE" ]; then
  EVIDENCE_FILE="/tmp/irp-accept-evidence-$(date -u +%s).json"
fi
mkdir -p "$(dirname "$EVIDENCE_FILE")" || {
  echo "FAIL  could not create evidence directory for $EVIDENCE_FILE" >&2
  exit 2
}
FINALIZED=0
EVIDENCE_RESULT=FAIL
EVIDENCE_REASON=""
LAB_PID=""
# Set only after THIS run created the corresponding artifact, so the EXIT trap
# never removes pre-existing operator files and read-only preflights clean nothing.
GATEWAY_CRED_PREEXISTED=0
GATEWAY_CRED_PROVISIONED=0
GATEWAY_DROPIN_WRITTEN=0
ACCEPT_PROBE_WRITTEN=0

finalize_evidence() {
  local rc=$?
  set +e
  if [ "$FINALIZED" = 1 ]; then return 0; fi
  FINALIZED=1
  if [ -n "${LAB_PID:-}" ]; then
    kill "$LAB_PID" 2>/dev/null || true
    LAB_PID=""
  fi
  # A failed or interrupted run must never leave its own test artifacts behind: apt purge
  # only removes package-owned files, so anything this run provisioned outside the package
  # (the gateway credential, the credential-delivery test drop-in, the credential probe
  # unit) would survive and poison the next run. Every removal is flag-guarded: the success
  # path already removes these itself, pre-existing files are never touched, and the key
  # material staged in $WORK is dropped even when the evidence-write fallback keeps $WORK.
  rm -f "$WORK/credential.hold" "$WORK/priv.pattern"
  local test_artifacts_cleaned=0
  if [ "$ACCEPT_PROBE_WRITTEN" = 1 ]; then
    rm -f /etc/credstore/irp-acceptance-probe /run/systemd/system/irp-credential-probe.service
    rm -f /usr/local/lib/irp-acceptance/credential-probe.sh
    rmdir /usr/local/lib/irp-acceptance 2>/dev/null || true
    test_artifacts_cleaned=1
  fi
  if [ "$GATEWAY_DROPIN_WRITTEN" = 1 ]; then
    rm -f /etc/systemd/system/irp-daemon.service.d/zz-test-credential-delivery.conf
    rm -rf /run/irp-test-credentials
    test_artifacts_cleaned=1
  fi
  if [ "$test_artifacts_cleaned" = 1 ]; then
    systemctl daemon-reload 2>/dev/null || true
  fi
  if [ "$GATEWAY_CRED_PROVISIONED" = 1 ]; then
    rm -f /etc/credstore/irp-wireguard-key
  fi
  if [ "$EVIDENCE_RESULT" = PASS ] && [ "$rc" != 0 ]; then
    EVIDENCE_RESULT=FAIL
    EVIDENCE_REASON="acceptance script exited with status $rc before final confirmation"
  fi
  if [ "$EVIDENCE_RESULT" != PASS ] && [ -z "$EVIDENCE_REASON" ]; then
    EVIDENCE_REASON="acceptance failed (exit $rc)"
  fi
  if IRP_EVIDENCE_RESULT="$EVIDENCE_RESULT" \
    IRP_EVIDENCE_REASON="$EVIDENCE_REASON" \
    IRP_EVIDENCE_STARTED="$STARTED_AT" \
    IRP_EVIDENCE_AUTH_MECHANISM="$AUTH_SOURCE" \
    "$NODE_BIN" "$HELPER" finalize "$WORK/preflight.json" "$EVENTS_FILE" "$EVIDENCE_FILE"; then
    rm -rf "$WORK"
  else
    echo "WARN  could not write acceptance evidence JSON (working files kept in $WORK)" >&2
  fi
  printf 'EVIDENCE_JSON %s\n' "$EVIDENCE_FILE"
  return 0
}
trap finalize_evidence EXIT

preflight_rc=0
"$NODE_BIN" "$HELPER" preflight >"$WORK/preflight.json" || preflight_rc=$?
if [ "$preflight_rc" != 0 ]; then
  echo 'FAIL  preflight blocked destructive acceptance; nothing was changed:' >&2
  "$NODE_BIN" -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); for (const b of p.blockers || []) console.log(`  - ${b.id}: ${b.detail}`)' "$WORK/preflight.json" >&2 ||
    cat "$WORK/preflight.json" >&2 || true
  EVIDENCE_RESULT=BLOCKED
  EVIDENCE_REASON="preflight prerequisites missing or host not clean"
  exit 1
fi
echo '== preflight: READY (read-only baseline captured for evidence)'

cd / # never resolve anything relative to the caller's directory

pass() {
  printf 'PASS  %s\n' "$*"
  printf 'PASS\t%s\n' "$*" >>"$EVENTS_FILE"
}
fail() {
  printf 'FAIL  %s\n' "$*" >&2
  EVIDENCE_REASON="$(printf '%s' "$*" | tr '\n' ' ' | cut -c1-500)"
  printf 'FAIL\t%s\n' "$EVIDENCE_REASON" >>"$EVENTS_FILE" || true
  if [ -d /run/systemd/system ] && command -v journalctl >/dev/null 2>&1; then
    journalctl -u irp-daemon -n 80 --no-pager >&2 || true
  fi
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

# The package must never bake a credential in. Remember whether one pre-existed so the
# post-install check can attribute creation correctly: a credential already on the host is
# operator state, not package output. The gateway section still requires a strictly clean
# host before it provisions anything of its own.
GATEWAY_CRED_PREEXISTED=0
if [ -e /etc/credstore/irp-wireguard-key ]; then GATEWAY_CRED_PREEXISTED=1; fi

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
if [ "$GATEWAY_CRED_PREEXISTED" = 1 ]; then
  echo 'NOTE  a credential pre-existed on this host; it is not attributed to the package (the gateway section still requires a clean host)'
else
  [ ! -e /etc/credstore/irp-wireguard-key ] || fail 'the package must not create a credential'
fi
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
  'CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW' 'AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW' \
  'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK' \
  'ImportCredential=irp-wireguard-key' 'StateDirectory=irp' 'StateDirectoryMode=0700' \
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
  # Capacity persistence on the packaged install: durable stores root is configured and a
  # fresh install has no sessions. Provisioning itself needs a real authorized provider
  # (#463) and is not exercised here.
  irp capacity status >"$WORK/capacity" || fail 'irp capacity status failed'
  /usr/bin/node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1])); if(c.persistent!==true||c.total!==0) process.exit(1)' "$WORK/capacity" \
    || fail "capacity status is not persistent/empty on a fresh install: $(cat "$WORK/capacity")"
  pass 'capacity status reports durable stores on the packaged install'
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
    # systemd-resolved deliberately rejects SetLinkDNS for the loopback device, and
    # deliberately answers LinkBusy for links owned by another network manager
    # (systemd-networkd / NetworkManager). IRP never stops, disables or reconfigures a
    # manager, so the end-to-end test needs a link that resolved itself manages:
    # prefer the first non-loopback link no manager owns. When every link is
    # manager-owned, verify the packaged Polkit grants directly via pkcheck and record
    # the end-to-end skip honestly instead of mutating a managed link.
    link_is_unmanaged() { # $1 = link name; exit 0 only when no network manager owns it
      local link=$1 setup state
      if command -v networkctl >/dev/null 2>&1; then
        setup="$(networkctl list 2>/dev/null | awk -v l="$link" '$2 == l { print $5 }')"
        case "$setup" in unmanaged | "") ;; *) return 1 ;; esac
      fi
      if command -v nmcli >/dev/null 2>&1; then
        state="$(nmcli -t -f DEVICE,STATE device status 2>/dev/null | awk -F: -v l="$link" '$1 == l { print $2; exit }')"
        case "$state" in unmanaged | disconnected | "") ;; *) return 1 ;; esac
      fi
      return 0
    }
    dns_link=""
    while read -r candidate; do
      if [ -z "$candidate" ] || [ "$candidate" = lo ]; then continue; fi
      if link_is_unmanaged "$candidate"; then dns_link="$candidate"; break; fi
    done < <(ip -o link show | awk -F': ' '{ name=$2; sub(/@.*/, "", name); print name }')

    if [ -z "$dns_link" ]; then
      # Every non-loopback link is owned by a network manager. resolved answers
      # LinkBusy to SetDNS on such links, and the manager's own D-Bus API needs
      # Polkit actions IRP intentionally does not grant. Prove the exact packaged
      # grants via pkcheck rather than touching DNS on a managed link.
      echo 'WARN  every non-loopback link is owned by a network manager; systemd-resolved returns'
      echo 'WARN  LinkBusy on manager-owned links and IRP never reconfigures the manager.'
      echo 'WARN  verifying the packaged Polkit grants directly via pkcheck (end-to-end SetDNS skipped).'
      for action in org.freedesktop.resolve1.set-dns-servers \
        org.freedesktop.resolve1.set-domains \
        org.freedesktop.resolve1.revert \
        org.freedesktop.resolve1.set-default-route; do
        pkaction --action-id "$action" --verbose >/dev/null 2>&1 || {
          echo "FAIL  Polkit action does not exist: $action" >&2
          exit 1
        }
      done
      pkcheck_granted() { # $1 = Polkit action id; exit 0 only when the irp account is authorized
        local action=$1 rc=0
        runuser -u irp -- env IRP_PKCHECK_ACTION="$action" bash -c '
          rc=0
          sleep 15 & probe=$!
          pkcheck --action-id "$IRP_PKCHECK_ACTION" --process "$probe" >/dev/null 2>&1 || rc=$?
          kill "$probe" 2>/dev/null
          exit "$rc"
        ' || rc=$?
        return "$rc"
      }
      pkcheck_granted org.freedesktop.resolve1.set-dns-servers || {
        echo 'FAIL  User=irp is not authorized for org.freedesktop.resolve1.set-dns-servers; the packaged Polkit rule is not effective' >&2
        exit 1
      }
      for neg in org.freedesktop.resolve1.set-domains \
        org.freedesktop.resolve1.revert \
        org.freedesktop.resolve1.set-default-route; do
        if pkcheck_granted "$neg"; then
          echo "FAIL  User=irp unexpectedly received authorization for $neg" >&2
          exit 1
        fi
      done
      pass 'User=irp is authorized only for resolve1.set-dns-servers (pkcheck); end-to-end SetDNS skipped because every link is owned by a network manager'
      exit 0
    fi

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
    pass "User=irp can set per-link DNS servers on $dns_link, but cannot set domains or revert all link settings"
  ) || fail 'real systemd-resolved / Polkit DNS authorization test failed'
else
  printf 'SKIP\treal systemd-resolved / Polkit DNS authorization test skipped: systemd is not running\n' >>"$EVENTS_FILE" || true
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
  for tool in wg nsenter nft ip ps journalctl; do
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
  ACCEPT_PROBE_WRITTEN=1
  # /run is noexec on some hardened images (e.g. Debian 13 cloud), so the probe
  # executable lives on the root filesystem; the unit file itself may stay in /run.
  install -d -m 0755 /usr/local/lib/irp-acceptance
  cat >/usr/local/lib/irp-acceptance/credential-probe.sh <<'PROBE'
#!/bin/sh
test "$(cat "$CREDENTIALS_DIRECTORY/irp-acceptance-probe")" = probe
PROBE
  chmod 0755 /usr/local/lib/irp-acceptance/credential-probe.sh
  cat >/run/systemd/system/irp-credential-probe.service <<'UNIT'
[Service]
Type=oneshot
User=irp
ImportCredential=irp-acceptance-probe
ExecStart=/usr/local/lib/irp-acceptance/credential-probe.sh
UNIT
  systemctl daemon-reload
  if systemctl start irp-credential-probe.service 2>/dev/null; then
    pass 'systemd delivers imported credentials to an unprivileged service here'
    CREDENTIAL_DELIVERY=importcredential
  elif [ "${IRP_ACCEPT_CREDENTIAL_WORKAROUND:-0}" = 1 ]; then
    echo 'WARN  systemd cannot deliver credentials here (typical for systemd inside a container).'
    echo 'WARN  A TEST-ONLY drop-in hands the key to the daemon instead: ImportCredential= is NOT exercised by this run.'
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      echo "::warning title=Credential delivery not exercised::ImportCredential= delivery was replaced by a test-only drop-in; this run does not evidence systemd credential delivery."
    fi
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      echo "Credential delivery: **test-only drop-in** (ImportCredential= not exercised in this environment)." >> "$GITHUB_STEP_SUMMARY"
    fi
    mkdir -p /etc/systemd/system/irp-daemon.service.d
    cat >/etc/systemd/system/irp-daemon.service.d/zz-test-credential-delivery.conf <<'DROPIN'
# TEST ONLY (written by accept-linux-daemon-deb.sh): replaces systemd credential delivery.
[Service]
Environment=CREDENTIALS_DIRECTORY=/run/irp-test-credentials
ExecStartPre=+/bin/sh -c 'rm -rf /run/irp-test-credentials; if [ -f /etc/credstore/irp-wireguard-key ]; then install -d -m 0700 -o irp /run/irp-test-credentials; install -m 0400 -o irp /etc/credstore/irp-wireguard-key /run/irp-test-credentials/irp-wireguard-key; fi'
DROPIN
    GATEWAY_DROPIN_WRITTEN=1
    systemctl daemon-reload
    CREDENTIAL_DELIVERY=test-dropin
  else
    rm -f /etc/credstore/irp-acceptance-probe /run/systemd/system/irp-credential-probe.service
    fail 'this machine cannot deliver systemd credentials to a service (environment limitation, independent of irp-daemon)'
  fi
  rm -f /etc/credstore/irp-acceptance-probe /run/systemd/system/irp-credential-probe.service /usr/local/lib/irp-acceptance/credential-probe.sh
  rmdir /usr/local/lib/irp-acceptance 2>/dev/null || true
  systemctl daemon-reload

  cp "$ENV_FILE" "$env_backup"
  trap 'kill "$labpid" 2>/dev/null || true; LAB_PID=""' RETURN

  echo '== gateway: secure credential provisioning'
  [ ! -e "$cred" ] || fail 'credential exists on a clean host'
  # The strict check above guarantees no credential exists here, so any file appearing
  # after this point belongs to this run — flag it before provisioning so even a partial
  # write from a failed run is cleaned up by the EXIT trap.
  GATEWAY_CRED_PROVISIONED=1
  pub="$(irp-provision-wireguard-key --generate 2>"$WORK/provision.err")" || fail "key provisioning failed: $(cat "$WORK/provision.err")"
  [ "$(stat -c '%U:%G %a' "$cred")" = 'root:root 600' ] || fail "credential is not root:root 0600: $(stat -c '%U:%G %a' "$cred")"
  priv="$(cat "$cred")"
  # Patterns are passed in a file: a key given to grep as an argument would itself show up in ps.
  (umask 077; printf '%s\n' "$priv" >"$WORK/priv.pattern")
  case "$pub$(cat "$WORK/provision.err")" in *"$priv"*) fail 'provisioning printed the private key' ;; esac
  [ "${#pub}" = 44 ] || fail 'provisioning did not print a public key'
  [ "$(printf '%s' "$priv" | wg pubkey)" = "$pub" ] || fail 'printed public key does not match the credential'
  rc=0; irp-provision-wireguard-key --generate >/dev/null 2>&1 || rc=$?
  [ "$rc" = 3 ] && [ "$(cat "$cred")" = "$priv" ] || fail 'a second provisioning replaced the credential'
  pass 'private key installed root-only, never printed; existing key kept on a second run'

  echo '== gateway: lab (peer gateway + destination in a disposable namespace, two uplinks)'
  /usr/bin/node "$SCRIPT_DIR/accept-gateway-lab.mjs" --public-key "$pub" --credential-ref irp-wireguard-key --out "$lab" >"$WORK/lab.log" 2>&1 &
  labpid=$!
  LAB_PID=$labpid
  lab_ready() { kill -0 "$labpid" 2>/dev/null || { cat "$WORK/lab.log" >&2; fail 'the gateway lab exited'; }; test -s "$lab"; }
  wait_for 90 'the gateway lab' lab_ready
  local dest port endpoint up1 up2 tun peerpid
  dest="$(json destination <"$lab")"; port="$(json destinationPort <"$lab")"; endpoint="$(json endpoint <"$lab")"
  up1="$(json uplinks.0.interfaceName <"$lab")"; up2="$(json uplinks.1.interfaceName <"$lab")"
  tun="$(json tunnelInterface <"$lab")"; peerpid="$(json peerNamespacePid <"$lab")"
  pass "lab ready: destination $dest:$port behind endpoint $endpoint via uplinks $up1,$up2"

  echo '== gateway: explicit configuration (gateway mode is never enabled by the package)'
  {
    grep -Ev '^(IRP_RUNTIME_MODE|IRP_ENABLE_LIVE_ROUTE_MUTATION)=' "$env_backup"
    echo 'IRP_RUNTIME_MODE=live'
    echo 'IRP_ENABLE_LIVE_ROUTE_MUTATION=true'
    /usr/bin/node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).environment;for(const[k,v]of Object.entries(e))if(k!=="CREDENTIALS_DIRECTORY")console.log(k+"="+v)' "$lab"
    echo 'IRP_GATEWAY_SELECTION_ENABLED=true'
    echo "IRP_GATEWAY_TRUSTED_SOURCE_IDS=linux-host:$up1,linux-host:$up2"
    echo "IRP_GATEWAY_DESTINATION_HOST=$dest"
    echo "IRP_GATEWAY_DESTINATION_PORT=$port"
  } >"$ENV_FILE"
  chown root:irp "$ENV_FILE"; chmod 0640 "$ENV_FILE"
  ! grep -qFf "$WORK/priv.pattern" "$ENV_FILE" || fail 'the private key leaked into irp.env'
  local env_hash; env_hash="$(sha256sum "$ENV_FILE")"
  pass 'irp.env carries the gateway configuration and no secret'

  echo '== gateway: diagnostics with the credential missing'
  mv "$cred" "$WORK/credential.hold"
  systemctl restart irp-daemon; wait_up
  [ "$(gateway_status | json provisioning.ready)" = false ] || fail 'daemon claimed to be ready without the credential'
  gateway_status | json provisioning.problems | grep -Eq 'credential-unavailable|credentials-directory-missing' || fail 'missing credential not diagnosed'
  ! ip link show "$tun" >/dev/null 2>&1 || fail 'a tunnel was created without a credential'
  [ "$(ip route get "$dest" 2>/dev/null | grep -c "dev $tun")" = 0 ] || fail 'a route was installed without a credential'
  systemctl is-active --quiet irp-daemon || fail 'daemon died instead of reporting the problem'
  systemctl stop irp-daemon
  mv "$WORK/credential.hold" "$cred"
  pass 'missing credential diagnosed; nothing changed on the host'

  echo '== gateway: establish through the selected uplink'
  systemctl start irp-daemon; wait_up
  [ "$(gateway_status | json provisioning.ready)" = true ] || fail "provisioning not ready: $(gateway_status | json provisioning.problems)"
  wait_for 150 'a committed gateway' committed
  local status gid iface revision
  status="$(gateway_status)"
  gid="$(printf '%s' "$status" | json record.gatewayId)"
  iface="$(printf '%s' "$status" | json record.interfaceName)"
  [ "$iface" = "$tun" ] || fail "committed interface $iface, expected $tun"
  case "$gid" in "linux-host:$up1" | "linux-host:$up2") ;; *) fail "unexpected gateway id $gid" ;; esac
  [ "$(printf '%s' "$status" | json interface)" = owned ] || fail 'kernel interface not reported as owned'
  [ "$(printf '%s' "$status" | json destinationUsesTunnel)" = true ] || fail 'status does not report the destination through the tunnel'
  wg show "$tun" >/dev/null 2>&1 || fail "$tun is not a WireGuard interface"
  if [ "$impl" = kernel ]; then ip -d link show "$tun" | grep -q wireguard || fail "$tun is not a kernel WireGuard link"; fi
  local hs; hs="$(wg show "$tun" latest-handshakes | awk '{print $2}')"
  [ -n "$hs" ] && [ "$hs" != 0 ] || fail 'the client has no WireGuard handshake'
  local phs; phs="$(nsenter -t "$peerpid" -n wg show "$(json peerTunnelInterface <"$lab")" latest-handshakes | awk '{print $2}')"
  [ -n "$phs" ] && [ "$phs" != 0 ] || fail 'the gateway peer saw no handshake'
  ip route get "$dest" | grep -q "dev $tun" || fail 'destination is not routed through the tunnel'
  local selected="${gid#linux-host:}"
  ip route get "$endpoint" | grep -q "dev $selected" || fail "endpoint is not pinned to the selected uplink $selected"
  /usr/bin/node -e 'const s=require("net").connect({host:process.argv[1],port:+process.argv[2],timeout:5000},()=>{s.end();process.exit(0)});s.on("error",()=>process.exit(1));s.on("timeout",()=>process.exit(1))' "$dest" "$port" || fail "destination $dest:$port is unreachable"
  pass "committed $gid on $tun: handshake both sides, $dest via tunnel, endpoint pinned to $selected, destination reachable"

  echo '== gateway: privilege and secret hygiene'
  local pid; pid="$(systemctl show irp-daemon -p MainPID --value)"
  [ "$(stat -c %U "/proc/$pid")" = irp ] || fail 'daemon is not running as irp'
  ! tr '\0' '\n' <"/proc/$pid/environ" | grep -qFf "$WORK/priv.pattern" || fail 'private key is in the daemon environment'
  ! tr '\0' '\n' <"/proc/$pid/cmdline" | grep -qFf "$WORK/priv.pattern" || fail 'private key is on the daemon command line'
  ! ps -eo args | grep -qFf "$WORK/priv.pattern" || fail 'private key appears in a process command line'
  ! journalctl -u irp-daemon --no-pager | grep -qFf "$WORK/priv.pattern" || fail 'private key appears in the journal'
  ! gateway_status | grep -qFf "$WORK/priv.pattern" || fail 'private key appears in gateway status'
  pass 'daemon runs as irp; the private key is in no environment, argv, log or report'

  echo '== gateway: SIGKILL recovery under systemd'
  revision="$(printf '%s' "$status" | json record.revision)"
  systemctl kill -s KILL irp-daemon
  wait_for 60 'systemd to restart the daemon' systemctl is-active --quiet irp-daemon
  wait_up
  wait_for 120 'the gateway to be recovered' committed
  [ "$(gateway_status | json record.gatewayId)" = "$gid" ] || fail 'a different gateway after the restart'
  ip route get "$dest" | grep -q "dev $tun" || fail 'destination route lost across SIGKILL'
  pass 'after SIGKILL the same gateway was recovered and the kernel state is intact'

  echo '== gateway: upgrade preserves configuration and the running gateway'
  local cred_hash; cred_hash="$(sha256sum "$cred")"
  dpkg -i "$DEB" >/dev/null
  [ "$(sha256sum "$ENV_FILE")" = "$env_hash" ] || fail 'upgrade changed irp.env'
  [ "$(sha256sum "$cred")" = "$cred_hash" ] || fail 'upgrade changed the credential'
  wait_for 60 'the daemon to be running again after the upgrade' systemctl is-active --quiet irp-daemon
  wait_up
  wait_for 120 'the gateway after the upgrade' committed
  ip route get "$dest" | grep -q "dev $tun" || fail 'destination route lost across the upgrade'
  pass 'upgrade kept irp.env and the credential, restarted the daemon, gateway recovered'

  echo '== gateway: operator inspect and revert'
  gateway_status | json record.revision >"$WORK/revision"
  revision="$(cat "$WORK/revision")"
  if irp gateway revert "linux-host:nope" >/dev/null 2>&1; then fail 'revert accepted a mismatched gateway id'; fi
  if irp gateway revert "$gid" --revision stale >/dev/null 2>&1; then fail 'revert accepted a stale revision'; fi
  ip route get "$dest" | grep -q "dev $tun" || fail 'a refused revert changed the host'
  revert_once() { out="$(irp gateway revert "$gid" --revision "$revision" 2>&1)"; case "$out" in *'"reverted"'*) return 0 ;; *) return 1 ;; esac; }
  wait_for 90 'the revert to complete (retrying while a cycle holds the runtime)' revert_once
  ! ip link show "$tun" >/dev/null 2>&1 || fail "$tun survived the revert"
  ip route get "$dest" 2>/dev/null | grep -q "dev $tun" && fail 'tunnel route survived the revert'
  [ -z "$(ip route show "$endpoint")" ] || fail 'endpoint route survived the revert'
  pass 'mismatched and stale reverts refused with no change; revert removed tunnel, interface and routes'
  out="$(irp gateway revert "$gid" 2>&1)" || true
  case "$out" in *already-reverted*) ;; *) fail "repeated revert was not idempotent: $out" ;; esac
  systemctl restart irp-daemon; wait_up
  sleep 5
  reverted_or_held || fail 'a restart after the revert did not keep the gateway held'
  ! ip link show "$tun" >/dev/null 2>&1 || fail 'a restart re-established the reverted gateway'
  pass 'repeated revert is idempotent; the revert survives a restart'

  echo '== gateway: cleanup'
  systemctl stop irp-daemon
  kill "$labpid" 2>/dev/null || true; wait "$labpid" 2>/dev/null || true
  LAB_PID=""
  rm -f "$cred" "$WORK/priv.pattern" /etc/systemd/system/irp-daemon.service.d/zz-test-credential-delivery.conf
  systemctl daemon-reload
  cp "$env_backup" "$ENV_FILE"; chown root:irp "$ENV_FILE"; chmod 0640 "$ENV_FILE"
  rm -rf /var/lib/irp/*
  [ -z "$(ip -o link show | grep -E "$tun|irpv|irpu")" ] || fail 'lab interfaces left behind'
  trap - RETURN
  pass "gateway acceptance complete ($impl WireGuard, credential delivery: $CREDENTIAL_DELIVERY; package-level integration evidence, not physical hardware)"
}

gateway_skip() {
  printf 'SKIP\t%s\n' "$1" >>"$EVENTS_FILE" || true
  if [ "${IRP_ACCEPT_REQUIRE_GATEWAY:-0}" = 1 ]; then fail "gateway acceptance is required but cannot run: $1"; fi
  echo "SKIP  gateway acceptance NOT run: $1"
}

if [ "$SYSTEMD" = 1 ] && [ "${IRP_ACCEPT_GATEWAY:-1}" = 1 ]; then
  gateway_acceptance
else
  gateway_skip 'systemd is not running or IRP_ACCEPT_GATEWAY=0'
fi

echo '== upgrade from the earlier symlinked layout'
# Recreate its shape: a .pnpm store with a top-level dependency symlinked into it.
mkdir -p "$DAEMON/node_modules/.pnpm/stale/node_modules"
mv "$DAEMON/node_modules/yaml" "$DAEMON/node_modules/.pnpm/stale/node_modules/yaml"
ln -s .pnpm/stale/node_modules/yaml "$DAEMON/node_modules/yaml"
dpkg -i "$DEB"
[ ! -e "$DAEMON/node_modules/.pnpm" ] || fail 'old .pnpm layout survived the upgrade'
check_installed_tree
pass 'upgrade replaces the earlier symlinked layout'

echo '== remove and reinstall'
dpkg -r irp-daemon
for path in "$DAEMON" "$CLI" /usr/bin/irp "$UNIT"; do
  [ ! -e "$path" ] && [ ! -L "$path" ] || fail "left behind after removal: $path"
done
if [ "$SYSTEMD" = 1 ]; then
  [ -z "$(find /etc/systemd/system -name 'irp-daemon.service' -print -quit)" ] || fail 'dangling unit enablement after removal'
  systemctl daemon-reload
fi
[ "$(sha256sum "$ENV_FILE")" = "$before" ] || fail 'removal changed the configuration'
dpkg -i "$DEB"
[ "$(sha256sum "$ENV_FILE")" = "$before" ] || fail 'reinstall changed the configuration'
check_installed_tree
check_cli
if [ "$SYSTEMD" = 1 ]; then
  systemctl start irp-daemon || fail 'systemctl start after reinstall failed'
  wait_up
  systemctl stop irp-daemon
fi
pass 'remove and reinstall leave no broken paths'


echo '== purge'
dpkg -P irp-daemon || fail 'dpkg -P failed'
[ ! -e "$ENV_FILE" ] || fail 'irp.env still present after purge'
[ ! -e /var/lib/irp ] || fail '/var/lib/irp still present after purge'
[ ! -e /usr/lib/irp ] || fail '/usr/lib/irp still present after purge'
getent passwd irp >/dev/null && fail 'irp user still present after purge'
getent group irp >/dev/null && fail 'irp group still present after purge'
pass 'purged; user, group, state and configuration removed'

EVIDENCE_RESULT=PASS
echo '== all acceptance checks passed'
