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
