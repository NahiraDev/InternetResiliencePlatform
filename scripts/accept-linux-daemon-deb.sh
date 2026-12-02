#!/usr/bin/env bash
# Acceptance test for the irp-daemon Debian package. DESTRUCTIVE: installs,
# removes and purges the package on this host, so run it only on a disposable
# machine that has no source checkout (CI: .github/workflows/linux-daemon-package.yml).
#
# Usage (as root): accept-linux-daemon-deb.sh <irp-daemon.deb>
#   IRP_ACCEPT_REQUIRE_SYSTEMD=1  fail unless systemd is available (otherwise the
#                                 daemon is started by hand and the unit is NOT verified)
#   IRP_ACCEPT_ABSENT=<path>      assert this build checkout is not present
set -euo pipefail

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
[ -z "$links" ] || fail "package contains symlinks:
$(printf '%s\n' "$links" | head -20)"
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
dpkg -i "$DEB"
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

dpkg --purge irp-daemon
rm -rf "$WORK"
echo "ALL CHECKS PASSED (systemd verified: $([ "$SYSTEMD" = 1 ] && echo yes || echo NO))"
