// SPDX-License-Identifier: AGPL-3.0-or-later
// Group call signaling (the mesh), without audio: three app cores in one group.
// The window's WebRTC part is stood in for by answering "makeOffer"/"remoteOffer" with fake SDP.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub, chatKey } from "../core/hub.js";
process.env.NODE_TLS_REJECT_UNAUTHORIZED ??= "0";
const SERVICE = process.env.UM_TEST_SERVICE || "xmpp://localhost:5222";
const D = process.env.UM_TEST_DOMAIN || "localhost";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(150); } return false; };
let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); cond ? pass++ : fail++; };
const make = async (u) => {
  const h = new Hub({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "um-gc-")), log: () => {} });
  await h.rpc("login", { network: "xmpp", jid: `${u}@${D}`, password: "pass123", service: SERVICE });
  await until(() => h.networks.xmpp.getStatus().state === "connected");
  return h;
};
const A = await make("alice"), B = await make("bob"), C = await make("carol");
const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:0\r\na=ice-ufrag:abcd\r\na=ice-pwd:abcdefghijklmnopqrstuvwx\r\na=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF\r\na=setup:actpass\r\na=sendrecv\r\na=rtcp-mux\r\na=rtpmap:111 opus/48000/2\r\n";
const calls = new Map(); // hub -> Map(sid -> last call event)
for (const h of [A, B, C]) {
  const m = new Map(); calls.set(h, m);
  h.on("push", ({ event, data }) => {
    if (event === "call") m.set(data.sid, data);
    if (event === "callSignal" && data.type === "makeOffer") h.rpc("callOffer", { sid: data.sid, sdp: SDP }).catch(() => {});
    if (event === "callSignal" && data.type === "remoteOffer") h.rpc("callAnswer", { sid: data.sid, sdp: SDP.replace("actpass", "active") }).then(() => h.rpc("callConnected", { sid: data.sid })).catch((e) => console.log("answer", e.message));
    if (event === "callSignal" && data.type === "remoteAnswer") h.rpc("callConnected", { sid: data.sid }).catch(() => {});
  });
}
const live = (h) => [...calls.get(h).values()].filter((c) => c.state !== "ended");
for (const [h, others] of [[A, [`bob@${D}`, `carol@${D}`]], [B, [`alice@${D}`, `carol@${D}`]], [C, [`alice@${D}`, `bob@${D}`]]]) for (const o of others) await h.rpc("newChat", { address: o });
await sleep(1500);
const g = await A.rpc("createGroup", { name: "Call test", members: [`bob@${D}`, `carol@${D}`] });
check("group ready with everyone in it", await until(() => (A.networks.xmpp.rooms.get(g.key.split("|")[1])?.occupants.size || 0) >= 3, 20000));
const r = await A.rpc("callStart", { key: g.key, video: false });
check("starting a call in a group rings both", !!r.group && await until(() => live(B).some((c) => c.state === "ringing" && c.group?.id === r.group) && live(C).some((c) => c.state === "ringing" && c.group?.id === r.group)));
const bRing = live(B).find((c) => c.group?.id === r.group);
check("the ring names the group", bRing?.groupName === "Call test" && bRing.groupKey === g.key);
await B.rpc("groupCallAccept", { group: r.group });
check("bob joins: alice and bob connected", await until(() => live(A).some((c) => c.peer === `bob@${D}` && c.state === "connected") && live(B).some((c) => c.peer === `alice@${D}` && c.state === "connected")));
await C.rpc("groupCallAccept", { group: r.group });
check("carol joins and also connects to bob by herself", await until(() => live(C).filter((c) => c.state === "connected").length === 2 && live(B).filter((c) => c.state === "connected").length === 2, 20000));
check("everyone has exactly two legs, no doubles", live(A).length === 2 && live(B).length === 2 && live(C).length === 2);
await A.rpc("groupCallHangup", { group: r.group });
check("alice leaves; bob and carol stay connected", await until(() => live(A).length === 0) && live(B).length === 1 && live(C).length === 1 && live(B)[0].peer === `carol@${D}`);
await B.rpc("groupCallHangup", { group: r.group });
check("call ends for everyone", await until(() => live(B).length === 0 && live(C).length === 0));
await sleep(500);
const log = A.store.messages(g.key).find((m) => m.call);
check("one call entry in the group chat", A.store.messages(g.key).filter((m) => m.call).length === 1 && /Group voice call/.test(log?.text || ""));
const one = await A.rpc("callStart", { key: chatKey("xmpp", `bob@${D}`), video: false });
check("1:1 calls still work", !!one.sid && await until(() => live(B).some((c) => c.sid === one.sid && c.state === "ringing" && !c.group)));
await A.rpc("callHangup", { sid: one.sid });
await A.stop(); await B.stop(); await C.stop();
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
