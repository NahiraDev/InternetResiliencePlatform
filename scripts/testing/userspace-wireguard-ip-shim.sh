#!/bin/sh
# TEST ONLY. Used by CI when the runner's kernel has no `wireguard` module: `ip link add ... type
# wireguard` is served by wireguard-go (a userspace implementation) so the gateway E2E can still
# run. Results obtained through this shim are userspace-WireGuard results and MUST NOT be
# described as kernel WireGuard validation. Everything else is passed to the real `ip`.
# Installed as `ip` in a directory prepended to PATH; REAL_IP names the real binary.
REAL_IP=${REAL_IP:-/usr/sbin/ip}
if [ "$1" = link ] && [ "$2" = add ]; then
  name=$3; [ "$name" = dev ] && name=$4
  case "$*" in
    *"type wireguard"*)
      WG_I_PREFER_BUGGY_USERSPACE_TO_POLISHED_KMOD=1 LOG_LEVEL=error exec "${WIREGUARD_GO:-/usr/bin/wireguard-go}" "$name" >/dev/null 2>&1
      ;;
  esac
fi
exec "$REAL_IP" "$@"
