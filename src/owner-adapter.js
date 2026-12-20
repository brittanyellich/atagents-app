// Private, server-to-server only. No raw owner bearer, browser device or
// upstream OAuth tokens cross this boundary. No redirects, pooling or retry.
import { request } from "node:https";
import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity, createSecureContext } from "node:tls";
import { ownerChallenge } from "./owner-challenge.js";

const unavailable = () => Error("Approval adapter unavailable");
function requireAdapter(value) {
  if (!value) throw unavailable();
}
const opaque = (x) =>
  typeof x === "string" &&
  /^[\w-]{43}$/.test(x) &&
  Buffer.from(x, "base64url").toString("base64url") === x;
const family = (x) => typeof x === "string" && /^[a-f0-9]{32}$/.test(x);

function channel(settings) {
  try {
    const { origin, cert, key, ca, pin } = settings;
    const target = new URL(origin);
    requireAdapter(
      target.protocol === "https:" &&
        target.origin === origin &&
        opaque(pin) &&
        cert &&
        key &&
        ca,
    );
    const secureContext = createSecureContext({
      cert,
      key,
      ca,
      minVersion: "TLSv1.3",
    });
    const client = new X509Certificate(cert);
    const post = async (path, data, signal) => {
      try {
        const body = JSON.stringify(data);
        requireAdapter(Buffer.byteLength(body) <= 8192);
        const timeout = AbortSignal.timeout(5000);
        const response = await new Promise((resolve, reject) => {
          const req = request(
            new URL(path, origin),
            {
              method: "POST",
              agent: false,
              secureContext,
              rejectUnauthorized: true,
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
              checkServerIdentity(host, peer) {
                const err = checkServerIdentity(host, peer);
                if (err) return err;
                try {
                  const spki = new X509Certificate(peer.raw).publicKey.export({
                    format: "der",
                    type: "spki",
                  });
                  if (
                    createHash("sha256").update(spki).digest("base64url") !==
                    pin
                  )
                    return unavailable();
                } catch {
                  return unavailable();
                }
              },
              headers: {
                "content-type": "application/json",
                "cache-control": "no-store",
              },
            },
            resolve,
          );
          req.on("error", reject);
          req.on("upgrade", (_, socket) => {
            socket.destroy();
            reject(unavailable());
          });
          req.end(body);
        });
        try {
          requireAdapter(
            response.statusCode === 200 &&
              response.headers["content-type"]?.split(";")[0] ===
                "application/json" &&
              !response.headers["content-encoding"],
          );
          let length = 0;
          const chunks = [];
          for await (const chunk of response) {
            length += chunk.length;
            requireAdapter(length <= 24576);
            chunks.push(chunk);
          }
          const value = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(chunks),
            ),
          );
          requireAdapter(
            value && typeof value === "object" && !Array.isArray(value),
          );
          return value;
        } finally {
          response.destroy();
        }
      } catch {
        throw unavailable();
      }
    };
    return { post, client: client.publicKey };
  } catch {
    throw unavailable();
  }
}

// The PDS alone holds the owner session and device seal. Proof goes to
// the dedicated host adapter, never to the reservation bridge.
export function approvalPeers(bridge, rp, host) {
  const peers = [bridge, rp, host];
  const channels = peers.map(channel);
  const [a, b, proof] = channels;
  requireAdapter(
    new Set(peers.map((p) => p.origin)).size === 3 &&
      new Set(peers.map((p) => p.pin)).size === 3 &&
      channels.every((ch, i) =>
        channels.slice(0, i).every((other) => !other.client.equals(ch.client)),
      ),
  );
  return {
    pds: {
      async start({ pickup, oauth, ownerTicket }) {
        requireAdapter(opaque(ownerTicket) && opaque(pickup) && opaque(oauth));
        const { challenge, terms } = await a.post("/v1/chat/start", {
          ownerTicket,
          pickup,
          oauth,
        });
        return { challenge, terms };
      },
      async verifyHost({ digest, signature }) {
        requireAdapter(
          opaque(digest) &&
            typeof signature === "string" &&
            /^[\w-]{86}$/.test(signature),
        );
        const result = await proof.post("/v1/chat/prove", {
          digest,
          signature,
        });
        return result.verified === true && result.digest === digest;
      },
      async redeem({ digest, verifier, oauth }) {
        requireAdapter([digest, verifier, oauth].every(opaque));
        const result = await a.post("/v1/chat/redeem", {
          digest,
          verifier,
          oauth,
        });
        requireAdapter(
          family(result.family) &&
            opaque(result.session) &&
            opaque(result.epoch) &&
            result.digest === digest &&
            result.oauth === oauth,
        );
        const {
          family: id,
          session,
          epoch,
          issuer,
          subject,
          client,
          resource,
          policy,
        } = result;
        return {
          family: id,
          session,
          epoch,
          issuer,
          subject,
          client,
          resource,
          policy,
          digest,
          oauth,
        };
      },
      async authorize({
        session,
        action,
        agent,
        signal,
        oauth,
        digest,
        family: id,
      }) {
        requireAdapter(
          family(id) &&
            opaque(session) &&
            opaque(oauth) &&
            opaque(digest) &&
            ["list_rooms", "start", "history", "send"].includes(action),
        );
        // Never send the expected family or commitment to be echoed back.
        const result = await a.post(
          "/v1/chat/authorize",
          { session, action },
          signal,
        );
        requireAdapter(
          result.did === agent &&
            result.digest === digest &&
            result.family === id &&
            result.oauth === oauth &&
            Number.isSafeInteger(result.expiresAt) &&
            result.expiresAt > Date.now(),
        );
        return {
          did: result.did,
          oauth: result.oauth,
          expiresAt: result.expiresAt,
        };
      },
    },
    authority: {
      async attest(challenge, signal) {
        const result = await b.post("/v1/chat/attest", { challenge }, signal);
        return result.signature;
      },
    },
  };
}

export function chatApproval({
  bridge,
  rp,
  host,
  pins,
  store,
  atproto,
  connectionId,
  spaces,
  changed,
}) {
  const { pds, authority } = approvalPeers(bridge, rp, host);
  return ownerChallenge({
    pins,
    store,
    pds,
    atproto,
    connectionId,
    authority,
    spaces,
    changed,
  });
}

// Host process only. Do not expose arbitrary POST or caller-selected URLs.
export function enrollmentPeer(settings) {
  const peer = channel(settings);
  return Object.freeze({
    async challenge() {
      const { challenge } = await peer.post(
        "/v1/chat/enrollment/challenge",
        {},
      );
      requireAdapter(typeof challenge === "string");
      return challenge;
    },
    async prove(signature) {
      const result = await peer.post("/v1/chat/enrollment/prove", {
        signature,
      });
      requireAdapter(result.verified === true);
    },
  });
}
