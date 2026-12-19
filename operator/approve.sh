#!/bin/sh
set -eu
# Install in the root-controlled runtime. The caller selects no identity.
[ "$#" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ -n "${SUDO_UID:-}" ] &&
  [ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exit 1
root=/Library/AgentOperator
pin=$root/owner
binding=$root/host
check_pin_tree() {
  unsafe=$(/usr/bin/find /Library "$root" "$pin" "$binding" -prune \( -acl -o -type l -o ! -user root -o -perm -020 -o -perm -002 \) -print) || return 1
  [ -z "$unsafe" ] || return 1
  unsafe=$(/usr/bin/find "$root" \( -acl -o ! -user root -o -perm -020 -o -perm -002 \
    -o -perm -4000 -o -perm -2000 -o ! \( -type d -o -type f \) \
    -o \( -type f -links +1 \) \) -print) || return 1
  [ -z "$unsafe" ]
}
check_pin_tree || exit 1
for file in "$pin" "$binding"; do
  [ -f "$file" ] && [ ! -L "$file" ] &&
    [ "$(/usr/bin/stat -f '%u:%Lp:%l' "$file")" = 0:644:1 ] || exit 1
done
printf '%s:%s\n' "$SUDO_USER" "$SUDO_UID" | /usr/bin/cmp -s - "$pin" || exit 1
account=$(/usr/bin/id -un)
[ "$account" != "$SUDO_USER" ] && [ "$(/usr/bin/id -u)" != "$SUDO_UID" ] || exit 1
printf '%s\n' "$account" | /usr/bin/cmp -s - "$binding" || exit 1
printf '%s\n' "$account" | LC_ALL=C /usr/bin/grep -Eq '^[a-z][a-z0-9]{0,23}host$' || exit 1
cd "$root"
exec /usr/bin/env -i HOME="/Users/$account" PATH=/usr/bin:/bin AGENT_OPERATOR="$SUDO_USER" AGENT_OPERATOR_UID="$SUDO_UID" \
  "$root/node" --disable-sigusr1 "$root/release/operator/main.mjs" approve
