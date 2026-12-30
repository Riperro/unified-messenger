// SPDX-License-Identifier: AGPL-3.0-or-later
// The app core on Android. The Android app starts this with Node (nodejs-mobile)
// in a background service, then shows the window (the same screens as the
// desktop app) in a WebView pointed at the local address.
//
//   node mobile.mjs --data DIR --token T --bridge /path/libumbridge.so --channel 47830 [--dns 1.2.3.4,…]
//
// "--channel" is a small local socket the Android side reads to post
// notifications and the unread count on the app icon: one JSON object per line.
import net from "node:net";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

// OMEMO uses Web Crypto; the Node built into nodejs-mobile has it under node:crypto only.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = opt("--data");
const token = opt("--token");
if (opt("--bridge")) process.env.UM_BRIDGE = opt("--bridge");
if (opt("--dns")) process.env.UM_DNS = opt("--dns");
// Android has no /tmp; give Node and the helper a temp folder inside the app's data.
if (dataDir) {
  const tmp = path.join(dataDir, "tmp");
  (await import("node:fs")).mkdirSync(tmp, { recursive: true });
  process.env.TMPDIR = tmp;
  process.env.HOME ??= dataDir;
}

// The Android side connects here once and reads lines.
let native = null;
const queue = [];
const send = (o) => { const line = JSON.stringify(o) + "\n"; if (native && !native.destroyed) native.write(line); else queue.push(line); };
const channel = net.createServer((sock) => {
  native = sock;
  sock.on("error", () => {});
  while (queue.length) sock.write(queue.shift());
  sock.on("data", (b) => {
    for (const l of String(b).split("\n")) {
      if (!l.trim()) continue;
      try { onNative(JSON.parse(l)); } catch {}
    }
  });
});
channel.listen(Number(opt("--channel", 47830)), "127.0.0.1");

const { startServer } = await import("./server.js");
const core = await startServer({ dataDir, uiDir: path.join(here, "..", "ui", "dist"), port: [47816, 47817, 47818, 47819], token, secrets: null, log: () => {} });
send({ type: "ready", url: core.url, port: core.port });

const hub = core.hub;
let lastUnread = -1, timer = null;
const unreadTotal = () => {
  const now = Date.now();
  return hub.store.chats().reduce((a, c) => a + (c.hidden || c.archived || c.muted === true || c.muted > now ? 0 : c.unread || 0), 0);
};
const pushUnread = () => {
  clearTimeout(timer);
  timer = setTimeout(() => { const n = unreadTotal(); if (n !== lastUnread) { lastUnread = n; send({ type: "unread", count: n }); } }, 300);
};
hub.on("push", (p) => {
  if (p.event === "notify") send({ type: "notify", key: p.data.key, title: p.data.title, body: p.data.body, sound: p.data.sound });
  if (p.event === "chat") pushUnread();
});
pushUnread();

// From the Android side: the window went to the background or came back,
// or a notification was tapped (the window opens that chat itself).
function onNative(m) {
  if (m.type === "focus") hub.rpc("setFocus", { focused: !!m.focused }).catch(() => {});
}

const stop = async () => { try { await core.close(); } catch {} process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
