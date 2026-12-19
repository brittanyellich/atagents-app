// Produce a private policy fragment only. Never apply policy from a service.
export function receiptPolicy(source, sink, management, port) {
  const tags = [source, sink, management];
  if (
    new Set(tags).size !== 3 ||
    tags.some(
      (t) => typeof t !== "string" || !/^tag:[a-z][a-z0-9-]*$/.test(t),
    ) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  )
    throw Error("Invalid policy");
  return {
    grants: [
      { src: [source], dst: [sink], ip: ["tcp:" + port] },
      { src: [management], dst: [source], ip: ["tcp:22"] },
    ],
    tests: [
      { src: sink, deny: [source + ":22", source + ":" + port] },
      { src: management, accept: [source + ":22"] },
      { src: source, accept: [sink + ":" + port], deny: [sink + ":22"] },
    ],
  };
}
