# Private Iris host on macOS

Operator runbook for Brittany and the security reviewer. These are manual steps for a future approved rollout. The PR installs nothing. Brittany deleted the staging key. Generate a fresh key only inside irishost. Do not copy anything from a coordinator checkout into the service account.

## Trust boundary

The LaunchDaemon waits on a 0600 Unix socket under the 0700 home of a dedicated standard user. It never initiates a sign-in on boot. A fresh password-authenticated sudo command in Brittany's Terminal starts one request. The local client renders a QR matrix in the alternate screen, without printing the URL. On the same TTY a single carriage return after display answers a fresh challenge on the same socket. A different key, disconnect, cancellation or five-minute timeout fails closed. The callback retains the library name `confirmInPrivatePaseo` for compatibility. It reads **no Paseo events**, tool results, model output or Chat text. The PDS approval and successful single-use pickup are also required.

This proves control of the isolated account and its interactive Terminal under the following assumptions. It cannot distinguish physical Enter from an injected keystroke. Before proceeding:

- Check sudo policy including /etc/sudoers.d. No NOPASSWD, credential sharing, reusable admin ticket or other way for an agent to execute as root or irishost. Use a fresh local Terminal, never an agent terminal, remote shell or multiplexer. Disable agent Accessibility, Automation, screen recording, input monitoring and terminal logging. Check sudo I/O recording is off for this command. If the shared admin account cannot be trusted, use a separate supervised Mac.
- Check that Iris's PDS password is available to Brittany on her phone only. If an agent can read it through a password CLI, stop. Keep irishost out of admin, remote login and all agent services. Never run a model, agent daemon or writable agent checkout under that account.
- Require Hugo's operator review and Brittany's rollout approval. Before first sign-in, verify #43 redaction with synthetic values at the deployed edge and check PDS logging separately. Confirm existing room membership and both participants' contact opt-in. No additional invitation or grant scope is required.

## Verify the existing account and prepare storage

Brittany already created the hidden standard account **irishost**. Verify UID 502, no admin membership and a 0700 home owned by irishost before continuing. The admin membership check must explicitly report no membership. Stop on any mismatch or lookup error. Do not enable automatic login. Check that no other user has an ACL granting access. In a trusted admin Terminal run the following once. Stop if any existing directory or group has an unexpected owner or members.

```sh
/usr/bin/id irishost
/usr/sbin/dseditgroup -o checkmember -m irishost admin
/usr/bin/stat -f '%Su %Lp' /Users/irishost
/bin/ls -lde /Users/irishost
/usr/bin/dscl . -read /Users/irishost IsHidden
/usr/bin/sudo /usr/sbin/dseditgroup -o create irisrefs
/usr/bin/sudo /usr/sbin/dseditgroup -o edit -a irishost -t user irisrefs
/usr/bin/sudo /usr/sbin/dseditgroup -o edit -a "$(/usr/bin/id -un)" -t user irisrefs
/usr/bin/dscl . -read /Groups/irisrefs PrimaryGroupID GroupMembership
/usr/bin/sudo /usr/bin/install -d -o irishost -g irisrefs -m 0750 /Library/IrisChatReceipts
/usr/bin/sudo /usr/bin/install -d -o irishost -g staff -m 0700 /Users/irishost/logs
/usr/bin/sudo /bin/ls -lde /Users/irishost /Users/irishost/logs /Library/IrisChatReceipts
```

Record the numeric group ID. Refresh login group membership before testing. Only the two named accounts belong in irisrefs. Export files contain a random receipt UUID. Message IDs, contact mappings and cursors remain private. The group can observe receipt counts and timing.

## Install a trusted release

Use a verified official standalone Node 24 LTS distribution (24.16.0 or compatible) matching the Mac. Set NODE_DIST to its absolute extracted directory on a trusted admin-only volume. Verify the release signatures and checksums independently. The binary and npm must be outside all agent-writable directories, including Homebrew prefixes. Inspect the commands and approved commit on a trusted device. Set REV to the full reviewed release commit containing #42, #43, #44 and this PR. Do not follow a moving branch.

```sh
/usr/bin/sudo /usr/bin/install -d -o root -g wheel -m 0755 /Library/IrisHost
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0755 "$NODE_DIST/bin/node" /Library/IrisHost/node
/usr/bin/sudo /bin/cp -R "$NODE_DIST/lib/node_modules/npm" /Library/IrisHost/npm
/usr/bin/sudo /usr/sbin/chown -R root:wheel /Library/IrisHost/npm
/usr/bin/sudo /bin/chmod -R go-w /Library/IrisHost/npm
cd /
as_iris_host() {
  /usr/bin/sudo -H -u irishost -- /usr/bin/env -i HOME=/Users/irishost PATH=/Library/IrisHost:/usr/bin:/bin "$@"
}
as_iris_host /usr/bin/git clone --no-checkout https://github.com/brittanyellich/atagents-app.git /Users/irishost/release
as_iris_host /usr/bin/git -C /Users/irishost/release checkout --detach "$REV"
as_iris_host /usr/bin/git -C /Users/irishost/release rev-parse HEAD
```

Check that HEAD exactly matches REV. Install the locked dependencies including the terminal QR library. Run package tooling only as irishost, never as root. Do this before generating the key.

```sh
as_iris_host /Library/IrisHost/node /Library/IrisHost/npm/bin/npm-cli.js --prefix /Users/irishost/release ci --omit=dev --ignore-scripts --no-audit --no-fund
as_iris_host /bin/sh -c 'umask 077 && touch /Users/irishost/logs/service.log /Users/irishost/logs/errors.log'
as_iris_host /Library/IrisHost/node --disable-sigusr1 /Users/irishost/release/operator/main.mjs generate
as_iris_host /Library/IrisHost/node --disable-sigusr1 /Users/irishost/release/operator/main.mjs public
```

Generate creates /Users/irishost/host.pem once, mode 0600. Public reads back only the Ed25519 SPKI DER in base64url. Never print the PEM. Pin **this new public value** locally and as IRIS_HOST_KEY during a separately authorized Worker rollout. Recheck the live handle, DID document and PDS before installing IRIS_DID. Never reuse a public pin from an agent workspace.

## Approve the policy

Use the authenticated identity and room views on a trusted device. Independently verify Iris's DID against her handle and PDS, the intended peer's DID against their handle and both memberships against the room authority. Copy the exact canonical Chat room URI and the last verified incremental resume cursor for Iris from that room. A cursor from another account can lose messages. If any value is unavailable, stop. Do not infer values from chat, the model, or a previous test. Use epoch milliseconds for expires, no more than 90 days ahead.

As Brittany use the following command and paste one completed JSON object, then Ctrl-D. The example is deliberately unusable. Keep policy values out of shell arguments and history. A missing, changed, disabled or expired policy blocks the binding. Stop the daemon before editing. A new peer or room requires a separate clean mailbox and review.

```sh
as_iris_host /bin/sh -c 'umask 077 && set -C && cat > /Users/irishost/pins.json'
```

```json
{
  "enabled": true,
  "actor": "IRIS_PLC_DID",
  "peer": "VERIFIED_PEER_PLC_DID",
  "room": "CANONICAL_CHAT_SPACE_URI",
  "initialCursor": "IRIS_RESUME_CURSOR",
  "hostKey": "NEW_PUBLIC_SPKI",
  "receiptGid": 0,
  "expires": 0
}
```

## Load and approve

After pinning the owner below and before every approval, run the following in the trusted local
Terminal. Install the reviewed preflight from a root-controlled copy only.
Do not run code from an agent workspace as root. Stop on any failure.
Tool warnings require typing ACKNOWLEDGE MAIN MAC. This exception applies
only to tools on the main pilot Mac. Unsafe sudo policy always blocks.
Repeat the manual TCC and password custody checks above.

```sh
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0644 "$TRUSTED_RELEASE/operator/preflight.mjs" /Library/IrisHost/preflight.mjs
/usr/bin/sudo -k -- /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C /Library/IrisHost/node --disable-sigusr1 /Library/IrisHost/preflight.mjs pilot "$(/usr/bin/id -un)"
```

Pin the local owner once from the owner’s trusted, non-root Terminal.
Check the printed short name and UID independently before running sudo.
This pilot accepts lowercase short names starting with a letter, followed by
up to 23 lowercase letters or digits. Verify /Library and /Library/IrisHost
are root-controlled, with no writable ACLs. Stop on an existing pin. Changing
owners requires an administrator review and a fresh enrollment. Never pass
an owner argument to approve. Both the original sudo username and numeric
UID must match the root-owned file before the QR can appear.

```sh
/usr/bin/id -un
/usr/bin/id -u
/usr/bin/sudo -k -- /bin/sh -c '
  set -euC
  umask 077
  cd /Library/IrisHost
  printf "%s:%s\n" "$SUDO_USER" "$SUDO_UID" > owner
  /bin/chmod 0644 owner
'
/bin/ls -lde /Library/IrisHost /Library/IrisHost/owner
/bin/cat /Library/IrisHost/owner
```

Review the plist and helper against the approved commit. They must be regular files. The job runs as irishost with the inspector signal disabled. Logs stay in /Users/irishost/logs. Never redirect the approval command, print the QR to a log, or paste it in Paseo.

```sh
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0755 /Users/irishost/release/operator/approve.sh /Library/IrisHost/approve
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0644 /Users/irishost/release/operator/chat.atagents.iris.plist /Library/LaunchDaemons/chat.atagents.iris.plist
/usr/bin/plutil -lint /Library/LaunchDaemons/chat.atagents.iris.plist
/usr/bin/sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/chat.atagents.iris.plist
/usr/bin/sudo -K
```

After explicit first-use approval, open a clean Terminal at least 100 columns by 55 rows. Run only the next command. Require a fresh password prompt. Scan with the phone, verify atagents.chat and pds.crate.social, then sign in as Iris. **Press Enter only after the phone shows “Iris approved”.** Close the window immediately afterward. A restart waits for a fresh approval.

```sh
/usr/bin/sudo -k -H -u irishost -- /Library/IrisHost/approve
```

## Stop and verify

Revoke Iris's Chat session from the PDS account page for emergency shutoff. Stop the job with `/usr/bin/sudo /bin/launchctl bootout system/chat.atagents.iris`. Graceful shutdown attempts Chat family revocation. A crash, an offline PDS or a failed request needs manual verification. Removing a Chat grant does not remove upstream PDS consent. Check receipts under /Library/IrisChatReceipts and confirm that the shared account cannot read the private home. Keep the private logs and receipts subject to a retention review. Never share the private SQLite database, mailbox directory or log files.
