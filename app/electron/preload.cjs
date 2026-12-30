// SPDX-License-Identifier: AGPL-3.0-or-later
// The only bridge between the page and the desktop: unread badges, bring the
// window to the front, flash it, the Windows Start menu shortcut, and the
// Google sign-in window for Google Messages. Nothing else is exposed.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("umDesktop", {
  setUnread: (n, overlay, tray) => ipcRenderer.send("um:unread", Number(n) || 0, String(overlay || ""), String(tray || "")),
  trayBase: () => ipcRenderer.invoke("um:trayBase"),
  startMenu: (add) => ipcRenderer.invoke("um:startMenu", !!add),
  show: () => ipcRenderer.send("um:show"),
  openLogs: () => ipcRenderer.send("um:openLogs"),
  googleSignIn: () => ipcRenderer.invoke("um:googleSignIn"),
  flash: () => ipcRenderer.send("um:flash"),
  platform: process.platform,
});
