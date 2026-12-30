// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop shell: starts the app core inside Electron and shows the UI.
import { app, BrowserWindow, safeStorage, shell, session, Menu, Tray, nativeImage, ipcMain, Notification } from "electron";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { startServer } from "../core/server.js";
import { logError, logInfo, logDir } from "../core/log.js";
import "../core/guard.js";
import { setupUpdates, checkForUpdates, installUpdate, updateState } from "./updater.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.join(here, "..", "ui", "dist");

if (process.env.UM_DATA_DIR) app.setPath("userData", process.env.UM_DATA_DIR);
if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId("com.unifiedmessenger.desktop"); // Windows notifications need this (and a Start menu shortcut with the same id)

let win = null;
let core = null;
let tray = null;
let quitting = false;
let unread = 0;
let toldAboutTray = false;

const settings = () => core?.hub.store.state.settings || {};

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function setupTray() {
  if (tray) return;
  tray = new Tray(nativeImage.createFromPath(path.join(here, "tray.png")));
  tray.setToolTip("Unified Messenger");
  tray.on("click", showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Unified Messenger", click: showWindow },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } },
  ]));
}

function applyLoginItem() {
  // Start when you sign in to your computer (only when you turn it on in Settings).
  const want = !!settings().startWithWindows;
  if (process.platform === "linux") return linuxAutostart(want);
  if (app.getLoginItemSettings().openAtLogin !== want) app.setLoginItemSettings({ openAtLogin: want, args: ["--hidden"] });
}

function linuxAutostart(want) {
  // Linux desktops start programs listed in ~/.config/autostart.
  const dir = path.join(app.getPath("appData"), "autostart");
  const file = path.join(dir, "unified-messenger.desktop");
  try {
    if (!want) { fs.rmSync(file, { force: true }); return; }
    const exe = process.env.APPIMAGE || process.execPath;
    const args = app.isPackaged ? "" : ` "${app.getAppPath()}"`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Unified Messenger\nExec="${exe}"${args} --hidden\nIcon=unified-messenger\nX-GNOME-Autostart-enabled=true\n`);
  } catch (e) { logError("autostart", e); }
}

// The window draws the numbered badges (it has a canvas); only small PNGs are accepted.
const pngFrom = (url) => (typeof url === "string" && url.startsWith("data:image/png;base64,") && url.length < 300000 ? nativeImage.createFromDataURL(url) : null);
ipcMain.on("um:unread", (e, n, overlay, trayImg) => {
  if (!win || e.sender !== win.webContents) return;
  unread = Math.max(0, Math.min(99999, Number(n) || 0));
  const label = unread ? `${unread} unread` : "";
  // Windows: the number on the taskbar button.
  win.setOverlayIcon?.(unread ? pngFrom(overlay) || nativeImage.createFromPath(path.join(here, "badge.png")) : null, label);
  // Tray icon with the same number on it.
  tray?.setImage(unread ? pngFrom(trayImg) || nativeImage.createFromPath(path.join(here, "tray-unread.png")) : nativeImage.createFromPath(path.join(here, "tray.png")));
  tray?.setToolTip(unread ? `Unified Messenger: ${label}` : "Unified Messenger");
  if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount?.(unread);
});
ipcMain.handle("um:trayBase", () => "data:image/png;base64," + fs.readFileSync(path.join(here, "tray.png")).toString("base64"));

// Windows only shows message pop-ups for apps that have a Start menu shortcut
// carrying the app's id. The installer makes one; the portable copy offers to.
const AUMID = "com.unifiedmessenger.desktop";
const startMenuLink = () => path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Unified Messenger.lnk");
const exePath = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
ipcMain.handle("um:startMenu", (e, add) => {
  if (process.platform !== "win32" || !win || e.sender !== win.webContents) return { supported: false };
  const file = startMenuLink();
  let have = false;
  try { const l = shell.readShortcutLink(file); have = l.appUserModelId === AUMID && path.resolve(l.target) === path.resolve(exePath()); } catch {}
  if (add && !have) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      have = shell.writeShortcutLink(file, fs.existsSync(file) ? "replace" : "create", { target: exePath(), appUserModelId: AUMID, description: "Unified Messenger", icon: exePath(), iconIndex: 0 });
    } catch (x) { logError("start menu", x); }
  }
  return { supported: true, have, portable: !!process.env.PORTABLE_EXECUTABLE_FILE };
});
ipcMain.on("um:openLogs", (e) => { if (win && e.sender === win.webContents && logDir()) shell.openPath(logDir()); });
ipcMain.on("um:show", (e) => { if (win && e.sender === win.webContents) showWindow(); });
ipcMain.on("um:flash", (e) => { if (win && e.sender === win.webContents && !win.isFocused()) win.flashFrame(true); });

// Google Messages pairs with a Google account now (Google turned off QR
// pairing in the US in 2026). This opens Google's own sign-in page in a
// separate, throwaway browser session. You sign in there yourself; the app
// never sees your password. Once Google sends the window on to
// messages.google.com, we take that session's Google cookies and the
// page's anti-bot token, hand them to the helper, and wipe the session.
let gSignIn = null;
ipcMain.handle("um:updates", (e, what) => {
  if (!win || e.sender !== win.webContents) return null;
  if (what === "check") return checkForUpdates();
  if (what === "install") return installUpdate();
  return updateState();
});
ipcMain.handle("um:googleSignIn", async (e) => {
  if (!win || e.sender !== win.webContents) return { cancelled: true };
  // Automated UI tests only (no real Google sign-in there).
  if (process.env.UM_TEST_MODULE && process.env.UM_FAKE_GOOGLE) return { cookies: { SID: "test", OSID: "test" }, botguard: "" };
  if (gSignIn && !gSignIn.isDestroyed()) { gSignIn.focus(); return { cancelled: true, busy: true }; }
  const ses = session.fromPartition("um-google-signin-" + Date.now());
  // Google refuses sign-in from browsers that call themselves "Electron".
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|unified-messenger|Unified Messenger)\/\S+/gi, ""));
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  const w = (gSignIn = new BrowserWindow({
    width: 480, height: 720, parent: win, title: "Sign in to Google", icon: path.join(here, "icon.png"),
    webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true },
  }));
  w.removeMenu();
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  const botguardJS = fs.readFileSync(path.join(here, "gm-botguard.js"), "utf8");
  return await new Promise((resolve) => {
    let done = false, checking = false;
    const finish = async (r) => {
      if (done) return;
      done = true;
      resolve(r);
      if (!w.isDestroyed()) w.destroy();
      await ses.clearStorageData().catch(() => {});
    };
    w.on("closed", () => finish({ cancelled: true }));
    const check = async (url) => {
      let u;
      try { u = new URL(url); } catch { return; }
      if (u.hostname !== "messages.google.com" || !u.pathname.startsWith("/web/config") || checking) return;
      checking = true;
      let botguard = "";
      try {
        const r = await Promise.race([w.webContents.executeJavaScript(botguardJS, true), new Promise((res) => setTimeout(() => res(null), 30000))]);
        botguard = (r && r.botguard_token) || "";
      } catch (x) { logError("google sign-in", x); }
      const cookies = {};
      for (const c of await ses.cookies.get({})) {
        const d = c.domain.replace(/^\./, "");
        if (d === "messages.google.com") cookies[c.name] = c.value;
        else if (d === "google.com" && !(c.name in cookies)) cookies[c.name] = c.value;
      }
      finish({ cookies, botguard });
    };
    w.webContents.on("did-finish-load", () => check(w.webContents.getURL()));
    w.webContents.on("did-navigate-in-page", (_e, url) => check(url));
    w.loadURL("https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config").catch((x) => { logError("google sign-in", x); finish({ error: "Couldn't open Google's sign-in page. Check your internet connection." }); });
  });
});

function secrets() {
  // Windows: passwords are encrypted with your Windows login (DPAPI).
  if (!safeStorage.isEncryptionAvailable()) return null;
  return {
    encrypt: (s) => safeStorage.encryptString(s).toString("base64"),
    decrypt: (b) => safeStorage.decryptString(Buffer.from(b, "base64")),
  };
}

async function createWindow() {
  if (!fs.existsSync(path.join(uiDir, "index.html"))) {
    throw new Error("The UI isn't built yet. Run: npm run build:ui");
  }
  const dataDir = path.join(app.getPath("userData"), "data");
  core = await startServer({ dataDir, uiDir, port: [47816, 47817, 47818, 47819], secrets: secrets(), log: (...a) => process.env.UM_DEBUG && console.log(...a) });
  const origin = `http://127.0.0.1:${core.port}`;

  // Only our own page may use the microphone (voice notes) and notifications.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    const ok = (details.requestingUrl || wc.getURL()).startsWith(origin) && ["media", "notifications", "clipboard-sanitized-write"].includes(permission);
    cb(ok);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => requestingOrigin === origin && ["media", "notifications"].includes(permission));

  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 420,
    minHeight: 500,
    title: "Unified Messenger " + app.getVersion(),
    backgroundColor: "#eef1f5",
    icon: path.join(here, "icon.png"),
    show: !process.env.UM_SCREENSHOT && !process.env.UM_TEST_MODULE && !process.argv.includes("--hidden"),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true, preload: path.join(here, "preload.cjs"), backgroundThrottling: false },
  });
  win.on("focus", () => win.flashFrame(false));
  // If the window's page crashes, note it and load it again instead of leaving a blank window.
  win.webContents.on("render-process-gone", (_e, d) => {
    logError("window", new Error("page stopped: " + d.reason + " (exit " + d.exitCode + ")"));
    if (d.reason !== "clean-exit" && !quitting) setTimeout(() => win?.webContents.reload(), 1000);
  });
  win.on("unresponsive", () => logError("window", new Error("window not responding")));
  // Closing the window keeps the app running in the tray so messages and
  // notifications keep coming (turn off in Settings to quit on close).
  win.on("close", (e) => {
    if (!quitting && settings().runInBackground !== false) {
      e.preventDefault();
      win.hide();
      // Some Linux desktops hide tray icons, so say once how to get the window back.
      if (process.platform === "linux" && !toldAboutTray && Notification.isSupported()) {
        toldAboutTray = true;
        new Notification({ title: "Unified Messenger is still running", body: "Open it again from your apps (or the tray icon) to bring the window back. Turn this off in Settings." }).show();
      }
    }
  });
  setupTray();
  applyLoginItem();
  setupUpdates({ enabled: () => settings().autoUpdate !== false, onChange: (st) => { if (win && !win.isDestroyed()) win.webContents.send("um:updateState", st); } });
  core.hub.on("push", (p) => { if (p.event === "settings") applyLoginItem(); });
  if (process.argv.includes("--hidden")) win.once("ready-to-show", () => win.hide());
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(origin)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.webContents.on("context-menu", (_e, p) => {
    const items = [];
    if (p.misspelledWord) {
      for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => win.webContents.replaceMisspelling(s) });
      if (items.length) items.push({ type: "separator" });
    }
    if (p.isEditable) items.push({ role: "cut" }, { role: "copy" }, { role: "paste" });
    else if (p.selectionText) items.push({ role: "copy" });
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
  if (process.env.UM_DEVTOOLS) win.webContents.openDevTools({ mode: "detach" });
  await win.loadURL(core.url);

  if (process.env.UM_TEST_MODULE) {
    // Developer hook for automated window tests (real mouse input).
    const mod = await import(process.env.UM_TEST_MODULE);
    mod.default(win).catch((e) => console.log("test error", e.stack)).finally(() => app.quit());
    return;
  }
  if (process.env.UM_SCREENSHOT) {
    // Used by the automated UI check: save a picture of the window and quit.
    const delay = Number(process.env.UM_SCREENSHOT_DELAY || 4000);
    setTimeout(async () => {
      if (process.env.UM_SCREENSHOT_JS) console.log("js result", JSON.stringify(await win.webContents.executeJavaScript(process.env.UM_SCREENSHOT_JS).catch((e) => "js error " + e.message)));
      await new Promise((r) => setTimeout(r, Number(process.env.UM_SCREENSHOT_AFTER || 1500)));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.UM_SCREENSHOT, img.toPNG());
      app.quit();
    }, delay);
  }
}

app.on("second-instance", showWindow);
app.on("child-process-gone", (_e, d) => { if (d.reason !== "clean-exit") logError("electron", new Error(`${d.type} stopped: ${d.reason}`)); });

app.whenReady().then(createWindow).catch((e) => {
  console.error(e);
  app.quit();
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", async (e) => {
  quitting = true;
  if (core) {
    e.preventDefault();
    const c = core;
    core = null;
    await c.close().catch(() => {});
    app.quit();
  }
});
