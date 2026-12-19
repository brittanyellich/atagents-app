# Per-agent macOS provisioning for review

Do not run on the pilot. Keep the existing irishost account and its manual
runbook. No rollout is authorized. This installer provisions local storage,
an isolated sender user, an Ed25519 key and an **unloaded** LaunchDaemon. It does not connect Chat.
The current transport and QR still target Iris. Provisioned releases reject
daemon and approval commands until a separate per-owner transport, verified
DID binding, pins and approval flow are reviewed. Never load this plist yet.

## Mac-only work

Use the owner’s trusted, updated Mac with FileVault and a fresh local admin
Terminal. Verify there is no agent access to admin credentials, sudo tickets,
Accessibility, input capture or password stores. Do not grant passwordless
sudo. Use lowercase local short names of up to 24 letters or digits starting
with a letter. An agent short name must be unique on this Mac across owners.
The owner must be a local administrator with an ordinary login UID.

1. Review and verify a release on a trusted device. Stage a separate sealed
   runtime at /Library/AgentHosts/bluehost for example agent blue. Supply
   the verified Node 24 executable as node and the reviewed application as
   release, with locked production dependencies prepared in isolation using
   npm ci --omit=dev --ignore-scripts --no-bin-links. No .git, secrets or workspace links.
   The full tree including parent directories must be root-owned, readable
   and traversable by the host, with no symlinks or hard-linked files, writable files for
   other users or inherited write ACLs. Inspect recursively before executing
   privileged code. The script also checks the runtime recursively and rejects ACLs.
2. Preview as an ordinary user. After security approval, the owner runs the
   second command from that same verified release. Replace alex and blue.
   Type a different long random password at each macOS account prompt for the host and sender.
   Do not store it anywhere. The host never logs in interactively. Never enter it in a shell argument.

```sh
cd /Library/AgentHosts/bluehost/release/operator
AGENT_HOST_PLAN_ONLY=1 /bin/sh ./setup-agent-host alex blue
/usr/bin/sudo -k -- /bin/sh /Library/AgentHosts/bluehost/release/operator/setup-agent-host alex blue
```

3. Validate the hidden account, non-admin membership, home mode 0700,
   private logs, public key fingerprint, plist and owner-only receipt group
   independently. Only the public SPKI is printed on stdout. The owner
   must verify and pin it against the correct agent before any activation.
   Keep hosts and senders out of the owner receipt group. Use the per-agent sender group GID for the private host outbox. See RECEIPTS.md. macOS files inherit the parent
   directory group. Test this on the target volume before use. A different
   group must fail closed. The group sees opaque receipt references only.
4. Existing accounts, homes, plists and reservations are never adopted.
   On error leave the reservation in place. Inspect partial state as admin,
   disable any incomplete account and reconcile manually before retrying.
   Never remove a key or group used by another host. No automatic rollback.

If SecureToken or FileVault exclusion fails, stop and have the administrator
inspect the partial account before continuing. Never remove unlock access
automatically. Require explicit Disabled true and RunAtLoad false booleans.

## Evidence before first use

Wait for owner approval to use the M1 before its final setup. Use throwaway
accounts only, with no real Chat, PDS, pins or tailnet access. Record sanitized
evidence on the PR. Erase All Content and Settings again before final use.

- Capture member and nonmember dseditgroup output and exit codes, home
  creation and ownership, SecureToken exclusion and FileVault exclusion.
- Verify /Library traversal and a root-owned 0700 provisioning reservation.
  Confirm the reservation does not break subsequent integrity checks.
- Check launchctl print-disabled system for the disabled label. Repeat with
  a changed plist template and confirm no unsafe job is installed.

Test on that disposable Mac with two owners and two agents each, shared-group reuse
for siblings, cross-owner denial, name collisions, ACLs, admin lookup failure,
key recovery after interrupted setup and launchd permissions. Fixture tests
exercise planning only. Initial provisioning and recovery stay Mac-only.

The installer records the invoking owner’s verified sudo name and UID in
`/Library/AgentHosts/<host>/owner` under the root-controlled runtime. An
existing pin blocks installation. This reserves the binding for a future
transport. It does not enable generic approval. The local pilot still checks
`/Library/IrisHost/owner` and rejects ACLs on that file or its parent before
calling the host runtime. Reinstall the reviewed helper before first use.

The dedicated installer always runs preflight before reservation. Unreadable
policy, unsafe sudo settings and detected agent tools block installation.
Check Accessibility, Input Monitoring, Screen Recording and administrator
password custody manually. Inspect other tool locations, sudo includes,
directory policy and previous grants. A clean scan is not proof of absence.
The pilot-only warning acknowledgement cannot override dedicated setup.
