// SPDX-License-Identifier: AGPL-3.0-or-later
// Updates from the app's GitHub releases.
// - Windows (installed) and Linux AppImage: download in the background and
//   install when the app restarts (electron-updater).
// - Windows portable .exe and the Linux .deb can't replace themselves, so we
//   only say that a new version is out and link its release page.
import { app } from "electron";
import { logError, logInfo } from "../core/log.js";

const REPO = "Riperro/unified-messenger";
const RELEASES = `https://github.com/${REPO}/releases/latest`;
const EVERY = 6 * 60 * 60 * 1000;

let state = { state: "idle", version: app.getVersion() };
let send = () => {};
let updater = null;
let timer = null;

const set = (s) => { state = { ...s, current: app.getVersion() }; send(state); };
export const updateState = () => ({ ...state, current: app.getVersion() });

/** Can this copy of the app replace itself? */
function selfUpdating() {
  if (process.platform === "win32") return !process.env.PORTABLE_EXECUTABLE_DIR;
  if (process.platform === "linux") return !!process.env.APPIMAGE;
  return false;
}

const newer = (a, b) => {
  const pa = String(a).replace(/^v/, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

async function checkByHand() {
  set({ state: "checking" });
  const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "unified-messenger" } });
  if (r.status === 404) return set({ state: "none" });
  if (!r.ok) throw new Error("GitHub answered " + r.status);
  const rel = await r.json();
  const v = String(rel.tag_name || "").replace(/^v/, "");
  if (v && newer(v, app.getVersion())) set({ state: "manual", version: v, url: RELEASES });
  else set({ state: "none" });
}

export async function checkForUpdates() {
  try {
    if (updater) await updater.checkForUpdates();
    else await checkByHand();
  } catch (e) {
    logError("updates", e);
    set({ state: "error", message: "Couldn't check for updates. Check your internet connection." });
  }
  return updateState();
}

export function installUpdate() {
  if (updater && state.state === "ready") { updater.quitAndInstall(false, true); return true; }
  return false;
}

/** Start checking (on start and every 6 hours) unless turned off in Settings. */
export async function setupUpdates({ onChange, enabled }) {
  send = onChange;
  if (!app.isPackaged || process.env.UM_TEST_MODULE) return;
  if (selfUpdating()) {
    try {
      const { default: pkg } = await import("electron-updater");
      updater = pkg.autoUpdater;
      updater.autoDownload = true;
      updater.autoInstallOnAppQuit = true;
      updater.logger = { info: (m) => logInfo("updates", String(m)), warn: (m) => logInfo("updates", String(m)), error: (m) => logError("updates", m), debug: () => {} };
      updater.on("checking-for-update", () => set({ state: "checking" }));
      updater.on("update-not-available", () => set({ state: "none" }));
      updater.on("update-available", (i) => set({ state: "downloading", version: i.version, percent: 0 }));
      updater.on("download-progress", (p) => set({ state: "downloading", version: state.version, percent: Math.round(p.percent || 0) }));
      updater.on("update-downloaded", (i) => set({ state: "ready", version: i.version }));
      updater.on("error", (e) => { logError("updates", e); set({ state: "error", message: "Couldn't get the update. It will try again later." }); });
    } catch (e) {
      logError("updates", e);
      updater = null;
    }
  }
  const tick = () => { if (enabled()) checkForUpdates(); };
  setTimeout(tick, 15000);
  clearInterval(timer);
  timer = setInterval(tick, EVERY);
}
