// Screenshots through their whole life: deleting, exporting and redacting them. Also what the guide chat
// sends to the AI provider (a stand-in server here, never a real one).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { Client, claim, createDb, dropDb, query, skip, startServer, type Server } from "./helpers.js";

const PASSWORD = "pw-" + crypto.randomBytes(12).toString("base64url");
const canvas = (background: string, width = 60, height = 40) => sharp({ create: { width, height, channels: 3, background } });

let db: string;
let server: Server;
let uploads: string;
let me: Client;
let workspaceId: string;
let ai: http.Server;
let aiMessages: { role: string; content: string }[] = [];

test.before(async () => {
  if (skip) return;
  ai = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      aiMessages = JSON.parse(body).messages;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "test answer" } }] }));
    });
  });
  await new Promise<void>((r) => ai.listen(0, "127.0.0.1", r));
  uploads = fs.mkdtempSync(path.join(os.tmpdir(), "sophub-uploads-"));
  db = await createDb();
  server = await startServer(db, {
    UPLOAD_DIR: uploads,
    CUSTOM_OPENAI_BASE_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`,
    CUSTOM_OPENAI_API_KEY: "",
    CUSTOM_OPENAI_MODEL: "test-model",
  });
  me = new Client(server.base);
  await claim(server, me, "aon0829", PASSWORD);
  workspaceId = (await me.req("GET", "/workspaces")).json.workspaces[0].id;
});

test.after(async () => {
  if (skip) return;
  await server?.stop();
  ai?.close();
  await dropDb(db);
  fs.rmSync(uploads, { recursive: true, force: true });
});

async function newGuide(title = "Test guide"): Promise<string> {
  const r = await me.req("POST", "/guides", { body: { workspaceId, title } });
  assert.equal(r.status, 201, r.text);
  return r.json.guide.id;
}

async function addStep(guideId: string, image: Buffer, type: string): Promise<{ id: string; image_path: string }> {
  const form = new FormData();
  form.set("guideId", guideId);
  form.set("title", "Test step");
  form.set("image", new Blob([new Uint8Array(image)], { type }), "shot");
  const r = await fetch(server.base + "/steps", { method: "POST", headers: { cookie: me.cookie, "x-aon-request": "1" }, body: form });
  const text = await r.text();
  assert.equal(r.status, 201, text);
  return JSON.parse(text).step;
}

const uploadStatus = async (name: string) => (await fetch(`${server.base}/uploads/${name}`)).status;

test("deleting a step or a guide deletes its screenshots, and only those", { skip }, async () => {
  const png = await canvas("red").png().toBuffer();
  const [guideId, otherId] = [await newGuide(), await newGuide()];
  const [a, b, c] = [await addStep(guideId, png, "image/png"), await addStep(guideId, png, "image/png"), await addStep(guideId, png, "image/png")];
  const other = await addStep(otherId, png, "image/png");
  assert.equal(await uploadStatus(a.image_path), 200);

  assert.equal((await me.req("DELETE", `/steps/${a.id}`)).status, 204);
  assert.equal(await uploadStatus(a.image_path), 404, "the deleted step's screenshot");
  assert.equal(await uploadStatus(b.image_path), 200, "another step of the guide");

  fs.rmSync(path.join(uploads, c.image_path)); // a file that is already gone does not stop the delete
  assert.equal((await me.req("DELETE", `/guides/${guideId}`)).status, 204);
  assert.equal(await uploadStatus(b.image_path), 404, "the deleted guide's screenshot");
  assert.equal(await uploadStatus(other.image_path), 200, "another guide");
});

test("HTML and Markdown exports carry their screenshots inside the file", { skip }, async () => {
  const guideId = await newGuide();
  const images = [
    { type: "image/png", data: await canvas("red").png().toBuffer() },
    { type: "image/jpeg", data: await canvas("red").jpeg().toBuffer() },
    { type: "image/webp", data: await canvas("red").webp().toBuffer() },
    { type: "image/gif", data: await canvas("red").gif().toBuffer() },
  ];
  for (const { type, data } of images) await addStep(guideId, data, type);
  const lost = await addStep(guideId, images[0].data, "image/png");
  fs.rmSync(path.join(uploads, lost.image_path));

  for (const format of ["html", "markdown"]) {
    const r = await me.req("GET", `/export/guides/${guideId}/${format}`);
    assert.equal(r.status, 200, r.text);
    for (const { type, data } of images) {
      assert.ok(r.text.includes(`data:${type};base64,${data.toString("base64")}`), `${format}: ${type}`);
    }
    assert.equal(r.text.includes("/uploads/"), false, `${format}: no link back to the server`);
    assert.equal(r.text.includes(lost.image_path), false, `${format}: no broken link for a lost file`);
    assert.match(r.text, /Step 5: Test step/);
  }
});

test("the guide chat sends the newest 20 messages, oldest first", { skip }, async () => {
  const guideId = await newGuide();
  await query(
    db,
    `INSERT INTO guide_chat_messages (guide_id, role, content, created_at)
     SELECT $1, CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END, 'message ' || n, now() - interval '1 hour' + n * interval '1 minute'
     FROM generate_series(1, 30) n`,
    [guideId]
  );
  const ask = async (message: string) => {
    const r = await me.req("POST", "/ai/chat", { body: { guideId, message, provider: "custom" } });
    assert.equal(r.status, 200, r.text);
    return aiMessages.slice(1); // without the system message
  };
  const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `message ${from + i}`);
  assert.deepEqual((await ask("question")).map((m) => m.content), [...numbers(11, 30), "question"]);

  // A failed AI call leaves a question without an answer, so 20 messages can start with an answer. Anthropic
  // refuses a conversation that does not start with the user.
  await query(db, "DELETE FROM guide_chat_messages WHERE guide_id = $1 AND content = 'test answer'", [guideId]);
  const next = await ask("again");
  assert.equal(next[0].role, "user");
  assert.deepEqual(next.map((m) => m.content), [...numbers(13, 30), "question", "again"]);
});

test("the plain PDF contains WebP and GIF screenshots", { skip }, async () => {
  const hasImage = async (type: string, data: Buffer) => {
    const guideId = await newGuide();
    await addStep(guideId, data, type);
    const r = await fetch(`${server.base}/export/guides/${guideId}/pdf`, { headers: { cookie: me.cookie } });
    assert.equal(r.status, 200);
    const pdf = Buffer.from(await r.arrayBuffer()).toString("latin1");
    assert.match(pdf, /%%EOF\s*$/);
    return pdf.includes("/Subtype /Image");
  };
  assert.equal(await hasImage("image/png", await canvas("red").png().toBuffer()), true);
  assert.equal(await hasImage("image/jpeg", await canvas("red").jpeg().toBuffer()), true);
  assert.equal(await hasImage("image/webp", await canvas("red").webp().toBuffer()), true, "WebP");
  assert.equal(await hasImage("image/gif", await canvas("red").gif().toBuffer()), true, "GIF");
  assert.equal(await hasImage("image/png", Buffer.from("not an image")), false, "a broken file is left out");
});

test("redaction covers the place the user marked, also on a photo with EXIF rotation", { skip }, async () => {
  for (const orientation of [1, 3, 6, 8]) {
    const photo = await canvas("white", 200, 100).jpeg().withMetadata({ orientation }).toBuffer();
    const step = await addStep(await newGuide(), photo, "image/jpeg");
    const turned = orientation >= 5; // the browser shows it upright: 100 wide, 200 high
    const [width, height] = turned ? [100, 200] : [200, 100];

    // The top left corner as shown in the browser.
    const r = await me.req("POST", `/steps/${step.id}/redact`, { body: { rects: [{ xPct: 0, yPct: 0, wPct: 40, hPct: 20 }] } });
    assert.equal(r.status, 200, r.text);

    const shown = await sharp(fs.readFileSync(path.join(uploads, step.image_path))).rotate().raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([shown.info.width, shown.info.height], [width, height], `orientation ${orientation}: still upright`);
    const at = (xPct: number, yPct: number) =>
      shown.data[(Math.floor((yPct / 100) * height) * width + Math.floor((xPct / 100) * width)) * shown.info.channels];
    assert.ok(at(5, 5) < 30 && at(35, 15) < 30, `orientation ${orientation}: marked place is black`);
    for (const [x, y] of [[60, 5], [5, 40], [95, 5], [5, 95], [95, 95]]) assert.ok(at(x, y) > 225, `orientation ${orientation}: ${x},${y} stays visible`);
  }
});
