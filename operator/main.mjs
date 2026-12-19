import {
  createPublicKey,
  createPrivateKey,
  generateKeyPairSync,
} from "node:crypto";
import { userInfo } from "node:os";
import {
  readFileSync,
  writeFileSync,
  chmodSync,
  lstatSync,
  unlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { privatePath } from "./policy.mjs";
import { terminal } from "./terminal.mjs";
import { operate } from "./service.mjs";

// A provisioned release is tied to its per-agent, root-owned location.
// The original pilot keeps its original paths and confirmation gate.
const provisioned = import.meta.filename.startsWith("/Library/AgentHosts/");
const account = provisioned ? import.meta.filename.split("/")[3] : "irishost";
const owner = provisioned ? process.env.AGENT_HOST_OWNER : "brittany";
const home = "/Users/" + account,
  out = provisioned
    ? "/Library/AgentReceipts-" + account
    : "/Library/IrisChatReceipts";
const path = home + "/approval.sock";
const keyfile = home + "/host.pem";
const report = (event) => console.log(new Date().toISOString(), event);
function daemon() {
  const controller = new AbortController();
  let active;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(310000, () => socket.destroy());
    if (active || controller.signal.aborted) return socket.destroy();
    socket.once("data", (data) => {
      if (active || controller.signal.aborted || data.toString() !== "start\n")
        return socket.destroy();
      active = operate({ home, out, socket, signal: controller.signal, report })
        .catch(() => report("session-failed"))
        .finally(() => {
          active = undefined;
          socket.destroy();
        });
    });
  });
  // The LaunchDaemon is the sole supervisor. A crash can leave a socket.
  try {
    const stat = lstatSync(path);
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw Error();
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  server.on("error", () => {
    report("listener-failed");
    process.exitCode = 1;
    controller.abort();
  });
  server.listen(path, () => {
    chmodSync(path, 0o600);
    report("waiting");
  });
  const shutdown = () => {
    controller.abort();
    server.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
async function main() {
  process.umask(0o077);
  if (
    process.platform !== "darwin" ||
    userInfo().username !== account ||
    !/^[a-z][a-z0-9]{0,23}host$/.test(account) ||
    !owner ||
    !/^[a-z][a-z0-9]{0,23}$/.test(owner) ||
    userInfo().homedir !== home ||
    process.argv.length !== 3
  )
    throw Error();
  privatePath(home, true);
  // Local provisioning grants no access to the Iris-only Chat transport.
  if (provisioned && !["generate", "public"].includes(process.argv[2]))
    throw Error();
  switch (process.argv[2]) {
    case "generate": {
      const { privateKey } = generateKeyPairSync("ed25519");
      writeFileSync(
        keyfile,
        privateKey.export({ format: "pem", type: "pkcs8" }),
        { mode: 0o600, flag: "wx" },
      );
      return;
    }
    case "public": {
      const key = createPrivateKey(readFileSync(privatePath(keyfile)));
      if (key.asymmetricKeyType !== "ed25519") throw Error();
      console.log(
        createPublicKey(key)
          .export({ format: "der", type: "spki" })
          .toString("base64url"),
      );
      return;
    }
    case "daemon":
      return daemon();
    case "approve":
      if (process.env.IRIS_OPERATOR !== owner || !(await terminal(path)))
        throw Error();
      console.log("Connected. Close this Terminal window.");
      return;
    default:
      throw Error();
  }
}
main().catch(() => {
  console.error(
    "Iris host unavailable or cancelled. Check setup and Terminal size.",
  );
  process.exitCode = 1;
});
