#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Stand-in for um-bridge: same JSON-lines protocol, canned WhatsApp events.
import fs from "node:fs"; import path from "node:path"; import readline from "node:readline";
const dataDir = process.argv[process.argv.indexOf("-data") + 1];
fs.mkdirSync(path.join(dataDir, "media"), { recursive: true });
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const ev = (event, data) => out({ event, data });
const ME = "15550000001@s.whatsapp.net", MAYA = "15550000002@s.whatsapp.net", GRP = "120363000000000001@g.us";
const now = Date.now();
function connected() {
  ev("state", { network: "whatsapp", state: "connected", me: ME, meName: "Sam Tester" });
  ev("chat", { network: "whatsapp", id: MAYA, name: "Maya", isGroup: false, address: "+15550000002" });
  ev("chat", { network: "whatsapp", id: GRP, name: "Family", isGroup: true });
  ev("message", { network: "whatsapp", chatId: MAYA, id: "H1", senderId: MAYA, senderName: "Maya", fromMe: false, ts: now - 3600e3, text: "Are we still on for Saturday?", history: true });
  ev("message", { network: "whatsapp", chatId: MAYA, id: "H2", senderId: ME, fromMe: true, ts: now - 3500e3, text: "Yes! 7pm", history: true, status: "read" });
  ev("message", { network: "whatsapp", chatId: GRP, id: "G1", senderId: "15550000003@s.whatsapp.net", senderName: "Dad", fromMe: false, ts: now - 1800e3, text: "Dinner at 6", history: true });
  setTimeout(() => {
    ev("typing", { network: "whatsapp", chatId: MAYA, senderId: MAYA, senderName: "Maya", state: "composing" });
    ev("message", { network: "whatsapp", chatId: MAYA, id: "L1", senderId: MAYA, senderName: "Maya", fromMe: false, ts: Date.now(), text: "Great, see you then", replyTo: { id: "H2", text: "Yes! 7pm" } });
    ev("message", { network: "whatsapp", chatId: MAYA, id: "L2", senderId: MAYA, senderName: "Maya", fromMe: false, ts: Date.now() + 1, media: { kind: "image", mime: "image/png", name: "", size: 70, ref: "UkVG" } });
    setTimeout(() => {
      const p = path.join(dataDir, "media", "wa-L2.png");
      fs.copyFileSync((process.env.FAKE_PNG || new URL("./photo.png", import.meta.url).pathname), p);
      ev("mediaReady", { network: "whatsapp", chatId: MAYA, msgId: "L2", path: p });
      ev("reaction", { network: "whatsapp", chatId: MAYA, msgId: "H2", senderId: MAYA, fromMe: false, emoji: "❤️" });
      ev("edit", { network: "whatsapp", chatId: MAYA, msgId: "L1", text: "Great, see you then!", senderId: MAYA, fromMe: false });
    }, 400);
  }, 1500);
}
function gmConnected() {
  ev("state", { network: "gmessages", state: "connected", me: "+1 555-000-0001" });
  ev("chat", { network: "gmessages", id: "c-ana", name: "Ana", isGroup: false, address: "+1 555-000-0003", lastTs: now - 7200e3 });
  ev("message", { network: "gmessages", chatId: "c-ana", id: "gm-h1", senderId: "p-ana", senderName: "Ana", fromMe: false, ts: now - 7200e3, text: "Did you get my text?", history: true, reactionSet: {} });
  setTimeout(() => {
    ev("typing", { network: "gmessages", chatId: "c-ana", senderId: "+15550000003", senderName: "Ana", state: "composing" });
    ev("message", { network: "gmessages", chatId: "c-ana", id: "gm-l1", senderId: "p-ana", senderName: "Ana", fromMe: false, ts: Date.now(), text: "Call me when you land", reactionSet: {} });
    ev("message", { network: "gmessages", chatId: "c-ana", id: "gm-l2", senderId: "p-ana", senderName: "Ana", fromMe: false, ts: Date.now() + 1, media: { kind: "image", mime: "image/png", size: 70, ref: "{}" }, reactionSet: {} });
    setTimeout(() => {
      const p = path.join(dataDir, "media", "gm-gm-l2.png");
      fs.copyFileSync((process.env.FAKE_PNG || new URL("./photo.png", import.meta.url).pathname), p);
      ev("mediaReady", { network: "gmessages", chatId: "c-ana", msgId: "gm-l2", path: p });
    }, 300);
  }, 1200);
}
ev("ready", { networks: ["whatsapp", "gmessages"] });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line); const a = r.args || {};
  const ok = (result) => out({ id: r.id, ok: true, result }); const err = (e) => out({ id: r.id, ok: false, error: e });
  fs.appendFileSync(process.env.FAKE_CALLS, line + "\n");
  switch (r.cmd) {
    case "wa.connect": ok({ state: "connecting" }); setTimeout(connected, 200); break;
    case "wa.login":
      ok({ state: "pairing" });
      if (a.phone) ev("state", { state: "pairing", code: "ABCD1234" });
      else ev("state", { state: "pairing", qr: "2@FAKEQRCODEFORTESTINGONLY,abc,def,ghi" });
      if (!process.env.FAKE_HOLD_QR) setTimeout(connected, 1500);
      break;
    case "wa.logout": ok(true); ev("state", { state: "logged_out" }); break;
    case "wa.sendText": case "wa.sendMedia":
      ok({ id: a.id, ts: Date.now() });
      setTimeout(() => ev("receipt", { network: "whatsapp", chatId: a.chat, ids: [a.id], status: "delivered", by: a.chat }), 300);
      setTimeout(() => ev("receipt", { network: "whatsapp", chatId: a.chat, ids: [a.id], status: "read", by: a.chat }), 700);
      break;
    case "wa.download": { const p = path.join(dataDir, "media", "wa-" + a.msgId + ".png"); fs.copyFileSync((process.env.FAKE_PNG || new URL("./photo.png", import.meta.url).pathname), p); ok({ path: p }); break; }
    case "wa.resolve": ok({ network: "whatsapp", id: a.phone.replace(/\D/g, "") + "@s.whatsapp.net", name: "", address: "+" + a.phone.replace(/\D/g, "") }); break;
    // ---- Google Messages stand-in ----
    case "gm.connect": ok({ state: "connecting" }); setTimeout(gmConnected, 200); break;
    case "gm.login":
      ok({ state: "pairing" });
      ev("state", { network: "gmessages", state: "pairing", qr: "https://support.google.com/messages/?p=web_computer#?c=FAKE" });
      setTimeout(gmConnected, 1500);
      break;
    case "gm.loginGoogle":
      if (!a.cookies || !a.cookies.SID) { err("The Google sign-in didn't finish. Try again and sign in all the way."); break; }
      ok({ state: "pairing", emoji: "🦊" });
      ev("state", { network: "gmessages", state: "pairing", emoji: "🦊", emojiImg: "https://fonts.gstatic.com/s/e/notoemoji/latest/1f98a/emoji.svg" });
      setTimeout(gmConnected, 1500);
      break;
    case "gm.logout": ok(true); ev("state", { network: "gmessages", state: "logged_out" }); break;
    case "gm.sendText": case "gm.sendMedia": {
      ok({ id: a.id });
      const real = "gm-" + Math.random().toString(36).slice(2, 8);
      const base = { network: "gmessages", chatId: a.chat, id: real, tmpId: a.id, senderId: "self1", fromMe: true, ts: Date.now(), text: a.text, reactionSet: {} };
      setTimeout(() => ev("message", { ...base, status: "sent" }), 200);
      setTimeout(() => ev("message", { ...base, status: "delivered" }), 500);
      setTimeout(() => ev("message", { ...base, status: "read", reactionSet: { "👍": ["p-ana"] } }), 800);
      break;
    }
    case "gm.newChat": ok({ network: "gmessages", id: "c-" + a.phone.replace(/\D/g, ""), name: "", address: a.phone }); break;
    default: ok(true);
  }
});
