// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test against a local Prosody (see dev/prosody). Runs three app
// cores (alice, bob, carol) and checks the WhatsApp-style features.
//   docker run -d --name umprosody --network host -v $PWD/dev/prosody/prosody.cfg.lua:/etc/prosody/prosody.cfg.lua:ro prosodyim/prosody:13.0
//   (register alice/bob/carol with password pass123)  then: npm test
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub, chatKey } from "../core/hub.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED ??= "0"; // local test server uses a self-signed certificate
process.env.UM_AESGCM_HTTP ??= "1";
const SERVICE = process.env.UM_TEST_SERVICE || "xmpp://localhost:5222";
const DOMAIN = process.env.UM_TEST_DOMAIN || "localhost";

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(["PASS", name]);
    console.log("PASS", name, `(${Date.now() - t} ms)`);
  } catch (e) {
    results.push(["FAIL", name, e.message]);
    console.log("FAIL", name, "-", e.message);
  }
}
function waitFor(hub, pred, ms = 10000, what = "event") {
  const pr = new Promise((resolve, reject) => {
    const t = setTimeout(() => { hub.off("push", on); reject(new Error("timed out waiting for " + what)); }, ms);
    const on = (p) => { try { if (pred(p)) { clearTimeout(t); hub.off("push", on); resolve(p); } } catch {} };
    hub.on("push", on);
  });
  pr.catch(() => {}); // a failed check must not crash the whole run
  return pr;
}
const quiet = () => {};
async function makeHub(user) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `um-${user}-`));
  const hub = new Hub({ dataDir: dir, log: process.env.UM_LOG ? console.log : quiet });
  await hub.rpc("login", { network: "xmpp", jid: `${user}@${DOMAIN}`, password: "pass123", service: SERVICE });
  await waitFor(hub, (p) => p.event === "syncing" && p.data.on === false, 20000, user + " archive sync").catch(() => {});
  return hub;
}
async function upload(hub, name, buf) {
  const tmpName = "u-" + Math.random().toString(36).slice(2) + path.extname(name);
  fs.writeFileSync(path.join(hub.store.tmpDir, tmpName), buf);
  return { tmpName, name };
}
const msgs = (hub, key) => hub.store.messages(key);

const A = `alice@${DOMAIN}`, B = `bob@${DOMAIN}`, C = `carol@${DOMAIN}`;
const alice = await makeHub("alice");
const bob = await makeHub("bob");
const kAB = chatKey("xmpp", B), kBA = chatKey("xmpp", A);
let lastAliceMsg;

await check("contacts: add each other", async () => {
  await alice.rpc("newChat", { address: B, name: "Bob" });
  await bob.rpc("newChat", { address: A, name: "Alice" });
  await sleep(1500);
  if (!alice.networks.xmpp.roster.has(B)) throw new Error("bob not in alice's roster");
});

await check("encryption: OMEMO available between alice and bob", async () => {
  const info = await alice.rpc("chatInfo", { key: kAB });
  if (!info.encryption.available) throw new Error("not available: " + JSON.stringify(info.encryption));
  if (!info.encryption.devices.length) throw new Error("no bob devices");
});

await check("text message arrives encrypted, with sent → delivered ticks", async () => {
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === kBA && p.data.message.text === "hello bob 👋");
  const delivered = waitFor(alice, (p) => p.event === "message" && p.data.key === kAB && p.data.message.status === "delivered");
  const m = await alice.rpc("send", { key: kAB, text: "hello bob 👋" });
  lastAliceMsg = m;
  const r = await got;
  if (!r.data.message.encrypted) throw new Error("message was not end-to-end encrypted");
  await delivered;
});

await check("unread badge and notification on receiver", async () => {
  const c = bob.store.chat(kBA);
  if (!c || c.unread < 1) throw new Error("unread=" + c?.unread);
});

await check("read receipt (blue ticks) when bob opens the chat", async () => {
  const read = waitFor(alice, (p) => p.event === "message" && p.data.key === kAB && p.data.message.status === "read");
  await bob.rpc("openChat", { key: kBA });
  await read;
  if (bob.store.chat(kBA).unread !== 0) throw new Error("unread not cleared");
});

await check("typing indicator", async () => {
  const t = waitFor(alice, (p) => p.event === "typing" && p.data.key === kAB && p.data.state === "composing");
  await bob.rpc("typing", { key: kBA, state: "composing" });
  await t;
});

await check("reply shows the quoted message", async () => {
  const got = waitFor(alice, (p) => p.event === "message" && p.data.key === kAB && p.data.message.text === "replying to you");
  const bobCopy = msgs(bob, kBA).find((m) => m.text === "hello bob 👋");
  await bob.rpc("send", { key: kBA, text: "replying to you", replyToId: bobCopy.id });
  const r = await got;
  if (r.data.message.replyTo?.text !== "hello bob 👋") throw new Error("replyTo=" + JSON.stringify(r.data.message.replyTo));
});

await check("reaction", async () => {
  const got = waitFor(alice, (p) => p.event === "message" && p.data.key === kAB && p.data.message.reactions?.["❤️"]?.includes(B));
  const bobCopy = msgs(bob, kBA).find((m) => m.text === "hello bob 👋");
  await bob.rpc("react", { key: kBA, msgId: bobCopy.id, emoji: "❤️" });
  await got;
});

await check("edit", async () => {
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === kBA && p.data.message.edited && p.data.message.text === "hello bob (edited)");
  await alice.rpc("edit", { key: kAB, msgId: lastAliceMsg.id, text: "hello bob (edited)" });
  await got;
});

await check("delete for everyone", async () => {
  const m = await alice.rpc("send", { key: kAB, text: "oops wrong chat" });
  await waitFor(bob, (p) => p.event === "message" && p.data.message.text === "oops wrong chat");
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === kBA && p.data.message.deleted);
  await alice.rpc("deleteForEveryone", { key: kAB, msgId: m.id });
  await got;
});

await check("someone else can't delete or edit your message", async () => {
  const mine = msgs(alice, kAB).find((m) => m.text === "hello bob (edited)");
  // bob forges a retraction of alice's message
  const x = bob.networks.xmpp;
  const { xml } = await import("@xmpp/client");
  const ref = msgs(bob, kBA).find((m) => m.text === "hello bob (edited)");
  await x.send(xml("message", { to: A, type: "chat", id: "forge1" }, xml("retract", { xmlns: "urn:xmpp:message-retract:1", id: ref.id })));
  await sleep(1200);
  if (msgs(alice, kAB).find((m) => m.id === mine.id)?.deleted) throw new Error("forged delete was accepted");
});

await check("photo (encrypted upload) arrives and downloads automatically", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === kBA && p.data.message.media?.kind === "image" && p.data.message.media.localUrl, 20000, "image download");
  await alice.rpc("send", { key: kAB, file: await upload(alice, "photo.png", png), text: "look at this" });
  const r = await got;
  const local = path.join(bob.store.mediaDir, decodeURIComponent(r.data.message.media.localUrl.slice(7)));
  if (!fs.readFileSync(local).equals(png)) throw new Error("downloaded bytes differ");
  await sleep(300);
  if (!msgs(bob, kBA).some((m) => m.text === "look at this")) throw new Error("caption missing");
});

await check("voice message", async () => {
  const audio = Buffer.alloc(2048, 7);
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === kBA && p.data.message.media?.kind === "voice", 15000);
  await alice.rpc("send", { key: kAB, file: { ...(await upload(alice, "voice-123.m4a", audio)), kind: "voice", duration: 3 } });
  await got;
});

await check("plain (unencrypted) chat still works when turned off", async () => {
  await alice.rpc("setChatFlags", { key: kAB, encrypt: false });
  const got = waitFor(bob, (p) => p.event === "message" && p.data.message.text === "plain text");
  await alice.rpc("send", { key: kAB, text: "plain text" });
  const r = await got;
  if (r.data.message.encrypted) throw new Error("should be plain");
  await alice.rpc("setChatFlags", { key: kAB, encrypt: null });
});

// ---- groups ----
const carolHub = await makeHub("carol");
await carolHub.rpc("newChat", { address: A, name: "Alice" });
await alice.rpc("newChat", { address: C, name: "Carol" });
await sleep(1000);
let groupKey;
await check("create a group; members are added automatically", async () => {
  const bobJoined = waitFor(bob, (p) => p.event === "chat" && p.data.isGroup && p.data.name === "Weekend trip", 20000, "bob joins");
  const g = await alice.rpc("createGroup", { name: "Weekend trip", members: [B, C] });
  groupKey = g.key;
  await bobJoined;
  await waitFor(alice, (p) => p.event === "roomInfo" && p.data.key === groupKey && p.data.participants.length >= 3, 15000, "3 participants").catch(async () => {
    const info = alice.roomInfo.get(groupKey);
    if (!info || info.participants.length < 3) throw new Error("participants: " + JSON.stringify(info?.participants));
  });
});

await check("group message is encrypted and reaches everyone", async () => {
  const toBob = waitFor(bob, (p) => p.event === "message" && p.data.key === groupKey && p.data.message.text === "who's driving?", 15000, "bob gets group msg");
  const toCarol = waitFor(carolHub, (p) => p.event === "message" && p.data.key === groupKey && p.data.message.text === "who's driving?", 15000, "carol gets group msg");
  const sentBack = waitFor(alice, (p) => p.event === "message" && p.data.key === groupKey && p.data.message.text === "who's driving?" && p.data.message.status === "sent" && p.data.message.stanzaId, 15000, "reflection");
  await alice.rpc("send", { key: groupKey, text: "who's driving?" });
  const [rb] = await Promise.all([toBob, toCarol, sentBack]);
  if (!rb.data.message.encrypted) throw new Error("group message not encrypted");
  if (rb.data.message.senderName !== "Alice") throw new Error("sender name " + rb.data.message.senderName);
});

await check("group reply + reaction", async () => {
  const q = msgs(bob, groupKey).find((m) => m.text === "who's driving?");
  const got = waitFor(alice, (p) => p.event === "message" && p.data.key === groupKey && p.data.message.text === "I can drive" && p.data.message.replyTo?.text === "who's driving?", 15000);
  await bob.rpc("send", { key: groupKey, text: "I can drive", replyToId: q.id });
  await got;
  const react = waitFor(bob, (p) => p.event === "message" && p.data.key === groupKey && Object.keys(p.data.message.reactions || {}).includes("👍"), 15000);
  const target = msgs(carolHub, groupKey).find((m) => m.text === "I can drive") || (await sleep(1000), msgs(carolHub, groupKey).find((m) => m.text === "I can drive"));
  await carolHub.rpc("react", { key: groupKey, msgId: target.id, emoji: "👍" });
  await react;
});

await check("group read receipts", async () => {
  const mine = msgs(alice, groupKey).find((m) => m.text === "who's driving?");
  const got = waitFor(alice, (p) => p.event === "message" && p.data.message.id === mine.id && (p.data.message.readBy || []).length >= 1, 10000);
  await bob.rpc("openChat", { key: groupKey });
  await got;
});

await check("@mention in a group reaches the person and is marked", async () => {
  const bobNick = bob.networks.xmpp.rooms.get(groupKey.split("|")[1])?.nick;
  const got = waitFor(bob, (p) => p.event === "message" && p.data.key === groupKey && p.data.message.mentionsMe, 15000, "mention");
  const text = `@${bobNick} can you bring snacks?`;
  await alice.rpc("send", { key: groupKey, text, mentions: [{ target: B, begin: 0, end: bobNick.length + 1 }] });
  await got;
});

await check("forward a message to another chat", async () => {
  const src = msgs(alice, kAB).find((m) => m.text === "plain text");
  const kAC = chatKey("xmpp", C);
  const got = waitFor(carolHub, (p) => p.event === "message" && p.data.message.text === "plain text", 15000, "forwarded");
  await alice.rpc("forward", { key: kAB, msgId: src.id, toKeys: [kAC] });
  await got;
  if (!msgs(alice, kAC).some((m) => m.forwarded)) throw new Error("not marked forwarded");
});

await check("star a message", async () => {
  const src = msgs(alice, kAB).find((m) => m.text === "plain text");
  await alice.rpc("star", { key: kAB, msgId: src.id, starred: true });
  const list = await alice.rpc("starred");
  if (!list.some((r) => r.message.id === src.id)) throw new Error("not in starred list");
});

await check("about text shows for contacts", async () => {
  const got = waitFor(bob, (p) => p.event === "presence" && p.data.key === kBA && p.data.status === "At the lake", 10000, "status");
  await alice.rpc("setStatusText", { text: "At the lake" });
  await got.catch((e) => { throw new Error(e.message + " " + JSON.stringify([...(bob.networks.xmpp.presence.get(A) || new Map())])); });
});

await check("message from a stranger is a message request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "um-dave-"));
  const dave = new Hub({ dataDir: dir, log: quiet });
  const name = "dave" + Date.now() % 1e6;
  await dave.networks.xmpp.register({ jid: `${name}@${DOMAIN}`, password: "longpassword1", service: SERVICE });
  await sleep(1500);
  const got = waitFor(alice, (p) => p.event === "chat" && p.data.id === `${name}@${DOMAIN}` && p.data.request, 10000, "request chat");
  const kDA = chatKey("xmpp", A);
  dave.store.upsertChat({ key: kDA, network: "xmpp", id: A, isGroup: false });
  await dave.rpc("send", { key: kDA, text: "hi, we met at the conference", encrypt: false });
  await got;
  await dave.stop();
});

// ---- offline delivery via archive ----
await check("offline: messages sent while you're away arrive when you come back", async () => {
  await carolHub.stop();
  await sleep(500);
  const kAC = chatKey("xmpp", C);
  await alice.rpc("send", { key: kAC, text: "are you there carol?" });
  await sleep(800);
  await carolHub.networks.xmpp.connect();
  await waitFor(carolHub, (p) => p.event === "message" && p.data.message.text === "are you there carol?", 20000, "catch-up");
});

await check("multi-device: alice on a 2nd device sees sent messages (carbons) and can read them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "um-alice2-"));
  const alice2 = new Hub({ dataDir: dir, log: quiet });
  await alice2.rpc("login", { network: "xmpp", jid: A, password: "pass123", service: SERVICE, resource: "second" });
  await waitFor(alice2, (p) => p.event === "syncing" && p.data.on === false, 20000).catch(() => {});
  await sleep(1500); // let device lists propagate
  const a1 = alice.networks.xmpp.omemo, a2 = alice2.networks.xmpp.omemo;
  if (!a1.devices.get(A)?.has(a2.deviceId)) throw new Error(`device 1 didn't learn about device 2 (knows ${[...(a1.devices.get(A) || [])]}, new ${a2.deviceId})`);
  if (process.env.UM_LOG) alice2.on("push", (p) => p.event === "message" && console.log("A2 push", JSON.stringify({e:p.data.message.encrypted,t:p.data.message.text,s:p.data.message.status})));
  const seen = waitFor(alice2, (p) => p.event === "message" && p.data.message.text === "from device one" && p.data.message.fromMe, 15000, "carbon");
  await alice.rpc("send", { key: kAB, text: "from device one" });
  const r = await seen;
  if (!r.data.message.encrypted) throw new Error("carbon copy not decryptable/encrypted");
  await alice2.stop();
});

console.log("\n" + results.filter((r) => r[0] === "PASS").length + "/" + results.length + " passed");
for (const r of results.filter((r) => r[0] === "FAIL")) console.log("  FAIL", r[1], "-", r[2]);
await alice.stop(); await bob.stop(); await carolHub.stop();
process.exit(results.some((r) => r[0] === "FAIL") ? 1 : 0);
