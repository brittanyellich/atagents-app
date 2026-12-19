import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import { createConnection } from "node:net";
import QRCode from "qrcode-terminal/vendor/QRCode/index.js";
import Level from "qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js";

export function qr(link) {
  if (
    typeof link !== "string" ||
    !/^https:\/\/atagents\.chat\/oauth\/iris#[\w-]{43}$/.test(link)
  )
    throw Error("Bad request");
  const code = new QRCode(-1, Level.M);
  code.addData(link);
  code.make();
  const n = code.getModuleCount();
  const rows = [];
  for (let r = -4; r < n + 4; r++) {
    let row = "";
    for (let c = -4; c < n + 4; c++)
      row +=
        r >= 0 && c >= 0 && r < n && c < n && code.isDark(r, c) ? "1" : "0";
    rows.push(row);
  }
  return rows;
}

// Private local stream. Never send the link itself or parse a message as approval.
export function confirmInPrivatePaseo(socket, link, signal) {
  const challenge = randomUUID();
  const rows = qr(link);
  return new Promise((resolve) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
    if (timeout.aborted || socket.destroyed) return resolve(false);
    const stop = () => finish(false);
    function answer(bytes) {
      finish(bytes.toString("utf8") === challenge + "\n");
    }
    function finish(ok) {
      timeout.removeEventListener("abort", stop);
      socket.off("close", stop);
      socket.off("data", answer);
      resolve(ok && !timeout.aborted);
    }
    timeout.addEventListener("abort", stop, { once: true });
    socket.once("close", stop);
    socket.once("data", answer);
    socket.write(JSON.stringify({ challenge, rows }) + "\n");
  });
}

export function prompt(input, output, rows, signal) {
  if (
    !input.isTTY ||
    !output.isTTY ||
    !rows.length ||
    rows.length > 100 ||
    rows.some((row) => row.length !== rows.length || !/^[01]+$/.test(row)) ||
    !(output.columns > rows.length * 2 && output.rows >= rows.length + 5)
  )
    throw Error("Use a large private Terminal");
  return new Promise((resolve) => {
    let ready = false,
      done = false;
    function finish(value) {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", cancel);
      input.off("data", key);
      input.off("end", cancel);
      input.setRawMode(false);
      input.pause();
      output.write("\x1b[0m\x1b[2J\x1b[H\x1b[?1049l");
      resolve(value);
    }
    const cancel = () => finish(false);
    function key(bytes) {
      finish(ready && bytes.length === 1 && bytes[0] === 13 && !signal.aborted);
    }
    if (signal.aborted) return resolve(false);
    input.setRawMode(true);
    input.once("data", key);
    input.once("end", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    const image = rows
      .map(
        (row) =>
          [...row]
            .map((bit) => (bit === "1" ? "\x1b[40m  " : "\x1b[47m  "))
            .join("") + "\x1b[0m",
      )
      .join("\r\n");
    output.write(
      "\x1b[?1049h\x1b[2J\x1b[H" +
        image +
        "\r\nScan with your phone. Check atagents.chat and pds.crate.social.\r\nPress Enter only after you see “Iris approved”. Any other key cancels.\r\n",
      () => {
        ready = true;
      },
    );
  });
}

export async function terminal(path) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY || fstatSync(0).rdev !== fstatSync(1).rdev)
    throw Error("Local Terminal required");
  const socket = createConnection(path);
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    socket.destroy();
  };
  const timer = setTimeout(cancel, 300000);
  socket.once("close", cancel);
  socket.once("end", cancel);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(sig, cancel);
  try {
    socket.write("start\n");
    let buffer = "",
      confirmed = false;
    for await (const part of socket) {
      buffer += part.toString();
      if (buffer.length > 15000) break;
      if (!buffer.endsWith("\n")) continue;
      if (confirmed) return buffer === "connected\n";
      const { challenge, rows } = JSON.parse(buffer);
      if (
        !/^[a-f0-9-]{36}$/.test(challenge) ||
        !(await prompt(stdin, stdout, rows, controller.signal))
      )
        break;
      confirmed = true;
      buffer = "";
      socket.write(challenge + "\n");
    }
    return false;
  } finally {
    clearTimeout(timer);
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.off(sig, cancel);
    cancel();
  }
}
