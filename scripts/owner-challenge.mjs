// Private host only. Pass pins and the OAuth commitment from local intent,
// never from a callback. Do not put the verifier in a browser or chat link.
import { createHash, createPublicKey, randomBytes, sign } from "node:crypto";
import { checkChallenge, verifyReceiptPin } from "../src/owner-challenge.js";

export function hostApproval(pins, privateKey, oauth) {
  const config = Object.freeze({
    ...pins,
    publicKey: createPublicKey(privateKey),
  });
  verifyReceiptPin(config);
  const secret = randomBytes(32);
  const pickup = createHash("sha256").update(secret).digest("base64url");
  let id;
  return {
    pickup,
    prove({ id: ticket, challenge, terms }) {
      if (id || typeof ticket !== "string" || !/^[\w-]{43}$/.test(ticket))
        throw Error("Chat approval unavailable");
      verifyReceiptPin(config);
      checkChallenge(config, { challenge, terms }, pickup, oauth);
      id = ticket;
      return sign(null, Buffer.from(challenge), privateKey).toString(
        "base64url",
      );
    },
    async collect(redeem) {
      if (!id || !secret.some(Boolean))
        throw Error("Chat approval unavailable");
      const verifier = secret.toString("base64url");
      secret.fill(0);
      return redeem(id, verifier);
    },
  };
}
