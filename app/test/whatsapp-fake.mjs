// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Runs the WhatsApp side against a stand-in helper (no phone, no WhatsApp servers).
const here = path.dirname(fileURLToPath(import.meta.url));
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "um-wa-"));
const CALLS = path.join(DIR, "calls.log");
process.env.UM_BRIDGE = path.join(here, "fake-wa", "fake-bridge.mjs");
process.env.FAKE_CALLS = CALLS;
process.env.UM_NODE = process.execPath;
const { Hub, chatKey } = await import("../core/hub.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); cond ? pass++ : fail++; };
let h = new Hub({ dataDir: path.join(DIR, "data"), log: () => {} });
const pushes = []; h.on("push", (p) => pushes.push(p));
await h.start();
check("not started until linked", !h.networks.whatsapp.proc);
await h.rpc("login", { network: "whatsapp" });
await sleep(300);
check("QR code shown while linking", h.networks.whatsapp.getStatus().state === "pairing" && !!h.networks.whatsapp.getStatus().qr);
await sleep(2000);
check("linked after phone scans", h.networks.whatsapp.getStatus().state === "connected" && h.networks.whatsapp.getStatus().linked);
const MAYA = chatKey("whatsapp", "15550000002@s.whatsapp.net"), GRP = chatKey("whatsapp", "120363000000000001@g.us");
check("history chats appear", !!h.store.chat(MAYA) && !h.store.chat(MAYA).hidden && !!h.store.chat(GRP));
check("history messages stored, no unread", h.store.messages(MAYA).length === 2 && !h.store.chat(MAYA).unread);
check("group preview from history", (h.store.chat(GRP).preview || "").includes("Dinner at 6"));
check("not a message request", !h.store.chat(MAYA).request);
await sleep(2500);
const L1 = h.store.findMessage(MAYA, "L1");
check("live message arrives with reply quote", L1 && L1.replyTo?.targetId === "H2");
check("unread count goes up", h.store.chat(MAYA).unread === 2);
check("notification sent", pushes.some((p) => p.event === "notify" && p.data.key === MAYA));
check("edit applied", L1?.text === "Great, see you then!" && L1.edited);
check("reaction applied", h.store.findMessage(MAYA, "H2").reactions?.["❤️"]?.length === 1);
const L2 = h.store.findMessage(MAYA, "L2");
check("photo auto-downloaded into media folder", L2?.media?.path?.startsWith(h.store.mediaDir) && fs.existsSync(L2.media.path));
check("download key not sent to window", !h.publicMessage(L2).media.ref && !!h.publicMessage(L2).media.localUrl);
await h.rpc("openChat", { key: MAYA });
await sleep(200);
const calls = () => fs.readFileSync(CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
check("opening chat marks read on WhatsApp", calls().some((c) => c.cmd === "wa.markRead" && c.args.ids.includes("L2")));
check("unread cleared", !h.store.chat(MAYA).unread);
// A reply sent from your phone counts everything before it as read, and is never counted itself.
{
  const wa = h.networks.whatsapp;
  await h.rpc("openChat", { key: null }).catch(() => {}); h.openKey = null;
  wa.onEvent("message", { chatId: "15550000002@s.whatsapp.net", id: "IN8", senderId: "15550000002@s.whatsapp.net", senderName: "Maya", ts: Date.now() + 1000, text: "hello?" });
  await sleep(100);
  const before = h.store.chat(MAYA).unread;
  wa.onEvent("message", { chatId: "15550000002@s.whatsapp.net", id: "PHONE1", fromMe: true, ts: Date.now() + 2000, text: "on my way" });
  await sleep(100);
  const afterSend = h.store.chat(MAYA).unread;
  wa.onEvent("message", { chatId: "15550000002@s.whatsapp.net", id: "IN9", senderId: "15550000002@s.whatsapp.net", senderName: "Maya", ts: Date.now() + 3000, text: "ok" });
  await sleep(100);
  check("reply from your phone marks the chat read", before === 1 && afterSend === 0 && h.store.chat(MAYA).unread === 1 && !!h.store.findMessage(MAYA, "PHONE1"));
  wa.onEvent("readSelf", { chatId: "15550000002@s.whatsapp.net" });
  await sleep(100);
  check("read on your phone clears the count", h.store.chat(MAYA).unread === 0);
}
const sent = await h.rpc("send", { key: MAYA, text: "See you!", replyToId: "L1" });
const sc = calls().find((c) => c.cmd === "wa.sendText");
check("reply sent with WhatsApp-style id", /^3EB0[0-9A-F]{18}$/.test(sent.id) && sc.args.id === sent.id && sc.args.replyTo?.id === "L1" && sc.args.replyTo.sender === "15550000002@s.whatsapp.net");
await sleep(900);
check("ticks go to read", h.store.findMessage(MAYA, sent.id).status === "read");
await h.rpc("react", { key: MAYA, msgId: "L1", emoji: "👍" });
check("react sent", calls().some((c) => c.cmd === "wa.react" && c.args.msgId === "L1" && c.args.emoji === "👍" && !c.args.fromMe));
await h.rpc("edit", { key: MAYA, msgId: sent.id, text: "See you soon!" });
check("edit sent", calls().some((c) => c.cmd === "wa.edit" && c.args.msgId === sent.id && c.args.fromMe));
await h.rpc("deleteForEveryone", { key: MAYA, msgId: sent.id });
check("delete sent", calls().some((c) => c.cmd === "wa.delete" && c.args.msgId === sent.id));
fs.copyFileSync(path.join(here, "fake-wa", "photo.png"), h.store.tmpDir + "/u-x.png");
const ph = await h.rpc("send", { key: MAYA, text: "look", file: { tmpName: "u-x.png", name: "x.png" } });
check("photo with caption sent", calls().some((c) => c.cmd === "wa.sendMedia" && c.args.kind === "image" && c.args.text === "look" && fs.existsSync(c.args.path)));
await h.rpc("typing", { key: MAYA, state: "composing" });
check("typing sent", calls().some((c) => c.cmd === "wa.typing" && c.args.state === "composing"));
const nc = await h.rpc("newChat", { network: "whatsapp", address: "+1 (555) 000-0009" });
check("new chat by phone number", nc.key === chatKey("whatsapp", "15550000009@s.whatsapp.net"));
const err = await h.rpc("inviteToGroup", { key: GRP, members: ["x"] }).catch((e) => e.message);
check("unsupported actions explain themselves", /isn't available for WhatsApp/.test(err));
await h.stop();
// restart: reconnects by itself because it was linked
h = new Hub({ dataDir: path.join(DIR, "data"), log: () => {} });
await h.start(); await sleep(1000);
check("reconnects on restart", h.networks.whatsapp.getStatus().state === "connected");
check("messages kept after restart", h.store.messages(MAYA).length >= 5);
await h.rpc("logout", { network: "whatsapp" }); await sleep(300);
check("unlink stops the helper", !h.networks.whatsapp.proc && !h.networks.whatsapp.getStatus().linked);
await h.stop();
// Old "(unsupported message)" placeholders (HD photo copies etc.) are taken out once, on start.
{
  const st = new Hub({ dataDir: path.join(DIR, "data"), log: () => {} });
  const n0 = st.store.messages(MAYA).length;
  st.store.state.cleaned = {};
  st.store.putMessage(MAYA, { id: "old-unsup", ts: Date.now(), text: "(unsupported message)", senderId: "x", network: "whatsapp" });
  st.store.saveState();
  st.store.flush();
  const h2 = new Hub({ dataDir: path.join(DIR, "data"), log: () => {} });
  check("old unsupported placeholders removed", !h2.store.findMessage(MAYA, "old-unsup") && h2.store.messages(MAYA).length === n0);
  h2.store.flush();
}
fs.rmSync(DIR, { recursive: true, force: true });
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
