#!/bin/sh
# Installs the WireGuard private key for irp-daemon as a systemd credential and prints the PUBLIC
# key to register on the gateway peer. The private key is never taken from the command line or
# environment, never printed, and the file is root-only (systemd hands it to the service in a
# private ramfs; see docs/operations/debian-wireguard-gateway.md).
#
#   irp-provision-wireguard-key --generate        create a new key pair
#   irp-provision-wireguard-key < keyfile         import an existing private key from stdin
#   irp-provision-wireguard-key                   prompt (input hidden)
#
# Options: --name NAME (default irp-wireguard-key; must match IRP_WIREGUARD_CREDENTIAL_REF)
#          --force     replace an existing credential (refused otherwise, so an upgrade or a second
#                      run cannot destroy a working key)
set -eu
umask 077

NAME=irp-wireguard-key
GENERATE=0
FORCE=0
DIR=${IRP_CREDSTORE_DIR:-/etc/credstore}

while [ $# -gt 0 ]; do
  case "$1" in
    --generate) GENERATE=1 ;;
    --force) FORCE=1 ;;
    --name) shift; NAME=${1:?--name needs a value} ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

case "$NAME" in
  [A-Za-z0-9]*) ;;
  *) echo "invalid credential name" >&2; exit 2 ;;
esac
if ! printf '%s\n' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'; then
  echo "invalid credential name (letters, digits, _ and -; at most 64)" >&2
  exit 2
fi
if [ "$(id -u)" != 0 ] && [ -z "${IRP_CREDSTORE_DIR:-}" ]; then
  echo "must run as root: the credential store is root-only" >&2
  exit 1
fi
command -v wg >/dev/null 2>&1 || { echo "wg not found: install wireguard-tools" >&2; exit 1; }

[ "$NAME" = irp-wireguard-key ] || echo "note: irp-daemon.service imports only 'irp-wireguard-key'; add ImportCredential=$NAME in a drop-in and set IRP_WIREGUARD_CREDENTIAL_REF=$NAME" >&2
TARGET="$DIR/$NAME"
if [ -e "$TARGET" ] && [ "$FORCE" != 1 ]; then
  echo "$TARGET already exists; keeping it (use --force to replace)" >&2
  exit 3
fi

if [ "$GENERATE" = 1 ]; then
  KEY=$(wg genkey)
elif [ -t 0 ]; then
  printf 'WireGuard private key (input hidden): ' >&2
  stty -echo 2>/dev/null || true
  trap 'stty echo 2>/dev/null || true' INT TERM EXIT
  IFS= read -r KEY || true
  stty echo 2>/dev/null || true
  echo >&2
else
  IFS= read -r KEY || true
fi

if ! printf '%s\n' "$KEY" | grep -Eq '^[A-Za-z0-9+/]{43}=$'; then
  echo "input is not a WireGuard private key (44 base64 characters)" >&2
  exit 1
fi

install -d -m 0700 "$DIR"
TMP=$(mktemp "$DIR/.$NAME.XXXXXX")
trap 'rm -f "$TMP"' EXIT
printf '%s\n' "$KEY" > "$TMP"
chmod 0600 "$TMP"
PUBLIC=$(printf '%s\n' "$KEY" | wg pubkey)
mv -f "$TMP" "$TARGET"
trap - EXIT
unset KEY

echo "credential installed: $TARGET (root, 0600)" >&2
echo "public key (register this on the gateway peer):" >&2
echo "$PUBLIC"
