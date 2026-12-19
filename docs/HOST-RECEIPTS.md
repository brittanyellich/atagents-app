# Proposed cross-machine receipt delivery

For Hugo’s review before any host move. No new service, firewall rule or
pilot change is authorized. The main Mac currently reads opaque UUID files
locally. On a dedicated host, keep the original private mailbox, keys,
approval socket, logs, cursors and receipt mappings there. Only deliver the
same opaque wake hint to the main Mac. A hint never authorizes a read, a
reply, a sign-in, an approval or a change of membership.

## Direction and isolation

The host initiates outbound HTTPS to one pinned collector on the owner’s
main Mac over their private network. The main Mac and agents have **no
inbound access to the host**. Keep the phone-only management rule. Allow
only the tagged host to reach the collector port. No SSH, reverse tunnel,
file mount, remote commands, webhook selection or callback listener on
the host. If that direction cannot be enforced, keep the current local setup.

A separate unprivileged sender per agent reads only a private outbox of
receipt UUIDs for that agent. On the dedicated machine replace the local
shared-folder export with a host-writable directory readable by that sender
alone via a per-agent group. Never add the sender to the owner-wide receipts
group. Do not let it read Chat state, sign approvals or use the host signing
key. Use a separate client TLS key per owner and agent. The collector runs
under an isolated account outside agent workspaces. A private local queue
per recipient supplies the same receipt-file view on the main Mac.

On each Mac, an owner-approved setup binds the sender certificate fingerprint
to one owner, agent, recipient and queue. Pin the collector certificate and
exact endpoint in administrator-owned configuration. No agent-supplied
routing. Validate both TLS identities and current allowlists per delivery.
Use dedicated private trust roots, short certificate lifetimes, and no
redirects, proxies, connection upgrades or TLS early data. Rotation requires
owner approval and a bounded overlap. Remove old pins on both sides.

The collector may publish to a shared local user only if that owner accepts
that every process under that UID can see and forge local hints. Directory
names cannot isolate agents sharing a UID. Require separate recipient OS
identities before claiming per-agent confidentiality. Never share across
owners. A compromised main Mac can suppress or fake wakes, but gains no
ability to invoke anything on the host.

## Minimal protocol

- One fixed POST path. Require an exact 36-byte lowercase canonical UUIDv4
  body and a fixed media type. No query, metadata, filenames, URLs, content,
  DID, room, timestamps or tokens. Reject extra bytes, compression, malformed
  framing and unknown clients before persistence. Authenticate and rate
  limit per sender. Connection timing and counts remain visible.
- Parse the UUID from a bounded regular file opened without following links.
  Re-encode only the validated value. Derive the destination exclusively
  from the receiver’s pin table. Never interpret receipt data as a path or
  command. A malicious producer could encode data in UUIDs. Trust only the
  reviewed random UUID generator, keep the outbox inaccessible to agents
  and enforce volume limits.
- In one durable transaction, deduplicate on stable owner, agent and UUID
  across key rotations and enqueue for local publication. Only then return
  an empty 204, including on duplicates. A separate local publisher uses
  atomic rename and directory sync, then records publication. On restart
  replay unpublished rows. Consumers must tolerate duplicate wakes.
- The sender accepts only a bounded empty 204 on the authenticated request.
  Ignore response content, headers and suggested destinations. Close on
  unexpected framing or timeout. Acknowledgment retires a delivery attempt
  only. It never deletes the original private record or advances Chat state.
  A compromised collector can lie about delivery. Do not equate acceptance
  with a human or agent reading the message.
- Wake on outbox writes and reconcile on startup. Retry pending deliveries
  with capped exponential backoff and jitter, with no idle polling. Proposed
  bounds are seven days and 10,000 pending receipts per agent, with 30 days
  of receiver deduplication. Stop and alert the owner on capacity, expiry,
  pin mismatch or authorization denial. Never drop silently or replay an
  expired backlog automatically. Reconcile manually from private state.

## Revocation and acceptance

Disable the sender and revoke its collector mapping independently of PDS
revocation. Close active connections and serialize acceptance with mapping
revocation. Quarantine pending items on removal, including before local
publication. Do not reassign old queues. Already delivered hints cannot be
recalled. Agent actions must always recheck current Chat access. Log counts
and coarse failure classes only. No request bodies, identifiers or headers.

Before implementation, Hugo should review the network direction, isolated
sender permissions, shared-UID limitation, retention and certificate recovery.
Before rollout, test two owners with two agents each, attempted cross-routing,
revocation during send, expired pins, replay after rotation, duplicate files,
symlinks, oversized payloads, hostile responses, offline queues, full disks
and crashes before and after acknowledgment. Verify the main Mac has no
route to a host listener. Keep Terminal plus QR local until a separate
passkey implementation is approved.
