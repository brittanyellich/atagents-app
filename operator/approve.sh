#!/bin/sh
set -eu
# Invoked only with a fresh sudo password in the owner's own Terminal.
[ "$#" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ -n "${SUDO_UID:-}" ] &&
  [ "$(/usr/bin/id -un)" = irishost ] && [ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exit 1
# Reject the wrong caller before executing any code in the service home.
pin=/Library/IrisHost/owner
[ -f "$pin" ] && [ ! -L "$pin" ] &&
  [ "$(/usr/bin/stat -f '%u:%Lp:%l' "$pin")" = 0:644:1 ] &&
  printf '%s:%s\n' "$SUDO_USER" "$SUDO_UID" | /usr/bin/cmp -s - "$pin" || exit 1
cd /Users/irishost
exec /usr/bin/env -i HOME=/Users/irishost PATH=/usr/bin:/bin IRIS_OPERATOR="$SUDO_USER" IRIS_OPERATOR_UID="$SUDO_UID" \
  /Library/IrisHost/node --disable-sigusr1 /Users/irishost/release/operator/main.mjs approve
