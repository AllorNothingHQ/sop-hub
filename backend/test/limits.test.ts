// Limits on open sign-up (5 new accounts per address per hour) and on AI calls (AI_CALLS_PER_HOUR per account).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client, claim, createDb, dropDb, skip, startServer } from "./helpers.js";

const PASSWORD = "pw-" + crypto.randomBytes(12).toString("base64url");

test("sign-up and AI calls are limited", { skip }, async (t) => {
  const db = await createDb();
  const server = await startServer(db, { AI_CALLS_PER_HOUR: "3" });
  t.after(async () => {
    await server.stop();
    await dropDb(db);
  });
  const admin = new Client(server.base);
  await claim(server, admin, "aon0829", PASSWORD);
  assert.equal((await admin.req("PUT", "/auth/settings", { body: { registration_enabled: true } })).status, 200);
  const signUp = (c: Client, name: string, password = PASSWORD) =>
    c.req("POST", "/auth/register", { body: { email: `${name}@example.com`, username: name, password, name } });
  const members: Client[] = [];

  await t.test("5 new accounts per address per hour; a refused form does not count", async () => {
    for (let i = 0; i < 5; i++) {
      const c = new Client(server.base);
      assert.equal((await signUp(c, `user${i}`)).status, 201);
      members.push(c);
      assert.equal((await signUp(new Client(server.base), `user${i}`)).status, 409, "a taken name");
      assert.equal((await signUp(new Client(server.base), `short${i}`, "short")).status, 400, "a short password");
    }
    const r = await signUp(new Client(server.base), "user5");
    assert.equal(r.status, 429);
    assert.match(r.json.error, /Too many new accounts/);
    assert.equal((await new Client(server.base).req("POST", "/auth/login", { body: { username: "user0", password: PASSWORD } })).status, 200, "sign-in still works");
  });

  await t.test("AI calls are counted per account over all AI routes", async () => {
    const [a, b] = members;
    for (const route of ["/ai/step-caption", "/ai/guide-summary", "/ai/chat"]) assert.equal((await a.req("POST", route, { body: {} })).status, 400, route);
    for (const route of ["/ai/step-caption", "/ai/guide-summary", "/ai/chat", "/ai/rewrite"]) {
      const r = await a.req("POST", route, { body: {} });
      assert.equal(r.status, 429, route);
      assert.match(r.json.error, /AI limit/);
    }
    assert.equal((await b.req("POST", "/ai/chat", { body: {} })).status, 400, "another account is not affected");
  });
});
