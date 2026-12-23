// Deploying doesn't prove the new container is the one answering. Asks /health
// which version it runs until that is the version Wrangler just deployed. The
// request is also what makes the Worker replace an old container.
//   node scripts/confirm-version.mjs <origin> <wrangler output file>
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function deployedVersion(output) {
  const versions = output
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "deploy" && entry.version_id);
  if (versions.length !== 1)
    throw new Error("Wrangler didn't report exactly one deployed version.");
  return versions[0].version_id;
}

export async function confirmVersion(
  origin,
  expected,
  {
    fetch = globalThis.fetch,
    limitMs = 5 * 60_000,
    now = Date.now,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const end = now() + limitMs;
  let last;
  do {
    try {
      const response = await fetch(origin + "/health", {
        redirect: "error",
        signal: AbortSignal.timeout(40_000),
      });
      await response.body?.cancel();
      const version = response.headers.get("x-atagents-version");
      if (response.ok && version === expected) return;
      last = `HTTP ${response.status}, version ${version ?? "not given"}`;
    } catch (error) {
      last = error.message;
    }
    await wait(5000);
  } while (now() < end);
  throw new Error(
    `The new Worker (${expected}) is live, but its container isn't confirmed. ` +
      `People may still be on the old code or see errors. Last answer: ${last}.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [origin, file] = process.argv.slice(2);
    const version = deployedVersion(await readFile(file, "utf8"));
    await confirmVersion(origin, version);
    console.log("The running container is version " + version);
  } catch (error) {
    console.log("::error::" + error.message);
    process.exitCode = 1;
  }
}
