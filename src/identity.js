import { getHandle, getPdsEndpoint } from "@atproto/common-web";
import { isValidDid, isValidHandle } from "@atproto/syntax";

// Resolve a handle or DID to a verified DID, handle, and PDS. A handle only
// counts when the DID document claims it back (bidirectional check).
export function createIdentity(resolver) {
  return async function resolve(actor) {
    const input = String(actor ?? "")
      .trim()
      .replace(/^@/, "");
    const byDid = isValidDid(input);
    const handle = input.toLowerCase();
    if (!byDid && !isValidHandle(handle)) return;
    const did = byDid ? input : await resolver.handle.resolve(handle);
    if (!did) return;
    const doc = await resolver.did.resolve(did);
    if (!doc || doc.id !== did) return;
    const pds = getPdsEndpoint(doc);
    if (!pds) return;
    const claimed = getHandle(doc);
    if (!byDid && claimed !== handle) return;
    const verified =
      claimed &&
      (!byDid ||
        (await resolver.handle.resolve(claimed).catch(() => null)) === did);
    return { did, handle: verified ? claimed : undefined, pds, didDoc: doc };
  };
}
