// SPDX-License-Identifier: AGPL-3.0-or-later
// OMEMO 2 and mixed OMEMO 0.3/2. Needs the local Prosody (alice, bob, carol / pass123).
// Carol runs in a second process that only knows OMEMO 0.3, like Conversations today.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
process.env.NODE_TLS_REJECT_UNAUTHORIZED ??= "0";
const SERVICE = process.env.UM_TEST_SERVICE || "xmpp://localhost:5222";
const D = process.env.UM_TEST_DOMAIN || "localhost";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(150); } return false; };

if (process.argv[2] === "child") {
  // ---- carol, OMEMO 0.3 only ----
  const { Hub, chatKey } = await import("../core/hub.js");
  const h = new Hub({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "um-o3-")), log: () => {} });
  await h.rpc("login", { network: "xmpp", jid: `carol@${D}`, password: "pass123", service: SERVICE });
  await until(() => h.networks.xmpp.omemo?.deviceId && h.networks.xmpp.getStatus().state === "connected");
  await h.rpc("newChat", { address: `alice@${D}`, name: "Alice" });
  const k = chatKey("xmpp", `alice@${D}`);
  process.stdout.write("READY\n");
  const got = await until(() => h.store.messages(k).some((m) => m.text === "hello carol" && m.encrypted), 20000);
  process.stdout.write(got ? "GOT\n" : "MISSED\n");
  await h.rpc("send", { key: k, text: "hi from 0.3" });
  await sleep(3000);
  await h.stop();
  process.exit(0);
}

const { Hub, chatKey } = await import("../core/hub.js");
let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); cond ? pass++ : fail++; };
const make = async (user) => {
  const h = new Hub({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "um-o2-")), log: () => {} });
  await h.rpc("login", { network: "xmpp", jid: `${user}@${D}`, password: "pass123", service: SERVICE });
  await until(() => h.networks.xmpp.omemo?.deviceId && h.networks.xmpp.getStatus().state === "connected");
  await sleep(1500);
  return h;
};
const alice = await make("alice");
const bob = await make("bob");
const sent = [];
alice.networks.xmpp.xmpp.on("send", (el) => { if (el.name === "message") sent.push(el); });
await alice.rpc("newChat", { address: `bob@${D}`, name: "Bob" });
await bob.rpc("newChat", { address: `alice@${D}`, name: "Alice" });
await sleep(1500);

const devs = await alice.networks.xmpp.omemo.fetchDevices(`bob@${D}`, true);
check("bob's OMEMO 2 device list is published", alice.networks.xmpp.omemo.devices2.get(`bob@${D}`)?.has(bob.networks.xmpp.omemo.deviceId) && devs.size > 0);
const r = await alice.rpc("send", { key: chatKey("xmpp", `bob@${D}`), text: "over OMEMO 2 ✓ & <tags>" });
await sleep(500);
const st = sent.find((m) => m.attrs.id === r.id || m.getChild("origin-id", "urn:xmpp:sid:0")?.attrs.id === r.id);
const e2 = st?.getChild("encrypted", "urn:xmpp:omemo:2");
check("message carries an OMEMO 2 element addressed to bob's device", !!e2?.getChild("header")?.getChildren("keys").some((ks) => ks.attrs.jid === `bob@${D}` && ks.getChildren("key").some((k) => +k.attrs.rid === bob.networks.xmpp.omemo.deviceId)));
check("no plain text of it on the wire", !String(st).includes("over OMEMO 2"));
const kBA = chatKey("xmpp", `alice@${D}`);
check("bob reads it, special characters intact", await until(() => bob.store.messages(kBA).some((m) => m.text === "over OMEMO 2 ✓ & <tags>" && m.encrypted)));
await bob.rpc("send", { key: kBA, text: "reply over OMEMO 2" });
check("bob's reply decrypts for alice", await until(() => alice.store.messages(chatKey("xmpp", `bob@${D}`)).some((m) => m.text === "reply over OMEMO 2" && m.encrypted)));
const info = (await alice.rpc("chatInfo", { key: chatKey("xmpp", `bob@${D}`) })).encryption;
const bd = info.devices.find((d) => d.deviceId === bob.networks.xmpp.omemo.deviceId);
check("info shows bob's device as OMEMO 2 with a fingerprint", bd?.version === "OMEMO 2" && /^[0-9a-f]{8}( [0-9a-f]{8}){7}$/.test(bd.fingerprint || ""));
check("same fingerprint as bob sees for himself", bd?.fingerprint === bob.networks.xmpp.omemo.ownFingerprint());

// ---- mixed: carol only knows 0.3 ----
const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "child"], { env: { ...process.env, UM_OMEMO2: "0" }, stdio: ["ignore", "pipe", "inherit"] });
let out = "";
child.stdout.on("data", (d) => { out += d; });
check("0.3-only app starts", await until(() => out.includes("READY"), 30000));
await alice.rpc("newChat", { address: `carol@${D}`, name: "Carol" });
await sleep(1500);
const kAC = chatKey("xmpp", `carol@${D}`);
const r2 = await alice.rpc("send", { key: kAC, text: "hello carol" });
await sleep(500);
const st2 = sent.find((m) => m.attrs.id === r2.id || m.getChild("origin-id", "urn:xmpp:sid:0")?.attrs.id === r2.id);
check("message to a 0.3-only contact carries the 0.3 element", !!st2?.getChild("encrypted", "eu.siacs.conversations.axolotl"));
check("0.3-only app decrypts it", await until(() => out.includes("GOT") || out.includes("MISSED"), 25000) && out.includes("GOT"));
check("its 0.3 reply decrypts here", await until(() => alice.store.messages(kAC).some((m) => m.text === "hi from 0.3" && m.encrypted), 15000));
await new Promise((r) => child.on("exit", r));
await alice.stop(); await bob.stop();
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
