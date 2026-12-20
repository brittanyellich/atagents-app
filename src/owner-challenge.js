// Internal protocol only. No HTTP mount. The authenticated PDS adapter owns
// the browser transaction, device binding and upstream credentials.
import { createHash, verify, X509Certificate } from "node:crypto";
import { cloudStore } from "./cloud-store.js";
import { participantDispatch } from "./participant-dispatch.js";
import { participant, validateRpKey } from "./authority-lease.js";
import { nonce } from "./store.js";

const policy = "chat-participant-v1:list_rooms,start,history,send";
const sha = (bytes) => createHash("sha256").update(bytes).digest();
const valid = (x) =>
  typeof x === "string" &&
  /^[A-Za-z0-9_-]{43}$/.test(x) &&
  Buffer.from(x, "base64url").toString("base64url") === x;
const octets = (x) =>
  Array.isArray(x) &&
  x.length === 32 &&
  x.every((n) => Number.isInteger(n) && n >= 0 && n < 256);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const now = () => Math.floor(Date.now() / 1000);
function requireValid(ok) {
  if (!ok) throw Error("Chat approval unavailable");
}
function parse(raw, keys) {
  requireValid(typeof raw === "string" && raw.length <= 8192);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    requireValid(false);
  }
  requireValid(
    value &&
      equal(Object.keys(value), keys.split(" ")) &&
      JSON.stringify(value) === raw,
  );
  return value;
}

// Match the exact compact serde bytes in agent_phone::Terms and
// agent_host_proof::Terms. Re-encoding is only a canonicality check.
export function checkChallenge(pins, { challenge, terms }, pickup, oauth) {
  const {
    owner,
    agent,
    issuer,
    client,
    resource,
    redirect,
    publicKey,
    receiptPin,
  } = pins;
  requireValid(
    publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519",
  );
  const pin = sha(publicKey.export({ type: "spki", format: "der" }));
  requireValid(
    valid(receiptPin) &&
      receiptPin !== pin.toString("base64url") &&
      receiptPin !== Buffer.alloc(32).toString("base64url"),
  );
  requireValid(
    owner !== agent &&
      [owner, agent].every(
        (d) => typeof d === "string" && /^did:plc:[a-z2-7]{24}$/.test(d),
      ),
  );
  for (const url of [issuer, client, resource, redirect]) {
    requireValid(typeof url === "string" && URL.canParse(url));
    const u = new URL(url);
    requireValid(
      u.protocol === "https:" && !u.username && !u.password && !u.hash,
    );
  }
  requireValid(
    new URL(issuer).origin === issuer && valid(pickup) && valid(oauth),
  );
  const t = parse(
    terms,
    "pilot client resource redirect policy id pickup oauth_request incarnation owner_epoch agent_epoch created expires",
  );
  const h = parse(
    challenge,
    "domain issuer owner agent pin purpose nonce commitment created expires",
  );
  const digest = sha(terms);
  requireValid(
    equal(t.pilot, { owner, agent, host_spki_sha256: [...pin] }) &&
      t.client === client &&
      t.resource === resource &&
      t.redirect === redirect &&
      t.policy === policy &&
      equal(t.pickup, [...Buffer.from(pickup, "base64url")]) &&
      equal(t.oauth_request, [...Buffer.from(oauth, "base64url")]) &&
      typeof t.owner_epoch === "string" &&
      typeof t.agent_epoch === "string" &&
      [t.id, t.incarnation, t.pickup, t.oauth_request, h.nonce].every(
        (x) => octets(x) && x.some(Boolean),
      ) &&
      h.domain === "agent-host-proof/v1" &&
      h.purpose === "ChatParticipant" &&
      h.issuer === issuer &&
      h.owner === owner &&
      h.agent === agent &&
      equal(h.pin, [...pin]) &&
      equal(h.commitment, [...digest]),
  );
  const time = now();
  for (const part of [t, h])
    requireValid(
      Number.isSafeInteger(part.created) &&
        part.created <= time &&
        part.expires === part.created + 300 &&
        time < part.expires,
    );
  requireValid(h.created >= t.created);
  return { digest: digest.toString("base64url"), until: t.expires };
}

// Operator supplies the exact public leaf used by the receipt sender and
// a separately provisioned SPKI pin. Neither comes from the challenge.
export function verifyReceiptPin({
  receiptCertificate,
  receiptPin,
  publicKey,
  rpKey,
}) {
  let leaf;
  try {
    leaf = new X509Certificate(receiptCertificate);
  } catch {
    requireValid(false);
  }
  const spki = leaf.publicKey.export({ type: "spki", format: "der" });
  requireValid(
    !leaf.ca &&
      leaf.subject === leaf.issuer &&
      leaf.verify(leaf.publicKey) &&
      leaf.validFromDate.getTime() <= Date.now() &&
      Date.now() < leaf.validToDate.getTime() &&
      sha(spki).toString("base64url") === receiptPin &&
      !leaf.publicKey.equals(publicKey) &&
      (!rpKey || !leaf.publicKey.equals(rpKey)),
  );
}

export function ownerChallenge({
  pins,
  store,
  tickets: testTickets,
  pds,
  atproto,
  connectionId,
  authority,
  spaces,
  changed,
}) {
  requireValid(
    testTickets === undefined ||
      (process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV !== "production"),
  );
  const tickets = testTickets ?? cloudStore("pending", 300000);
  verifyReceiptPin(pins);
  validateRpKey(pins);
  requireValid(
    typeof connectionId === "string" &&
      connectionId.startsWith("iris:") &&
      valid(connectionId.slice(5)) &&
      typeof atproto?.participantCommitment === "function" &&
      typeof atproto.bindParticipant === "function" &&
      typeof atproto.restoreBound === "function" &&
      typeof pds?.authorize === "function" &&
      spaces,
  );
  const config = Object.freeze({ ...pins });
  const {
    owner,
    agent,
    issuer,
    client,
    resource,
    redirect,
    publicKey,
    receiptPin,
  } = config;
  const connection = Object.freeze({ id: connectionId, agent, issuer });
  const binding = sha(
    JSON.stringify([
      connectionId,
      owner,
      agent,
      issuer,
      client,
      resource,
      redirect,
      policy,
      receiptPin,
      config.rpKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
      publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    ]),
  ).toString("base64url");
  const key = (phase, id) =>
    "owner-chat-v1:" + binding + ":" + phase + ":" + id;
  return {
    // Only the authenticated owner adapter can initiate a PDS request.
    async begin(pickup, oauth, ownerTicket) {
      verifyReceiptPin(config);
      requireValid(valid(pickup) && valid(oauth));
      requireValid((await atproto.participantCommitment(connection)) === oauth);
      const { challenge, terms } = await pds.start({
        pickup,
        oauth,
        ownerTicket,
      });
      const packet = { challenge, terms };
      const { digest, until } = checkChallenge(config, packet, pickup, oauth);
      const id = nonce();
      await tickets.set(key("proof", id), {
        challenge,
        digest,
        until,
        pickup,
        oauth,
      });
      return { id, ...packet };
    },
    async prove(id, signature) {
      requireValid(
        valid(id) &&
          typeof signature === "string" &&
          /^[\w-]{86}$/.test(signature),
      );
      const record = await tickets.take(key("proof", id));
      requireValid(record && now() < record.until);
      const { digest, until } = record;
      requireValid(
        Buffer.from(signature, "base64url").toString("base64url") ===
          signature &&
          verify(
            null,
            Buffer.from(record.challenge),
            config.publicKey,
            Buffer.from(signature, "base64url"),
          ),
      );
      requireValid(
        (await pds.verifyHost({ digest, signature })) === true && now() < until,
      );
      // The trusted Chat runtime proves possession directly to the PDS.
      // Only completion of this step permits prompting the owner.
      try {
        requireValid(
          (await atproto.bindParticipant(
            Object.freeze({ ...connection, oauth: record.oauth }),
            digest,
          )) === true && now() < until,
        );
      } catch {
        throw new Error(
          "Participant binding unavailable. Wait up to 5 minutes. Try again with a new review.",
        );
      }
      // Carry only commitments across the owner sign-in. Bind pickup to the
      // original configuration even if the Worker is restarted or reconfigured.
      await tickets.set(key("pickup", id) + ":" + record.pickup, {
        digest,
        until,
        pickup: record.pickup,
        oauth: record.oauth,
      });
    },
    async collect(id, verifier) {
      verifyReceiptPin(config);
      requireValid(valid(id) && valid(verifier));
      const pickup = sha(Buffer.from(verifier, "base64url")).toString(
        "base64url",
      );
      const record = await tickets.take(key("pickup", id) + ":" + pickup);
      requireValid(record && record.pickup === pickup && now() < record.until);
      const { digest, until } = record;
      // No retry on an ambiguous response. The authenticated adapter must
      // resolve the matching owner transaction and validate its device seal.
      let grant;
      try {
        grant = await pds.redeem({ digest, verifier, oauth: record.oauth });
      } catch {
        throw Error("Pickup unconfirmed. Start a new review.");
      }
      requireValid(
        now() < until &&
          grant?.digest === digest &&
          grant.issuer === config.issuer &&
          grant.subject === config.agent &&
          grant.client === config.client &&
          grant.resource === config.resource &&
          grant.policy === policy &&
          grant.oauth === record.oauth &&
          valid(grant.session),
      );
      const bound = Object.freeze({ ...connection, oauth: record.oauth });
      requireValid(
        (await atproto.participantCommitment(connection)) === record.oauth &&
          now() < until,
      );
      const dispatch = participantDispatch({
        pds: {
          authorize: (call) =>
            pds.authorize({ ...call, digest, family: grant.family }),
        },
        atproto,
        bound,
        agent,
        spaces,
        store,
        changed,
      });
      return participant({
        authority,
        binding,
        digest,
        session: grant.session,
        epoch: grant.epoch,
        pins: config,
        dispatch,
      });
    },
  };
}

// A legacy challenge commits to a PDS-private request ID. Only accept the
// original bytes from the independently authenticated host socket.
export function checkEnrollment(pins, challenge) {
  const { issuer, owner, agent, publicKey } = pins;
  const h = parse(
    challenge,
    "domain issuer owner agent pin purpose nonce commitment created expires",
  );
  const time = now();
  requireValid(
    typeof issuer === "string" &&
      URL.canParse(issuer) &&
      new URL(issuer).origin === issuer &&
      issuer.startsWith("https://") &&
      owner !== agent &&
      [owner, agent].every(
        (d) => typeof d === "string" && /^did:plc:[a-z2-7]{24}$/.test(d),
      ) &&
      publicKey?.type === "public" &&
      publicKey.asymmetricKeyType === "ed25519" &&
      h.domain === "agent-host-proof/v1" &&
      h.purpose === "LegacyEnrollment" &&
      h.issuer === issuer &&
      h.owner === owner &&
      h.agent === agent &&
      equal(h.pin, [
        ...sha(publicKey.export({ type: "spki", format: "der" })),
      ]) &&
      [h.nonce, h.commitment].every((x) => octets(x) && x.some(Boolean)) &&
      Number.isSafeInteger(h.created) &&
      h.created <= time &&
      h.expires === h.created + 300 &&
      time < h.expires,
  );
}
