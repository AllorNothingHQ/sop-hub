const loginView = document.getElementById("loginView");
const recordView = document.getElementById("recordView");
const serverUrlInput = document.getElementById("serverUrl");
const emailInput = document.getElementById("email");
const passwordInput = document.getElementById("password");
const codeInput = document.getElementById("code");
const loginStatus = document.getElementById("loginStatus");
const guideTitleInput = document.getElementById("guideTitle");
const toggleBtn = document.getElementById("toggleBtn");
const statusEl = document.getElementById("status");

async function getConfig() {
  return chrome.storage.local.get(["sophubServerUrl", "sophubToken", "sophubWorkspaceId"]);
}

async function refreshUI() {
  const { sophubServerUrl, sophubToken } = await getConfig();
  serverUrlInput.value = sophubServerUrl || "http://localhost:4000";

  if (sophubToken) {
    loginView.style.display = "none";
    recordView.style.display = "block";
    const { recording } = await chrome.runtime.sendMessage({ type: "SOPHUB_GET_STATE" });
    toggleBtn.textContent = recording ? "Stop recording" : "Start recording";
    const { sophubSteps = [] } = await chrome.storage.local.get("sophubSteps");
    const { sophubCaptureError } = await chrome.storage.session.get("sophubCaptureError");
    statusEl.textContent =
      `${sophubSteps.length} step(s) captured` + (sophubCaptureError ? `. A click was not saved: ${sophubCaptureError}` : "");
  } else {
    loginView.style.display = "block";
    recordView.style.display = "none";
  }
}

document.getElementById("loginBtn").addEventListener("click", async () => {
  const serverUrl = serverUrlInput.value.replace(/\/$/, "");
  loginStatus.textContent = "";
  try {
    // Signs in once and gets an extension token (sh_...). It can only upload captures; it is listed
    // in SOP-Hub under Settings > Capture extension sign-ins, where it can be revoked.
    const res = await fetch(`${serverUrl}/auth/extension-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // An account with the second step on sends the code from its authenticator app (or a backup code) too.
      body: JSON.stringify({
        username: emailInput.value,
        password: passwordInput.value,
        code: codeInput.value.trim() || undefined,
        name: "Capture extension",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Login failed");
    passwordInput.value = "";
    codeInput.value = "";

    const wsRes = await fetch(`${serverUrl}/workspaces`, { headers: { Authorization: `Bearer ${data.token}` } });
    const wsData = await wsRes.json();

    await chrome.storage.local.set({
      sophubServerUrl: serverUrl,
      sophubToken: data.token,
      sophubWorkspaceId: wsData.workspaces?.[0]?.id,
    });
    await refreshUI();
  } catch (err) {
    loginStatus.textContent = err.message;
  }
});

document.getElementById("logoutBtn").addEventListener("click", async () => {
  const { sophubServerUrl, sophubToken } = await getConfig();
  // Revoke the token on the server too; forget it here even if the server cannot be reached.
  if (sophubServerUrl && sophubToken) {
    await fetch(`${sophubServerUrl}/auth/extension-token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sophubToken}` },
    }).catch(() => undefined);
  }
  await chrome.storage.local.remove(["sophubToken", "sophubWorkspaceId", "sophubUploadGuideId"]);
  await refreshUI();
});

toggleBtn.addEventListener("click", async () => {
  const { recording } = await chrome.runtime.sendMessage({ type: "SOPHUB_GET_STATE" });
  await chrome.runtime.sendMessage({ type: "SOPHUB_SET_RECORDING", recording: !recording });
  await refreshUI();
});

document.getElementById("clearBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({ sophubSteps: [] });
  await chrome.storage.local.remove("sophubUploadGuideId");
  await chrome.storage.session.remove("sophubCaptureError");
  await chrome.action.setBadgeText({ text: "" });
  await refreshUI();
});

// The server takes at most 20 MB per request, so a long recording goes up in parts.
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** How many steps from the start of the list fit in one request (at least one). */
function countForOneUpload(steps) {
  let bytes = 0;
  let count = 0;
  for (const step of steps) {
    bytes += new Blob([JSON.stringify(step)]).size;
    if (count && bytes > MAX_UPLOAD_BYTES) break;
    count++;
  }
  return count;
}

/** Uploads some steps into guideId, or into a new guide without one, and returns the guide's id. */
async function uploadSteps(steps, guideId) {
  const { sophubServerUrl, sophubToken, sophubWorkspaceId } = await getConfig();
  const res = await fetch(`${sophubServerUrl}/capture/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sophubToken}` },
    body: JSON.stringify({
      ...(guideId ? { guideId } : { workspaceId: sophubWorkspaceId, guideTitle: guideTitleInput.value || "Captured Guide" }),
      steps,
    }),
  });
  if (res.status === 401) {
    await chrome.storage.local.remove(["sophubToken", "sophubWorkspaceId"]);
    await refreshUI();
    throw new Error("Signed out (the sign-in was revoked). Log in again; your captured steps are kept.");
  }
  // The guide of an earlier, unfinished upload is gone: put the rest in a new one.
  if (res.status === 404 && guideId) return uploadSteps(steps, undefined);
  if (!res.ok) throw new Error((await res.json()).error || "Upload failed");
  return (await res.json()).guideId;
}

const uploadBtn = document.getElementById("uploadBtn");
uploadBtn.addEventListener("click", async () => {
  const { sophubSteps = [], sophubUploadGuideId } = await chrome.storage.local.get(["sophubSteps", "sophubUploadGuideId"]);
  if (!sophubSteps.length) {
    statusEl.textContent = "Nothing to upload yet.";
    return;
  }
  const clearBtn = document.getElementById("clearBtn");
  uploadBtn.disabled = clearBtn.disabled = true;
  try {
    let guideId = sophubUploadGuideId;
    for (let done = 0; done < sophubSteps.length; ) {
      statusEl.textContent = `Uploading... ${done} of ${sophubSteps.length}`;
      const count = countForOneUpload(sophubSteps.slice(done));
      guideId = await uploadSteps(sophubSteps.slice(done, done + count), guideId);
      // Remembered with the steps that are left, so a failed upload can go on in the same guide.
      await chrome.storage.local.set({ sophubUploadGuideId: guideId });
      const dropped = await chrome.runtime.sendMessage({ type: "SOPHUB_DROP_STEPS", count });
      if (!dropped.ok) throw new Error(dropped.reason);
      done += count;
    }
    await chrome.storage.local.remove("sophubUploadGuideId");
    statusEl.textContent = `Uploaded! Open SOP-Hub to edit guide ${guideId}.`;
  } catch (err) {
    statusEl.textContent = "Error: " + err.message;
  } finally {
    uploadBtn.disabled = clearBtn.disabled = false;
  }
});

refreshUI();
