// Owns capture state and does the things content scripts can't:
// screenshotting the tab and persisting captured steps between page loads.

// Chrome stops this worker after about 30 seconds without events, and variables are lost with it. The flag
// lives in storage.session: it survives that, and is cleared when the browser closes.
async function isRecording() {
  const { sophubRecording = false } = await chrome.storage.session.get("sophubRecording");
  return sophubRecording;
}

// Every change to the step list waits for the one before it, so two quick clicks cannot overwrite each other.
let lastEdit = Promise.resolve();
function editSteps(change) {
  const edit = lastEdit.then(async () => {
    const { sophubSteps = [] } = await chrome.storage.local.get("sophubSteps");
    const steps = change(sophubSteps);
    await chrome.storage.local.set({ sophubSteps: steps });
    return steps;
  });
  lastEdit = edit.catch(() => undefined);
  return edit;
}

// The last click that could not be saved: a "!" on the toolbar button, and the reason in the popup.
async function setCaptureError(reason) {
  await chrome.storage.session.set({ sophubCaptureError: reason });
  await chrome.action.setBadgeText({ text: reason ? "!" : "" });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "SOPHUB_GET_STATE") {
    isRecording().then((recording) => sendResponse({ recording }));
    return true;
  }

  if (message.type === "SOPHUB_SET_RECORDING") {
    const recording = message.recording;
    Promise.all([chrome.storage.session.set({ sophubRecording: recording }), recording && setCaptureError("")]).then(() =>
      sendResponse({ recording })
    );
    return true;
  }

  if (message.type === "SOPHUB_CAPTURE_CLICK") {
    captureClick(message)
      .catch(async (err) => {
        await setCaptureError(err.message);
        return { ok: false, reason: err.message };
      })
      .then(sendResponse);
    return true; // async response
  }

  // The popup uploaded the first `count` steps. New steps are only ever added at the end.
  if (message.type === "SOPHUB_DROP_STEPS") {
    editSteps((steps) => steps.slice(message.count)).then(
      (steps) => sendResponse({ ok: true, count: steps.length }),
      (err) => sendResponse({ ok: false, reason: err.message })
    );
    return true;
  }
});

async function captureClick(message) {
  if (!(await isRecording())) return { ok: false, reason: "not-recording" };
  const dataUrl = await chrome.tabs.captureVisibleTab({ format: "png" });
  if (!dataUrl) throw new Error("no screenshot");
  const step = {
    title: "",
    instruction: message.pageTitle ? `On "${message.pageTitle}"` : "",
    screenshotBase64: dataUrl.split(",")[1],
    clickXPct: message.clickXPct,
    clickYPct: message.clickYPct,
    capturedAt: Date.now(),
    url: message.url,
  };
  const steps = await editSteps((saved) => [...saved, step]);
  return { ok: true, count: steps.length };
}
