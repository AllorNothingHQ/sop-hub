// The capture extension (extension/*.js) run against a stand-in for the chrome.* APIs. Chrome stops an
// idle service worker after about 30 seconds; worker() starting again with the same storage is that restart.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { backendDir } from "./helpers.js";

const extensionDir = path.join(backendDir, "..", "extension");
const source = (name: string) => fs.readFileSync(path.join(extensionDir, name), "utf8");
const copy = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const SHOT = "data:image/png;base64,c2hvdA==";

type Handler = (message: any, sender: any, sendResponse: (r: any) => void) => unknown;

/** One browser profile: its storage outlives the service worker. */
class Browser {
  local: Record<string, any> = {};
  session: Record<string, any> = {};
  setFails = false;
  badge = "";
  private handler!: Handler;

  constructor() {
    this.startWorker();
  }

  private area(data: Record<string, any>, isLocal: boolean) {
    return {
      get: async (keys: string | string[]) =>
        Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, copy(data[k])])),
      set: async (values: Record<string, any>) => {
        if (isLocal && this.setFails && "sophubSteps" in values) throw new Error("QUOTA_BYTES quota exceeded");
        Object.assign(data, copy(values));
      },
      remove: async (keys: string | string[]) => {
        for (const k of [keys].flat()) delete data[k];
      },
    };
  }

  chrome() {
    return {
      storage: { local: this.area(this.local, true), session: this.area(this.session, false) },
      runtime: {
        lastError: undefined,
        onMessage: { addListener: (h: Handler) => (this.handler = h) },
        sendMessage: (m: any) => this.send(m),
      },
      action: { setBadgeText: async ({ text }: { text: string }) => void (this.badge = text), setBadgeBackgroundColor: async () => undefined },
      tabs: {
        captureVisibleTab: (_options: unknown, cb?: (url: string) => void) => (cb ? void setTimeout(() => cb(SHOT), 1) : Promise.resolve(SHOT)),
      },
    };
  }

  /** Starts the service worker, as Chrome does for the first event after it was stopped. */
  startWorker() {
    vm.runInNewContext(source("background.js"), { chrome: this.chrome(), console, setTimeout });
  }

  send(message: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${message.type}`)), 1000);
      this.handler(copy(message), { tab: { id: 1 } }, (r) => {
        clearTimeout(timer);
        resolve(copy(r));
      });
    });
  }

  click(n = 0) {
    return this.send({ type: "SOPHUB_CAPTURE_CLICK", pageTitle: `Page ${n}`, url: "http://app.test/", clickXPct: 10, clickYPct: 20 });
  }
}

test("extension: recording goes on after Chrome stops the idle service worker", async () => {
  const b = new Browser();
  assert.equal((await b.click()).ok, false, "not recording yet");
  await b.send({ type: "SOPHUB_SET_RECORDING", recording: true });
  assert.equal((await b.click()).ok, true);

  b.startWorker();
  assert.deepEqual(await b.send({ type: "SOPHUB_GET_STATE" }), { recording: true });
  assert.equal((await b.click()).ok, true, "the click after the pause is captured");
  assert.equal(b.local.sophubSteps.length, 2);

  await b.send({ type: "SOPHUB_SET_RECORDING", recording: false });
  b.startWorker();
  assert.equal((await b.click()).ok, false, "stopped stays stopped");
});

test("extension: storage is not capped at 10 MB, and a step that cannot be saved is reported", async () => {
  assert.ok(JSON.parse(source("manifest.json")).permissions.includes("unlimitedStorage"));

  const b = new Browser();
  await b.send({ type: "SOPHUB_SET_RECORDING", recording: true });
  await b.click();
  b.setFails = true;
  const r = await b.click();
  assert.equal(r.ok, false);
  assert.match(r.reason, /quota/i);
  assert.equal(b.badge, "!", "visible without opening the popup");
  b.setFails = false;
  const popup = await openPopup(b, async () => reply(500, {}));
  assert.match(popup.status(), /1 step\(s\) captured.*quota/i);
  assert.equal((await b.click()).ok, true, "later clicks are captured again");
});

test("extension: clicks close together are all kept", async () => {
  const b = new Browser();
  await b.send({ type: "SOPHUB_SET_RECORDING", recording: true });
  await Promise.all([1, 2, 3, 4].map((n) => b.click(n)));
  assert.deepEqual(b.local.sophubSteps.map((s: any) => s.instruction), [1, 2, 3, 4].map((n) => `On "Page ${n}"`));
});

const reply = (status: number, json: any) => ({ status, ok: status < 400, json: async () => json });

/** Runs popup.js with stand-ins for its page elements and for fetch. */
async function openPopup(b: Browser, fetch: (url: string, init: any) => Promise<any>) {
  const elements: Record<string, any> = {};
  const element = (id: string) =>
    (elements[id] ??= { value: "", textContent: "", disabled: false, style: {}, addEventListener(_: string, h: () => Promise<void>) { this.click = h; } });
  b.local.sophubServerUrl ??= "http://sophub.test";
  b.local.sophubToken ??= "sh_test";
  b.local.sophubWorkspaceId ??= "workspace-1";
  vm.runInNewContext(source("popup.js"), { chrome: b.chrome(), document: { getElementById: element }, fetch, console, Blob, setTimeout });
  await new Promise((r) => setTimeout(r, 20));
  return { status: () => elements.status.textContent as string, press: (id: string) => elements[id].click() as Promise<void> };
}

const MB = 1024 * 1024;
const bigStep = (title: string, size = 6 * MB) => ({ title, instruction: "", screenshotBase64: "A".repeat(size) });

/** A stand-in SOP-Hub that keeps guides and refuses bodies over 20 MB, as express.json does. */
function fakeServer(onBatch: (n: number) => void | Promise<void> = () => undefined) {
  const guides: Record<string, string[]> = {};
  let calls = 0;
  let made = 0;
  const fetch = async (_url: string, init: any) => {
    await onBatch(++calls);
    if (init.body.length > 20 * MB) return reply(413, { error: "request entity too large" });
    const body = JSON.parse(init.body);
    if (body.guideId && !guides[body.guideId]) return reply(404, { error: "Guide not found" });
    const guideId = body.guideId ?? `guide-${++made}`;
    (guides[guideId] ??= []).push(...body.steps.map((s: any) => s.title));
    return reply(201, { guideId });
  };
  return { guides, fetch };
}

test("extension: a recording over the server's 20 MB limit is uploaded in parts into one guide", async () => {
  const b = new Browser();
  b.local.sophubSteps = ["a", "b", "c", "d", "e"].map((t) => bigStep(t));
  await b.send({ type: "SOPHUB_SET_RECORDING", recording: true });
  // A click made while the upload runs must survive it.
  const server = fakeServer(async (n) => void (n === 1 && (await b.click(9))));
  const popup = await openPopup(b, server.fetch);
  await popup.press("uploadBtn");
  assert.deepEqual(server.guides, { "guide-1": ["a", "b", "c", "d", "e"] }, popup.status());
  assert.match(popup.status(), /guide-1/);
  assert.deepEqual(b.local.sophubSteps.map((s: any) => s.instruction), ['On "Page 9"']);

  await popup.press("uploadBtn");
  assert.equal(Object.keys(server.guides).length, 2, "the next upload is a new guide");
});

test("extension: an upload that stops halfway goes on in the same guide, without doubles", async () => {
  const b = new Browser();
  b.local.sophubSteps = ["a", "b", "c", "d"].map((t) => bigStep(t));
  const server = fakeServer((n) => {
    if (n === 2) throw new Error("network down");
  });
  const popup = await openPopup(b, server.fetch);
  await popup.press("uploadBtn");
  assert.match(popup.status(), /network down/);
  assert.deepEqual(b.local.sophubSteps.map((s: any) => s.title), ["c", "d"], "steps not uploaded are kept");
  await popup.press("uploadBtn");
  assert.deepEqual(server.guides, { "guide-1": ["a", "b", "c", "d"] });
});

test("extension: when the half-uploaded guide was deleted, the rest goes into a new guide", async () => {
  const b = new Browser();
  b.local.sophubSteps = [bigStep("c", 10)];
  b.local.sophubUploadGuideId = "deleted-guide";
  const server = fakeServer();
  const popup = await openPopup(b, server.fetch);
  await popup.press("uploadBtn");
  assert.deepEqual(server.guides, { "guide-1": ["c"] }, popup.status());
  assert.equal(b.local.sophubSteps.length, 0);
});
