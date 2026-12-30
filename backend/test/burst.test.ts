// AoN Sign-In 2.2.0 in SOP-Hub: a try is counted before the slow check (S-RATE-5), so requests that arrive
// together get 10 guesses, not one each. A try that says nothing about the password or code is given back.
// Every check uses its own client address, so the address cap (S-RATE-4) never decides the result.
//
// Needs TEST_DATABASE_URL (see test/helpers.ts); skipped without it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { skip, createDb, dropDb, startServer, Client, claim, type Reply } from "./helpers.js";
import { startFakeProvider } from "./oidcFake.js";
import { totpCode } from "../src/lib/aon-signin/index.js";

const random = () => randomBytes(12).toString("base64url"); // long enough for the password rule (S-PASS-4)
const mine = random();
const BURST = 30;
const burst = (send: (i: number) => Promise<Reply>) => Promise.all(Array.from({ length: BURST }, (_, i) => send(i)));

// At most `max` answers "wrong", at least one, and every other answer "too many tries" (or, for codes of one
// pending sign-in that arrive together, 409: that code is being checked).
function assertLimited(results: Reply[], { max = 10, busy = false } = {}) {
  const n = (status: number) => results.filter((r) => r.status === status).length;
  assert.ok(n(401) > 0 && n(401) <= max, `${n(401)} of ${results.length} tries were checked, at most ${max} may be`);
  assert.equal(n(429) + (busy ? n(409) : 0), results.length - n(401), results.map((r) => r.status).join(","));
}

test("tries that arrive together (S-RATE-5)", { skip }, async (t) => {
  const fake = await startFakeProvider();
  const db = await createDb();
  const server = await startServer(db, {
    TRUSTED_PROXIES: "127.0.0.1",
    OIDC_ISSUER: fake.base,
    OIDC_CLIENT_ID: "sop-hub",
    OIDC_CLIENT_SECRET: random(),
    OIDC_REDIRECT_URL: "http://sophub.test/auth/oidc/callback",
  });
  t.after(async () => {
    await server.stop();
    await dropDb(db);
    fake.close();
  });
  const at = (client: string) => ({ "x-forwarded-for": client });
  const admin = new Client(server.base);

  async function register(name: string, client: string): Promise<Client> {
    const c = new Client(server.base);
    const r = await c.req("POST", "/auth/register", { headers: at(client), body: { email: `${name}@example.com`, username: name, password: mine, name } });
    assert.equal(r.status, 201, r.text);
    return c;
  }

  await t.test("first login: at most 10 of 30 wrong codes are checked; refused new passwords are not counted", async () => {
    await server.nextCode(0);
    const c = new Client(server.base);
    assertLimited(
      await burst(() => c.req("POST", "/auth/setup", { headers: at("192.168.50.1"), body: { username: "aon0829", code: "AAAA-AAAA-AAAA-AAAA", password: "x", repeat: "x" } }))
    );
    const code = server.codes().at(-1);
    for (let i = 0; i < 12; i++) {
      const r = await c.req("POST", "/auth/setup", { headers: at("192.168.50.2"), body: { username: "aon0829", code, password: "short", repeat: "short" } });
      assert.equal(r.status, 400, `try ${i + 1}: ${r.text}`);
    }
    // A fault gives the try back: the database refuses this name (a NUL character) after the try was counted.
    for (let i = 0; i < 12; i++) {
      const r = await c.req("POST", "/auth/setup", { headers: at("192.168.50.3"), body: { username: "a\u0000", code, password: mine, repeat: mine } });
      assert.equal(r.status, 500, `try ${i + 1}: ${r.text}`);
    }
    await claim(server, admin, "aon0829", mine);
    assert.ok((await admin.req("PUT", "/auth/settings", { body: { registration_enabled: true } })).status < 300);
  });

  await t.test("sign-in and extension sign-in: at most 10 of 30 wrong passwords are checked", async () => {
    await register("burst-login", "203.0.113.1");
    const c = new Client(server.base);
    const login = (path: string, client: string, password: string) => c.req("POST", path, { headers: at(client), body: { username: "burst-login", password } });
    assertLimited(await burst(() => login("/auth/login", "203.0.113.1", random())));
    assert.equal((await login("/auth/login", "203.0.113.1", mine)).status, 429);
    assertLimited(await burst(() => login("/auth/extension-token", "203.0.113.2", random())));
  });

  await t.test("password change: 12 right ones in a row all work; at most 10 of 30 wrong ones are checked", async () => {
    const c = await register("burst-change", "203.0.113.3");
    let current = mine;
    for (let i = 0; i < 12; i++) {
      const next = random();
      const r = await c.req("POST", "/auth/change-password", { headers: at("203.0.113.3"), body: { currentPassword: current, newPassword: next } });
      assert.equal(r.status, 204, `change ${i + 1}: ${r.text}`);
      current = next;
    }
    assertLimited(
      await burst(() => c.req("POST", "/auth/change-password", { headers: at("203.0.113.4"), body: { currentPassword: random(), newPassword: random() } }))
    );
  });

  await t.test("second step: at most 10 of 30 wrong tries to turn it off, or of 30 wrong codes, are checked", async () => {
    const c = await register("burst-code", "203.0.113.5");
    const begin = await c.req("POST", "/auth/2fa/begin", { headers: at("203.0.113.5") });
    const on = await c.req("POST", "/auth/2fa/enable", { headers: at("203.0.113.5"), body: { code: totpCode(begin.json.secret, Math.floor(Date.now() / 1000)) } });
    assert.equal(on.status, 200, on.text);
    assertLimited(await burst(() => c.req("POST", "/auth/2fa/disable", { headers: at("203.0.113.5"), body: { password: random(), code: "000000" } })));

    // Four right passwords count as four tries, so six codes are left.
    const waiting: Client[] = [];
    for (let i = 0; i < 4; i++) {
      const w = new Client(server.base);
      const r = await w.req("POST", "/auth/login", { headers: at("203.0.113.6"), body: { username: "burst-code", password: mine } });
      assert.deepEqual(r.json, { second_step: true });
      waiting.push(w);
    }
    assertLimited(await burst((i) => waiting[i % 4].req("POST", "/auth/login/code", { headers: at("203.0.113.6"), body: { code: "not-a-code" } })), { max: 6, busy: true });
  });

  await t.test("single sign-on: starts that work are not counted; at most 10 of 30 refused callbacks are checked", async () => {
    const ready: { c: Client; url: string }[] = [];
    for (let i = 0; i < BURST; i++) {
      const c = new Client(server.base);
      const start = await c.req("GET", "/auth/oidc/start", { headers: at("203.0.113.7"), manual: true });
      assert.ok(start.location.startsWith(fake.base), `start ${i + 1}: ${start.location}`);
      const { code, state } = fake.issue(start.location, { sub: `nobody-${i}`, name: `nobody-${i}` });
      ready.push({ c, url: `/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}` });
    }
    const said = (await burst((i) => ready[i].c.req("GET", ready[i].url, { headers: at("203.0.113.7"), manual: true }))).map((r) => decodeURIComponent(r.location));
    const refused = said.filter((l) => l.includes("There is no SOP-Hub account")).length;
    assert.ok(refused > 0 && refused <= 10, `${refused} callbacks were checked, at most 10 may be`);
    assert.equal(said.filter((l) => l.includes("Too many failed sign-ins")).length, BURST - refused);
  });
});
