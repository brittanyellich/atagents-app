# Receipt transport for isolated Macs

Review only. Do not start either service, install policy, create users or
move the pilot until the owner and Hugo approve. This replaces the private
CA suggestion in the design with direct self-signed leaf and SPKI pins.
It does not enable the Chat host or change local Terminal confirmation.

## Per-owner boundaries

Generate a test policy with receiptPolicy(senderTag, receiverTag, adminTag,
port) using distinct device tags from the owner’s private configuration.
Never publish a deployed policy. Test the effective policy including existing
grants and wildcard rules. Keep administrative credentials outside agent
reach. The receiving device must never also hold the management tag.

- The dedicated host initiates outbound connections. Setup creates
  `<agent>send` with the same account checks as the host. Only this sender
  belongs to `<agent>-sendrefs`. Use its GID in the host receipt policy.
  The sender reads /Library/AgentReceipts-<agent>host. It has no access
  to the host mailbox, OAuth tokens, host signing key or approval socket.
- On the workstation use the collector installer below for a hidden standard `<agent>recv`
  user per collector with no interactive shell, admin, SecureToken or
  FileVault unlock. Verify as for the sender. Never run as the owner or
  an agent. Give it a 0700 home and its own 0750 directory at
  /Library/AgentQueue-<agent>recv, owned by that receiver and grouped
  to the authorized recipient. Verify actual group membership. A shared
  recipient UID means **all** processes there can see and forge hints.
  Nothing in this queue grants access. Recheck Chat permissions on use.
- Each pair needs a distinct port and rule. Use one policy per pair.
  Never multiplex recipients on one listener or reuse keys or queues.

## Workstation collector provisioning

Use the same sealed runtime and local administrator checks as
[host setup](SETUP.md), substituting `<agent>recv` for the service account.
Stage the reviewed release and node executable in that receiver’s runtime.
Replace the placeholders before preview. Only after approval, run the
second command from that trusted operator directory.

```sh
AGENT_HOST_PLAN_ONLY=1 /bin/sh ./setup-agent-host --collector '<owner>' '<agent>'
/usr/bin/sudo -k -- /bin/sh ./setup-agent-host --collector '<owner>' '<agent>'
```

Enter a long random account password at the local prompt and do not retain
it. The installer rejects existing accounts, checks non-admin status, no
interactive shell, no SecureToken and no disk unlock by name or identifier.
It verifies the private home, creates the owner-readable queue and exits.
No host, sender, keys or service are started. The workstation may acknowledge
tool warnings only from the receiver runtime. Unsafe sudo policy always
blocks setup. Manually verify that the owner and receiver are separate and
agents cannot access administrator credentials or capture input.

Before each start and after account or disk-policy changes, run
`setup-agent-host --verify-collector <owner> <agent>` under fresh local
administrator authentication from the same reviewed release. Stop the
collector before changing account policy. This read-only audit rechecks
the pin, hidden state, admin exclusion, shell and boot access. At intake
the unprivileged receiver rechecks identity, shell and group membership.
Boot access verification remains an administrator check. Never grant the
service elevated rights to inspect disk unlock policy.

The workstation queue uses the local owner-only references group. The same
group name on a dedicated host is reserved and validated for compatibility
with local receipt tools. It has no access to sender outboxes and grants
no cross-machine permissions. Do not add either service to that group.
The runtime rejects extended ACLs or inspection errors on the configuration
directory, account configuration, private files, outbox and queue.

## Quarantine and resume

If a malformed hint or a hint older than seven days blocks a sender, stop
the sender and pause the writer before inspecting the affected outbox as
the owner. Compare file metadata with the private ledger. Do not follow
links or open a suspect file in an agent workspace. Move the suspect entry
itself into an owner-only 0700 quarantine outside the watched directory on
the same volume. Preserve its timestamp and record the reason privately.
If the entry cannot be identified safely, keep delivery stopped. Reconcile
missed work against the authorized source. Never reset timestamps or replay
expired hints. After checking ownership, group and ACLs again, restart the
same isolated sender using its reviewed service definition, then resume
the writer. Confirm the private status returns to ready and a new test
receipt arrives once. Leave the ledger intact and stop again on recurrence.

## Offline configuration for review

Generate a unique self-signed non-CA TLS leaf and key inside each service
account, with no shared root. Store key.pem (0600) and cert.pem (0600) in its
home. Independently compare each peer’s SHA-256 SPKI hex digest and exact
PEM on trusted consoles. Rotate manually at least annually, before expiry
and immediately on compromise. No automatic enrollment or fallback.

Stage the reviewed code and Node under root control outside user workspaces.
Use a root-owned 0755 /Library/AgentReceipts directory and 0644 root-owned
`<account>.json` file per machine. Reject ACLs, external links and unexpected
members manually. Configure account, owner, ownerUid, hostUid (host writer
UID on sender), gid (local output group), address (collector private overlay IPv4),
port, ca (the peer leaf PEM only), pin (its digest), and enabled.
Keep disabled until separately approved. Run operator/receipt-service.mjs
as the matching isolated account with a clean environment, umask 077 and
Node inspector signals disabled. No production launch job is installed.
Stop both processes before changing a mapping. Revoke the network grant,
stop services, remove pins and quarantine queues before any reassignment.
A file edit alone cannot terminate an in-flight delivery.

Sender watches local files and retries transient failures with capped backoff.
Collector publishes and syncs before acknowledging. A crash can republish
the same UUID. Deduplicate at the reader. The ledger retains opaque IDs
until owner maintenance. Keep the outbox and ledger together, check disk
capacity and reconcile before pruning. Do not replay expired receipts.
The owner reads the sender's private receipt-status file directly over
the existing owner-controlled management connection with administrator access,
and the collector status locally. Set a phone reminder to check at least
daily. A blocked, delayed, stale or missing status needs investigation.
This is a pull alert with no new egress, no agent relay and no real-time
delivery guarantee. Never send logs through agents.

## Required offline and deployment checks

Test role separation and denial of receiver-initiated access in an isolated
policy fixture. Before rollout independently verify effective denial while
the destination is online. Test wrong pins, revocation, sibling isolation,
duplicate delivery, offline recovery, status visibility and disk exhaustion.
Keep deployment evidence private. No deployment is included here.

The read-only collector audit repeats the installation checks for queue
ownership, exclusive group membership, permissions and ACLs. At intake,
verifyQueueGroup performs several synchronous directory-service lookups
per check. Measure tail latency under load before raising the current
120 requests per minute limit. Preserve per-request revocation checks.
