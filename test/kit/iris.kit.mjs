import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { createApp } from "../../src/app.js";
import { irisPhone } from "../../scripts/iris-phone.mjs";
import { approve } from "./consent.mjs";
import { account, world, PDS } from "./pds.mjs";

for (const first of ["access", "refresh"])
  test(
    "Iris revocation from PDS account page before " + first,
    { skip: !PDS },
    async (t) => {
      const who = await account("iris");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const origin = "https://atagents.chat";
      const server = createServer();
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      t.after(() => server.close());
      const local = "http://127.0.0.1:" + server.address().port;
      const w = world(local);
      server.on(
        "request",
        createApp({
          ...w,
          origin,
          iris: { did: who.did, publicKey, pds: PDS },
        }),
      );
      let ended = 0,
        collectBody,
        refresh,
        rotations = 0;
      const send = async (url, init) => {
        assert.equal(new URL(url).origin, origin);
        const path = new URL(url).pathname;
        const response = await fetch(local + path, init);
        if (path.endsWith("collect")) {
          collectBody = init.body;
          if (response.ok) {
            const result = await response.json();
            // Make the host renew before first use, without modifying server clocks.
            return Response.json({ ...result, expires_in: 20 });
          }
        }
        if (path === "/token" && response.ok) {
          rotations++;
          refresh = (await response.clone().json()).refresh_token;
        }
        return response;
      };
      const host = await irisPhone({
        did: who.did,
        privateKey,
        send,
        onEnded: () => ended++,
      });
      const id = new URL(host.link).hash.slice(1);
      const open = () =>
        fetch(local + "/oauth/iris/open", {
          method: "POST",
          headers: { Origin: origin },
          body: new URLSearchParams({ id }),
          redirect: "manual",
        });
      const start = await open();
      assert.equal(start.status, 303);
      assert.equal((await open()).status, 403);
      const jar = new Map();
      const back = await approve(
        start.headers.get("location"),
        { identifier: who.handle, password: who.password },
        local,
        jar,
      );
      const finish = await fetch(back, {
        headers: { Cookie: start.headers.get("set-cookie").split(";")[0] },
        redirect: "manual",
      });
      assert.equal(finish.status, 200);
      assert.equal(finish.headers.get("location"), null);
      await host.collect();
      assert.equal(
        (
          await send(origin + "/oauth/iris/collect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: collectBody,
          })
        ).status,
        404,
      );
      const list = () =>
        host.fetch(origin + "/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        });
      const tools = await list();
      assert.equal(tools.status, 200);
      assert.deepEqual(
        (await tools.json()).result.tools.map((x) => x.name).sort(),
        ["history", "list_rooms", "send", "start"],
      );
      assert.equal(rotations, 1);
      const headers = {
        Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; "),
        Origin: PDS,
      };
      const accountPage = await fetch(new URL("/oauth/account", PDS), {
        headers,
      });
      const form = (await accountPage.text()).match(
        /<form method="post" action="\/oauth\/account\/revoke">[\s\S]*?<\/form>/,
      )?.[0];
      assert.ok(form);
      const body = new URLSearchParams(
        [...form.matchAll(/name="([^"]+)" value="([^"]+)"/g)].map((m) => [
          m[1],
          m[2],
        ]),
      );
      assert.equal(body.get("did"), who.did);
      const revoked = await fetch(new URL("/oauth/account/revoke", PDS), {
        method: "POST",
        headers,
        body,
        redirect: "manual",
      });
      assert.ok([302, 303].includes(revoked.status));
      const retry = () =>
        send(origin + "/token", {
          method: "POST",
          body: new URLSearchParams({
            client_id: "iris:" + id,
            grant_type: "refresh_token",
            refresh_token: refresh,
          }),
        });
      if (first === "refresh") assert.equal((await retry()).status, 400);
      assert.equal((await list()).status, 401);
      assert.equal((await retry()).status, 400);
      assert.equal(ended, 1);
      await assert.rejects(list());
    },
  );
