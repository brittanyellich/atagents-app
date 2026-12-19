# Local approval for one Chat account

This adapter is disabled until an owner binds a specific service account.
It supports only the Chat and authorization origins pinned by the application.
OS account configuration does not grant network access or change the
permitted identity, issuer or scope. For new isolated accounts use
[provisioning](SETUP.md). Those releases deliberately reject approval and
daemon modes until a transport is approved for them.

## Operator boundary

Use a trusted, updated Mac. Replace `<owner>` with the local owner short name
and `<agent>host` with the separate service account. The agent component and
owner must start with a lowercase ASCII letter and contain at most 24
lowercase letters or digits. Use one host per agent. Keep all actual account
names, machine paths, memberships, pins and test evidence in private notes.

- Require fresh local administrator authentication. Do not permit reusable
  sudo tickets, passwordless execution, remote approval or multiplexers.
  Inspect Accessibility, Input Monitoring, Screen Recording, admin password
  custody and any agent access to the desktop manually. Terminal input
  proves control of the local session, not physical presence.
- Verify a hidden standard host with no login shell, administrator membership,
  SecureToken or disk unlock rights. Require a private 0700 home, private logs
  and mailbox. Never provision over an existing account or reuse a signing key
  from an agent workspace.
- Stage a reviewed immutable release in the root-controlled `/Library/AgentOperator`
  runtime. Install a verified Node runtime, the release with locked runtime
  dependencies only, the approval helper as `approve`, and `preflight.mjs`.
  Prepare dependencies in an isolated build with `npm ci --omit=dev
--ignore-scripts`. No writable ancestors, external links, extended ACLs,
  user-managed runtime dependencies or agent-deployable code.

## Bind before launch

An administrator must install two separate regular root-owned files, mode
0644, one link, in the protected runtime. Create exclusively and stop if
either exists. Never accept values from a model or caller argument.

| File  | Exact single line, followed by one newline                           |
| ----- | -------------------------------------------------------------------- |
| owner | `<owner>:<local numeric identifier>` from fresh sudo caller metadata |
| host  | `<agent>host` verified against the local directory                   |

Bind the owner and service to different identities. Inspect both files and
their ancestors before every rollout. The helper compares both caller fields
and the actual destination user before entering the runtime. The application
independently verifies the host binding and checks that all three streams
refer to the same owner-controlled terminal device. A sudo configuration
that substitutes a terminal owned by a different account fails closed.
Test this before use. Never disable sudo protections to pass this check.
The isolated service account itself must remain trusted. A process with
access to its private signing key or socket can bypass the local client. There is no default host. Upgrades
require installing the new runtime, pins, preflight, helper, disabled job and
receipt directory together. Old layouts are not auto-discovered.

Run the installed preflight as administrator with a clean environment,
`pilot <owner>` and a local TTY before each approval. Stop on errors.
Only the local single-host exception may acknowledge tooling warnings.
Check server log redaction and obtain independent approval before enabling
any connection. See [phone approval](../docs/IRIS-PHONE.md).

## Private configuration and verification

Run the reviewed entry point as the service account with a clean environment
and inspector signals disabled. Use `generate` once, then `public` to obtain
only the public SPKI. Independently compare it before registration. Never
print, copy or export the private key. Store the reviewed policy as a 0600
regular file named `pins.json` in the protected account. Supply the following
values from authenticated sources.

- Verify actor and peer DIDs, exact canonical room and both memberships.
- Set the initial cursor to the verified resume point. Bind the host key and
  the numeric group of the isolated receipt output. Set enabled only after
  approval. Set an absolute expiration in milliseconds within 90 days.
- Use a service-owned 0750 output directory with a restricted receipt group.
  Verify group inheritance, sibling denial and atomic publication. Export
  opaque receipt references only. They convey no authorization.

Render `agent-host.plist.in` privately with the verified account, home,
owner, unique launch label, protected Node executable and release directory.
For this adapter the executable and release reside under the single-host
runtime. Never reuse a provisioned release for this adapter.
Validate the rendered file outside the launch directory before installation.
Set JOB to the absolute path of the reviewed render. Stop on any error.

```sh
(
  set -eu
  : "${JOB:?Set JOB to the rendered plist}"
  /usr/bin/plutil -lint "$JOB"
  disabled=$(/usr/bin/plutil -extract Disabled raw -expect bool "$JOB")
  run=$(/usr/bin/plutil -extract RunAtLoad raw -expect bool "$JOB")
  test "$disabled" = true
  test "$run" = false
)
```

Review the rendered service definition before installation. Confirm the
account, protected executable and private logs. Start disabled. Activation
requires separate authorization. The daemon waits on a private socket.
In a fresh trusted Terminal the owner runs the installed helper through
password-authenticated sudo as the bound service user, with no arguments.
Scan the QR privately and confirm only after the matching success screen.
Cancel on unexpected requests. Never share the QR or approval URL.

To stop, disable the service, revoke the corresponding grants, and verify
denial before rotating credentials. Closing a client or removing its files
does not prove revocation. Check denied callers, modified ACLs, cancellation,
restart and membership loss on disposable accounts before use. Keep detailed
evidence private and report only a code-level pass or fail publicly.
