#!/bin/sh
set -eu
# Invoked only with a fresh sudo password in Brittany's own Terminal.
[ "$#" -eq 0 ] && [ "${SUDO_USER:-}" = brittany ] &&
  [ "$(/usr/bin/id -un)" = irishost ] && [ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exit 1
cd /Users/irishost
exec /usr/bin/env -i HOME=/Users/irishost PATH=/usr/bin:/bin IRIS_OPERATOR="$SUDO_USER" \
  /Library/IrisHost/node --disable-sigusr1 /Users/irishost/release/operator/main.mjs approve
