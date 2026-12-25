#!/usr/bin/env bash
# Build a Debian package for the IRP daemon (Linux-first prerelease).
# Requires: Node.js >= 24, pnpm, dpkg-deb, git (or SOURCE_DATE_EPOCH), a prior `pnpm install --frozen-lockfile`.
# Usage: scripts/build-linux-daemon-deb.sh
# Output: dist/linux/irp-daemon_<version>_<arch>.deb + .sha256
set -euo pipefail
# Modes in the package must not depend on the builder's umask.
umask 022

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${IRP_DAEMON_VERSION:-0.4.0}"
ARCH="${IRP_LINUX_ARCH:-amd64}"
OUT_DIR="${IRP_LINUX_OUT_DIR:-$ROOT_DIR/dist/linux}"
PKG_ROOT="$OUT_DIR/daemon-package"
DAEMON_ROOT="$PKG_ROOT/usr/lib/irp/daemon"
CLI_ROOT="$PKG_ROOT/usr/lib/irp/cli"
PKG_NAME="irp-daemon_${VERSION}_${ARCH}.deb"

rm -rf "$OUT_DIR/daemon-package" "$OUT_DIR/$PKG_NAME" "$OUT_DIR/$PKG_NAME.sha256" 2>/dev/null || true
mkdir -p "$PKG_ROOT/DEBIAN" \
  "$PKG_ROOT/usr/lib/systemd/system" \
  "$PKG_ROOT/usr/bin" \
  "$PKG_ROOT/etc/irp" \
  "$PKG_ROOT/usr/share/polkit-1/rules.d"

echo "==> Building daemon and CLI workspace packages"
pnpm --dir "$ROOT_DIR" --filter @irp/daemon... --filter @irp/cli... build

echo "==> Assembling self-contained production trees"
# Not `pnpm deploy --legacy`: that links workspace packages back into this checkout.
node "$ROOT_DIR/scripts/assemble-linux-daemon-package.mjs" "$PKG_ROOT/usr/lib/irp"

for entry in "$DAEMON_ROOT/dist/index.js" "$CLI_ROOT/dist/index.js"; do
  if [ ! -f "$entry" ]; then
    echo "ERROR: $entry missing after assembly" >&2
    exit 1
  fi
done

# Wrapper so `irp` is on PATH.
cat > "$PKG_ROOT/usr/bin/irp" <<'EOF'
#!/bin/sh
exec /usr/bin/node /usr/lib/irp/cli/dist/index.js "$@"
EOF
chmod 0755 "$PKG_ROOT/usr/bin/irp"

# systemd unit (paths already match /usr/lib/irp/daemon)
install -m 0644 "$ROOT_DIR/infra/systemd/irp-daemon.service" \
  "$PKG_ROOT/usr/lib/systemd/system/irp-daemon.service"
# Adjust WorkingDirectory and ExecStart if the unit hard-codes /opt/irp
sed -i 's#WorkingDirectory=/opt/irp/daemon#WorkingDirectory=/usr/lib/irp/daemon#' \
  "$PKG_ROOT/usr/lib/systemd/system/irp-daemon.service"
sed -i 's#ExecStart=/usr/bin/node dist/index.js#ExecStart=/usr/bin/node /usr/lib/irp/daemon/dist/index.js#' \
  "$PKG_ROOT/usr/lib/systemd/system/irp-daemon.service"

for line in 'WorkingDirectory=/usr/lib/irp/daemon' 'ExecStart=/usr/bin/node /usr/lib/irp/daemon/dist/index.js' 'ImportCredential=irp-wireguard-key' 'StateDirectory=irp' 'StateDirectoryMode=0700'; do
  grep -qxF "$line" "$PKG_ROOT/usr/lib/systemd/system/irp-daemon.service" ||
    { echo "ERROR: packaged unit is missing: $line" >&2; exit 1; }
done

# Operator tool: installs the WireGuard private key as a root-only systemd credential.
install -m 0755 "$ROOT_DIR/scripts/irp-provision-wireguard-key.sh" \
  "$PKG_ROOT/usr/bin/irp-provision-wireguard-key"
mkdir -p "$PKG_ROOT/usr/share/doc/irp-daemon"
install -m 0644 "$ROOT_DIR/docs/operations/debian-wireguard-gateway.md" \
  "$PKG_ROOT/usr/share/doc/irp-daemon/debian-wireguard-gateway.md"

# Polkit grant is limited to systemd-resolved SetLinkDNS for User=irp.
install -m 0644 "$ROOT_DIR/infra/polkit/49-irp-dns.rules" \
  "$PKG_ROOT/usr/share/polkit-1/rules.d/49-irp-dns.rules"

# Example environment (safe defaults)
install -m 0644 "$ROOT_DIR/infra/systemd/irp.env.example" \
  "$PKG_ROOT/etc/irp/irp.env.example"
# Gateway enrollment example (operator copies to gateways.json; never auto-installed as live config).
install -m 0644 "$ROOT_DIR/infra/systemd/gateways.json.example" \
  "$PKG_ROOT/etc/irp/gateways.json.example"

cat > "$PKG_ROOT/DEBIAN/control" <<EOF
Package: irp-daemon
Version: $VERSION
Section: net
Priority: optional
Architecture: $ARCH
Depends: nodejs (>= 24.0.0), iproute2, iputils-ping, wireguard-tools, systemd (>= 254), polkitd
Recommends: systemd-resolved
Suggests: tor, snowflake-client
Maintainer: Internet Resilience Platform contributors
Description: Internet Resilience Platform daemon (Linux prerelease)
 Observes network health, records decisions, and (only when explicitly
 opted-in and authorized) applies bounded, verified, rollback-capable
 route changes. DNS writes for the non-root irp service account are restricted
 to systemd-resolved per-link nameserver updates by the packaged Polkit rule.
 Prerelease / developer-preview only — not production-certified.
EOF

cat > "$PKG_ROOT/DEBIAN/preinst" <<'EOF'
#!/bin/sh
set -eu
# Earlier prereleases shipped a symlinked pnpm layout. dpkg does not replace a
# symlink with a directory, so remove that package-owned tree before unpacking.
for modules in /usr/lib/irp/daemon/node_modules /usr/lib/irp/cli/node_modules; do
  if [ -d "$modules/.pnpm" ]; then
    rm -rf "$modules"
  fi
done
exit 0
EOF

cat > "$PKG_ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -eu

if ! getent group irp >/dev/null 2>&1; then
  groupadd --system irp
fi
if ! getent passwd irp >/dev/null 2>&1; then
  useradd --system --gid irp --home-dir /var/lib/irp --shell /usr/sbin/nologin irp
fi

install -d -o irp -g irp -m 0750 /var/lib/irp
install -d -m 0755 /etc/irp
# Upgrade: /etc/irp/irp.env is operator configuration and is never replaced or edited. The key
# credential lives in /etc/credstore (root-only) and is never created, read or removed here.
# The gateway stays off unless the operator enabled it in irp.env.
if [ ! -f /etc/irp/irp.env ]; then
  install -m 0640 -g irp /etc/irp/irp.env.example /etc/irp/irp.env
fi

if [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl enable irp-daemon.service || true
  # An upgrade stops the daemon (prerm) so its files can be replaced. Start it again only if it was
  # running, so a configured gateway is recovered from its persisted record rather than left
  # unmanaged; a host where the operator had stopped the daemon stays stopped.
  if [ -e /run/irp-daemon.restart-after-upgrade ]; then
    rm -f /run/irp-daemon.restart-after-upgrade
    systemctl start irp-daemon.service || true
  fi
fi
echo "irp-daemon: to use the irp CLI as your normal user, run: sudo usermod -aG irp \$USER (then log out and back in). Without it, run irp via sudo."
exit 0
EOF

cat > "$PKG_ROOT/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -eu
if [ -d /run/systemd/system ]; then
  if [ "${1:-}" = upgrade ]; then
    if systemctl is-active --quiet irp-daemon.service; then
      : > /run/irp-daemon.restart-after-upgrade
    fi
    systemctl stop irp-daemon.service 2>/dev/null || true
  else
    # Removing the package does not undo a live gateway: say so while the daemon can still answer.
    if systemctl is-active --quiet irp-daemon.service && irp gateway status 2>/dev/null | grep -q '"state": *"committed"'; then
      echo 'irp-daemon: a WireGuard gateway is still committed. Its interface and routes stay on this host after removal; run "irp gateway revert <id>" first (see irp gateway status).' >&2
    fi
    systemctl stop irp-daemon.service 2>/dev/null || true
    systemctl disable irp-daemon.service 2>/dev/null || true
  fi
fi
exit 0
EOF

cat > "$PKG_ROOT/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -eu
# Only purge removes operator configuration, daemon state and the service account. A plain
# removal keeps them. The key credential in /etc/credstore is root-owned operator data that this
# package never creates, so it is never touched here.
if [ "${1:-}" = purge ]; then
  rm -f /etc/irp/irp.env
  rmdir /etc/irp 2>/dev/null || true
  rm -rf /var/lib/irp
  if getent passwd irp >/dev/null 2>&1; then userdel irp 2>/dev/null || true; fi
  if getent group irp >/dev/null 2>&1; then groupdel irp 2>/dev/null || true; fi
fi
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
fi
exit 0
EOF

chmod 0755 "$PKG_ROOT/DEBIAN/preinst" "$PKG_ROOT/DEBIAN/postinst" "$PKG_ROOT/DEBIAN/prerm" "$PKG_ROOT/DEBIAN/postrm"

# Fail closed: nothing in the package may be a link or refer to this checkout.
if [ -n "$(find "$PKG_ROOT" -type l -print -quit)" ]; then
  echo "ERROR: package tree contains symlinks:" >&2
  find "$PKG_ROOT" -type l >&2
  exit 1
fi
if grep -rlF -- "$ROOT_DIR/" "$PKG_ROOT"; then
  echo "ERROR: the files above embed the build checkout path $ROOT_DIR" >&2
  exit 1
fi

# Reproducible output: canonical modes, and one timestamp (the commit's).
find "$PKG_ROOT" -type d -exec chmod 0755 {} +
find "$PKG_ROOT" -type f -perm /111 -exec chmod 0755 {} +
find "$PKG_ROOT" -type f ! -perm /111 -exec chmod 0644 {} +
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -c safe.directory="$ROOT_DIR" -C "$ROOT_DIR" log -1 --format=%ct)}"
find "$PKG_ROOT" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +

echo "==> Building .deb"
# Pin the compressor: dpkg defaults differ between distributions (xz vs zstd).
dpkg-deb --build --root-owner-group -Zxz "$PKG_ROOT" "$OUT_DIR/$PKG_NAME"
rm -rf "$PKG_ROOT"
# Relative name, so `sha256sum -c` works wherever the two files are copied.
(cd "$OUT_DIR" && sha256sum "$PKG_NAME" > "$PKG_NAME.sha256")
printf 'Built %s\n' "$OUT_DIR/$PKG_NAME"
printf 'Checksum: %s\n' "$(cat "$OUT_DIR/$PKG_NAME.sha256")"
