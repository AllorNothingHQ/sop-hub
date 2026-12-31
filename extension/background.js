// Owns capture state and does the things content scripts can't:
// screenshotting the tab and persisting captured steps between page loads.

// Chrome stops this worker after about 30 seconds without events, and variables are lost with it. The flag
// lives in storage.session: it survives that, and is cleared when the browser closes.
async function isRecording() {
  const { sophubRecording = false } = await chrome.storage.session.get("sophubRecording");
  return sophubRecording;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "SOPHUB_GET_STATE") {
    isRecording().then((recording) => sendResponse({ recording }));
    return true;
  }

  if (message.type === "SOPHUB_SET_RECORDING") {
    const recording = message.recording;
    chrome.storage.session.set({ sophubRecording: recording }).then(() => sendResponse({ recording }));
    return true;
  }

  if (message.type === "SOPHUB_CAPTURE_CLICK") {
    captureClick(message).then(sendResponse);
    return true; // async response
  }
});

async function captureClick(message) {
  if (!(await isRecording())) return { ok: false, reason: "not-recording" };
  const dataUrl = await chrome.tabs.captureVisibleTab({ format: "png" }).catch(() => undefined);
  if (!dataUrl) return { ok: false, reason: "no-screenshot" };
  const step = {
    title: "",
    instruction: message.pageTitle ? `On "${message.pageTitle}"` : "",
    screenshotBase64: dataUrl.split(",")[1],
    clickXPct: message.clickXPct,
    clickYPct: message.clickYPct,
    capturedAt: Date.now(),
    url: message.url,
  };
  const { sophubSteps = [] } = await chrome.storage.local.get("sophubSteps");
  sophubSteps.push(step);
  await chrome.storage.local.set({ sophubSteps });
  return { ok: true, count: sophubSteps.length };
}
