// SPDX-License-Identifier: AGPL-3.0-or-later
// The only bridge between the page and the desktop: unread badges, bring the
// window to the front, flash it, the Windows Start menu shortcut, and the
// Google sign-in window for Google Messages, and app updates. Nothing else is exposed.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("umDesktop", {
  setUnread: (n, overlay, tray) => ipcRenderer.send("um:unread", Number(n) || 0, String(overlay || ""), String(tray || "")),
  trayBase: () => ipcRenderer.invoke("um:trayBase"),
  startMenu: (add) => ipcRenderer.invoke("um:startMenu", !!add),
  show: () => ipcRenderer.send("um:show"),
  openLogs: () => ipcRenderer.send("um:openLogs"),
  googleSignIn: () => ipcRenderer.invoke("um:googleSignIn"),
  flash: () => ipcRenderer.send("um:flash"),
  updates: (what) => ipcRenderer.invoke("um:updates", what === "check" || what === "install" ? what : "state"),
  onUpdate: (fn) => { const f = (_e, st) => fn(st); ipcRenderer.on("um:updateState", f); return () => ipcRenderer.removeListener("um:updateState", f); },
  platform: process.platform,
});
