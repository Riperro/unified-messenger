// SPDX-License-Identifier: AGPL-3.0-or-later
// OMEMO end-to-end encryption, both versions:
//  - 0.3 (eu.siacs.conversations.axolotl): what Conversations, Monal, Siskin,
//    Converse and most apps speak today.
//  - OMEMO 2 (urn:xmpp:omemo:2): the current standard (Dino, Gajim, Kaidan…).
// The Double Ratchet itself comes from libomemo.js; this file builds and reads
// the XMPP side: device lists, bundles and the <encrypted/> elements.
// Each device of a contact gets the newest version it advertises, so a
// message can carry both elements; every device finds its key in exactly one.
// Both versions share one identity key and one device id, so a device has one
// fingerprint to compare.
import crypto from "node:crypto";
import "./guard.js"; // must come before libomemo.js
import xml, { Parser } from "@xmpp/xml";
import { InMemoryStore, KeyHelper, OMEMOAddress, SessionBuilder, SessionCipher, curvePubKeyToEd25519PubKey, ed25519PubKeyToCurvePubKey } from "libomemo.js";
import { b64, binstr, debounce, packBinary, unpackBinary, toArrayBuffer } from "./util.js";

export const NS_OMEMO = "eu.siacs.conversations.axolotl";
export const NODE_DEVICES = NS_OMEMO + ".devicelist";
export const NODE_BUNDLES = NS_OMEMO + ".bundles:";
export const NS_OMEMO2 = "urn:xmpp:omemo:2";
export const NODE_DEVICES2 = NS_OMEMO2 + ":devices";
export const NODE_BUNDLES2 = NS_OMEMO2 + ":bundles";
const NS_SCE = "urn:xmpp:sce:1";
const NS_PUBSUB = "http://jabber.org/protocol/pubsub";
const V = NS_OMEMO;
const V2 = NS_OMEMO2;
const PREKEY_COUNT = 100;
// Set UM_OMEMO2=0 to act like an app that only knows 0.3 (used by the tests).
const OMEMO2_ON = process.env.UM_OMEMO2 !== "0";

class PersistentStore extends InMemoryStore {
  constructor(load, save, trustOf) {
    super();
    this.store = unpackBinary(load() || {});
    this._save = debounce(() => save(packBinary(this.store)), 250);
    this.trustOf = trustOf;
  }
  put(k, v) { super.put(k, v); this._save(); }
  remove(k) { super.remove(k); this._save(); }
  flush() { this._save.flush(); }
  // Blind trust before verification: a new key is accepted (and shown as
  // unverified) unless the user explicitly distrusted that device.
  isTrustedIdentity(address) {
    return (this.trustOf ? this.trustOf(address) : this.get("trust:" + address)) !== "untrusted";
  }
}

// OMEMO 2 payload: HKDF(key) -> 32 enc key, 32 auth key, 16 IV; AES-256-CBC + truncated HMAC.
function payloadKeys(key) {
  const okm = Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(32), "OMEMO Payload", 80));
  return { enc: okm.subarray(0, 32), auth: okm.subarray(32, 64), iv: okm.subarray(64, 80) };
}
const xmlEscape = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** XEP-0420 envelope around the message text. */
export function sceEnvelope(text, { from, to }) {
  const rpad = crypto.randomBytes(1 + crypto.randomInt(200)).toString("base64").replace(/=+$/, "");
  return `<envelope xmlns="${NS_SCE}"><content><body xmlns="jabber:client">${xmlEscape(text)}</body></content><rpad>${rpad}</rpad>` +
    (from ? `<from jid="${xmlEscape(from)}"/>` : "") + (to ? `<to jid="${xmlEscape(to)}"/>` : "") + `<time stamp="${new Date().toISOString()}"/></envelope>`;
}

export class Omemo {
  constructor({ xmpp, ownJid, store, accountKey, log = () => {} }) {
    this.xmpp = xmpp;
    this.own = ownJid; // bare
    this.log = log;
    const file = `omemo-${accountKey}.json`;
    this.ps = new PersistentStore(() => store.readBlob(file, null), (v) => store.writeBlob(file, v));
    const file2 = `omemo2-${accountKey}.json`;
    this.ps2 = new PersistentStore(() => store.readBlob(file2, null), (v) => store.writeBlob(file2, v), (addr) => this.ps.get("trust:" + addr));
    this.devices = new Map(); // bare jid -> Set<number>, OMEMO 0.3
    this.devices2 = new Map(); // bare jid -> Set<number>, OMEMO 2
    this.republish = debounce(() => this.publishBundle().catch((e) => this.log("bundle publish failed", e.message)), 1500);
    this.republish2 = debounce(() => this.publishBundle2().catch((e) => this.log("omemo2 bundle publish failed", e.message)), 1500);
  }

  get deviceId() { return this.ps.get("deviceId"); }
  get v2() { return OMEMO2_ON; }

  async init() {
    if (!this.ps.get("identityKey")) {
      const identity = await KeyHelper.generateIdentityKeyPair();
      const deviceId = 1 + crypto.randomInt(0x7ffffffe);
      this.ps.put("identityKey", identity);
      this.ps.put("registrationId", deviceId);
      this.ps.put("deviceId", deviceId);
      const spk = await KeyHelper.generateSignedPreKey(identity, 1, V);
      this.ps.storeSignedPreKey(spk.keyId, spk.keyPair);
      this.ps.put("signedPreKeyMeta", { keyId: spk.keyId, signature: spk.signature });
      await this.makePreKeys(this.ps);
      this.ps.flush();
    }
    if (OMEMO2_ON && !this.ps2.get("identityKey")) {
      // Same identity and device id as 0.3; its own signed prekey, prekeys and sessions.
      this.ps2.put("identityKey", this.ps.get("identityKey"));
      this.ps2.put("registrationId", this.deviceId);
      this.ps2.put("deviceId", this.deviceId);
      const spk = await KeyHelper.generateSignedPreKey(this.ps.get("identityKey"), 1, V2);
      this.ps2.storeSignedPreKey(spk.keyId, spk.keyPair);
      this.ps2.put("signedPreKeyMeta", { keyId: spk.keyId, signature: spk.signature });
      await this.makePreKeys(this.ps2);
      this.ps2.flush();
    }
    for (const [jid, ids] of Object.entries(this.ps.get("deviceLists", {}))) this.devices.set(jid, new Set(ids));
    for (const [jid, ids] of Object.entries(this.ps2.get("deviceLists", {}))) this.devices2.set(jid, new Set(ids));
  }

  async makePreKeys(ps) {
    const ids = [];
    for (let i = 1; i <= PREKEY_COUNT; i++) {
      const pk = await KeyHelper.generatePreKey(i);
      ps.storePreKey(pk.keyId, pk.keyPair);
      ids.push(pk.keyId);
    }
    ps.put("preKeyIds", ids);
    ps.put("nextPreKeyId", PREKEY_COUNT + 1);
  }

  saveDeviceLists() {
    for (const [map, ps] of [[this.devices, this.ps], [this.devices2, this.ps2]]) {
      const o = {};
      for (const [j, s] of map) o[j] = [...s];
      ps.put("deviceLists", o);
    }
  }

  fingerprintOf(identityKey) {
    const b = Buffer.from(new Uint8Array(identityKey));
    return (b.length === 33 ? b.subarray(1) : b).toString("hex").match(/.{8}/g).join(" ");
  }
  ownFingerprint() { return this.fingerprintOf(this.ps.getIdentityKeyPair().pubKey); }

  // ---- PEP ----
  async pubsubGet(jid, node, itemId) {
    const to = jid === this.own ? undefined : jid;
    const items = itemId ? xml("items", { node }, xml("item", { id: String(itemId) })) : xml("items", { node, max_items: "1" });
    const res = await this.xmpp.iqCaller.request(xml("iq", { type: "get", to }, xml("pubsub", { xmlns: NS_PUBSUB }, items)), 15000);
    return res.getChild("pubsub", NS_PUBSUB)?.getChild("items")?.getChild("item") || null;
  }

  async publish(node, payload, { id = "current", maxItems } = {}) {
    const fields = [
      xml("field", { var: "FORM_TYPE", type: "hidden" }, xml("value", {}, NS_PUBSUB + "#publish-options")),
      xml("field", { var: "pubsub#access_model" }, xml("value", {}, "open")),
    ];
    if (maxItems) fields.push(xml("field", { var: "pubsub#max_items" }, xml("value", {}, maxItems)));
    const opts = xml("publish-options", {}, xml("x", { xmlns: "jabber:x:data", type: "submit" }, ...fields));
    const iq = (withOpts) => xml("iq", { type: "set" }, xml("pubsub", { xmlns: NS_PUBSUB }, xml("publish", { node }, xml("item", { id }, payload)), withOpts ? opts : null));
    try {
      await this.xmpp.iqCaller.request(iq(true), 15000);
    } catch (e) {
      // Some servers reject publish-options when the node exists with other
      // settings; retry without them.
      this.log("publish with options failed, retrying plain", e.message);
      await this.xmpp.iqCaller.request(iq(false), 15000);
    }
  }

  parseDeviceList(itemEl, version = V) {
    const list = version === V2 ? itemEl?.getChild("devices", V2) : itemEl?.getChild("list", V);
    if (!list) return [];
    return list.getChildren("device").map((d) => Number(d.attrs.id)).filter((n) => Number.isInteger(n) && n > 0);
  }

  onDeviceListNotification(fromBare, itemEl, version = V) {
    if (version === V2 && !OMEMO2_ON) return;
    const ids = this.parseDeviceList(itemEl, version);
    (version === V2 ? this.devices2 : this.devices).set(fromBare, new Set(ids));
    this.saveDeviceLists();
    if (fromBare === this.own && !ids.includes(this.deviceId)) {
      // Another client of ours overwrote the list without us; put ourselves back.
      (version === V2 ? this.publishDeviceList2() : this.publishDeviceList()).catch(() => {});
    }
  }

  /** All OMEMO devices of `jid` (both versions). */
  async fetchDevices(jid, force = false) {
    const one = async (map, node, version) => {
      if (!force && map.has(jid)) return;
      try { map.set(jid, new Set(this.parseDeviceList(await this.pubsubGet(jid, node), version))); }
      catch { map.set(jid, new Set()); }
    };
    await Promise.all([one(this.devices, NODE_DEVICES, V), OMEMO2_ON ? one(this.devices2, NODE_DEVICES2, V2) : null]);
    this.saveDeviceLists();
    return new Set([...(this.devices.get(jid) || []), ...(this.devices2.get(jid) || [])]);
  }

  versionOf(jid, id) { return OMEMO2_ON && this.devices2.get(jid)?.has(id) ? V2 : V; }

  async publishDeviceList() {
    await this.fetchDevices(this.own, true);
    const current = this.devices.get(this.own);
    current.add(this.deviceId);
    this.saveDeviceLists();
    await this.publish(NODE_DEVICES, xml("list", { xmlns: V }, [...current].map((id) => xml("device", { id: String(id) }))));
  }

  async publishDeviceList2() {
    const current = this.devices2.get(this.own) || new Set();
    current.add(this.deviceId);
    this.devices2.set(this.own, current);
    this.saveDeviceLists();
    await this.publish(NODE_DEVICES2, xml("devices", { xmlns: V2 }, [...current].map((id) => xml("device", { id: String(id), ...(id === this.deviceId ? { label: "Unified Messenger" } : {}) }))));
  }

  async publishBundle() {
    const ik = this.ps.getIdentityKeyPair();
    const meta = this.ps.get("signedPreKeyMeta");
    const spk = this.ps.loadSignedPreKey(meta.keyId);
    const preKeys = [];
    for (const id of this.ps.get("preKeyIds", [])) {
      const k = await this.ps.loadPreKey(id);
      if (k) preKeys.push(xml("preKeyPublic", { preKeyId: String(id) }, b64.enc(k.keyPair.pubKey)));
    }
    const bundle = xml("bundle", { xmlns: V },
      xml("signedPreKeyPublic", { signedPreKeyId: String(meta.keyId) }, b64.enc(spk.keyPair.pubKey)),
      xml("signedPreKeySignature", {}, b64.enc(meta.signature)),
      xml("identityKey", {}, b64.enc(ik.pubKey)),
      xml("prekeys", {}, preKeys));
    await this.publish(NODE_BUNDLES + this.deviceId, bundle);
  }

  async publishBundle2() {
    const raw = (k) => b64.enc(new Uint8Array(k).byteLength === 33 ? new Uint8Array(k).slice(1).buffer : k);
    const ik = await curvePubKeyToEd25519PubKey(this.ps2.getIdentityKeyPair().pubKey);
    const meta = this.ps2.get("signedPreKeyMeta");
    const spk = this.ps2.loadSignedPreKey(meta.keyId);
    const preKeys = [];
    for (const id of this.ps2.get("preKeyIds", [])) {
      const k = await this.ps2.loadPreKey(id);
      if (k) preKeys.push(xml("pk", { id: String(id) }, raw(k.keyPair.pubKey)));
    }
    const bundle = xml("bundle", { xmlns: V2 },
      xml("spk", { id: String(meta.keyId) }, raw(spk.keyPair.pubKey)),
      xml("spks", {}, b64.enc(meta.signature)),
      xml("ik", {}, b64.enc(ik)),
      xml("prekeys", {}, preKeys));
    await this.publish(NODE_BUNDLES2, bundle, { id: String(this.deviceId), maxItems: "max" });
  }

  async publishOwn() {
    await this.publishDeviceList();
    await this.publishBundle();
    if (OMEMO2_ON) {
      await this.fetchDevices(this.own, true);
      await this.publishDeviceList2().catch((e) => this.log("omemo2 device list", e.message));
      await this.publishBundle2().catch((e) => this.log("omemo2 bundle", e.message));
    }
  }

  async replenishPreKeys(version = V) {
    const ps = version === V2 ? this.ps2 : this.ps;
    let ids = [];
    for (const id of ps.get("preKeyIds", [])) if (await ps.loadPreKey(id)) ids.push(id);
    let next = ps.get("nextPreKeyId", PREKEY_COUNT + 1);
    while (ids.length < PREKEY_COUNT) {
      const pk = await KeyHelper.generatePreKey(next);
      ps.storePreKey(pk.keyId, pk.keyPair);
      ids.push(next++);
    }
    ps.put("preKeyIds", ids);
    ps.put("nextPreKeyId", next);
    (version === V2 ? this.republish2 : this.republish)();
  }

  async fetchBundle(jid, deviceId) {
    const item = await this.pubsubGet(jid, NODE_BUNDLES + deviceId);
    const bundle = item?.getChild("bundle", V);
    if (!bundle) throw new Error(`no bundle for ${jid}/${deviceId}`);
    const spkEl = bundle.getChild("signedPreKeyPublic");
    const preKeys = bundle.getChild("prekeys")?.getChildren("preKeyPublic") || [];
    if (!preKeys.length) throw new Error("bundle has no prekeys");
    const pk = preKeys[crypto.randomInt(preKeys.length)];
    return {
      registrationId: deviceId,
      identityKey: b64.decAB(bundle.getChildText("identityKey")),
      signedPreKey: {
        keyId: Number(spkEl.attrs.signedPreKeyId),
        publicKey: b64.decAB(spkEl.text()),
        signature: b64.decAB(bundle.getChildText("signedPreKeySignature")),
      },
      preKey: { keyId: Number(pk.attrs.preKeyId), publicKey: b64.decAB(pk.text()) },
    };
  }

  async fetchBundle2(jid, deviceId) {
    const item = await this.pubsubGet(jid, NODE_BUNDLES2, deviceId);
    const bundle = item?.getChild("bundle", V2);
    if (!bundle) throw new Error(`no OMEMO 2 bundle for ${jid}/${deviceId}`);
    const spkEl = bundle.getChild("spk");
    const preKeys = bundle.getChild("prekeys")?.getChildren("pk") || [];
    if (!preKeys.length) throw new Error("bundle has no prekeys");
    const pk = preKeys[crypto.randomInt(preKeys.length)];
    return {
      registrationId: deviceId,
      identityKey: b64.decAB(bundle.getChildText("ik")),
      signedPreKey: { keyId: Number(spkEl.attrs.id), publicKey: b64.decAB(spkEl.text()), signature: b64.decAB(bundle.getChildText("spks")) },
      preKey: { keyId: Number(pk.attrs.id), publicKey: b64.decAB(pk.text()) },
    };
  }

  address(jid, id) { return new OMEMOAddress(jid, id); }

  async ensureSession(jid, id, version = V) {
    const ps = version === V2 ? this.ps2 : this.ps;
    const addr = this.address(jid, id);
    const cipher = new SessionCipher(ps, addr, version);
    if (await cipher.hasOpenSession()) return cipher;
    const bundle = version === V2 ? await this.fetchBundle2(jid, id) : await this.fetchBundle(jid, id);
    await new SessionBuilder(ps, addr, version).processPreKey(bundle);
    return new SessionCipher(ps, addr, version);
  }

  trustOf(jid, id) { return this.ps.get(`trust:${jid}.${id}`, "unverified"); }
  setTrust(jid, id, trust) { this.ps.put(`trust:${jid}.${id}`, trust); }

  async deviceInfo(jid) {
    const ids = await this.fetchDevices(jid);
    const out = [];
    for (const id of ids) {
      if (jid === this.own && id === this.deviceId) continue;
      const version = this.versionOf(jid, id);
      let key = this.ps.loadIdentityKey(`${jid}.${id}`);
      if (!key && version === V2) {
        const ed = this.ps2.loadIdentityKey(`${jid}.${id}`);
        if (ed) key = await ed25519PubKeyToCurvePubKey(ed).catch(() => null); // show the same form as 0.3
      }
      out.push({ jid, deviceId: id, fingerprint: key ? this.fingerprintOf(key) : null, trust: this.trustOf(jid, id), version: version === V2 ? "OMEMO 2" : "OMEMO" });
    }
    return out;
  }

  /** True if every recipient has at least one OMEMO device. */
  async canEncryptTo(jids) {
    for (const j of jids) {
      const d = await this.fetchDevices(j);
      if (!d.size) return false;
    }
    return true;
  }

  /**
   * Encrypt `plaintext` for every device of every recipient plus our own other
   * devices. Returns the <encrypted/> elements to add (one per version in use).
   * `to` is the chat's address (contact or group), for the OMEMO 2 envelope.
   */
  async encrypt(recipients, plaintext, { to } = {}) {
    const targets = [];
    for (const j of new Set([...recipients, this.own])) {
      const ids = await this.fetchDevices(j, j !== this.own && !(this.devices.get(j)?.size || this.devices2.get(j)?.size));
      for (const id of ids) {
        if (j === this.own && id === this.deviceId) continue;
        if (this.trustOf(j, id) === "untrusted") continue;
        targets.push([j, id, this.versionOf(j, id)]);
      }
    }
    const theirs = targets.filter(([j]) => j !== this.own);
    if (!theirs.length && recipients.some((r) => r !== this.own)) throw new Error("the contact has no OMEMO devices");
    const out = [];
    let got = 0, gotTheirs = 0;

    // ---- 0.3 ----
    const t3 = targets.filter((t) => t[2] === V);
    if (t3.length || !OMEMO2_ON) {
      const key = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-128-gcm", key, iv);
      const payload = Buffer.concat([c.update(Buffer.from(plaintext, "utf8")), c.final()]);
      const keyAndTag = toArrayBuffer(Buffer.concat([key, c.getAuthTag()]));
      const keys = [];
      for (const [j, id] of t3) {
        try {
          const res = await (await this.ensureSession(j, id, V)).encrypt(keyAndTag);
          keys.push(xml("key", { rid: String(id), ...(res.type === 3 ? { prekey: "true" } : {}) }, b64.enc(binstr.toBuf(res.body))));
          got++; if (j !== this.own) gotTheirs++;
        } catch (e) { this.log(`omemo: skipping ${j}/${id}: ${e.message}`); }
      }
      if (keys.length) out.push(xml("encrypted", { xmlns: V }, xml("header", { sid: String(this.deviceId) }, ...keys, xml("iv", {}, b64.enc(iv))), xml("payload", {}, b64.enc(payload))));
    }

    // ---- OMEMO 2 ----
    const t2 = targets.filter((t) => t[2] === V2);
    if (t2.length) {
      const key = crypto.randomBytes(32);
      const k = payloadKeys(key);
      const c = crypto.createCipheriv("aes-256-cbc", k.enc, k.iv);
      const env = Buffer.from(sceEnvelope(plaintext, { from: this.own, to }), "utf8");
      const ct = Buffer.concat([c.update(env), c.final()]);
      const mac = crypto.createHmac("sha256", k.auth).update(ct).digest().subarray(0, 16);
      const keyMac = toArrayBuffer(Buffer.concat([key, mac]));
      const byJid = new Map();
      for (const [j, id] of t2) {
        try {
          const res = await (await this.ensureSession(j, id, V2)).encrypt(keyMac);
          if (!byJid.has(j)) byJid.set(j, []);
          byJid.get(j).push(xml("key", { rid: String(id), ...(res.kex ? { kex: "true" } : {}) }, b64.enc(binstr.toBuf(res.body))));
          got++; if (j !== this.own) gotTheirs++;
        } catch (e) { this.log(`omemo2: skipping ${j}/${id}: ${e.message}`); }
      }
      if (byJid.size) out.push(xml("encrypted", { xmlns: V2 }, xml("header", { sid: String(this.deviceId) }, ...[...byJid].map(([j, keys]) => xml("keys", { jid: j }, ...keys))), xml("payload", {}, b64.enc(ct))));
    }
    if (!got || (theirs.length && !gotTheirs)) throw new Error("could not encrypt for any device");
    return out;
  }

  /** The element addressed to this device, if any: OMEMO 2 first, then 0.3. */
  pick(stanza) {
    const e2 = OMEMO2_ON ? stanza.getChild("encrypted", V2) : null;
    if (e2) {
      const mine = e2.getChild("header")?.getChildren("keys").some((ks) => ks.attrs.jid === this.own && ks.getChildren("key").some((k) => Number(k.attrs.rid) === this.deviceId));
      if (mine) return e2;
    }
    return stanza.getChild("encrypted", V) || e2;
  }

  /**
   * Decrypt an <encrypted/> element (either version) from `fromBare`. Returns
   * { text, sid, trust } or null when the message has no key for this device
   * (e.g. it was meant for our other devices only).
   */
  async decrypt(fromBare, enc) {
    if (enc.attrs.xmlns === V2) return this.decrypt2(fromBare, enc);
    const header = enc.getChild("header");
    if (!header) throw new Error("bad omemo header");
    const sid = Number(header.attrs.sid);
    const keyEl = header.getChildren("key").find((k) => Number(k.attrs.rid) === this.deviceId);
    if (!keyEl) return null;
    const cipher = new SessionCipher(this.ps, this.address(fromBare, sid), V);
    const raw = b64.decAB(keyEl.text());
    const isPreKey = keyEl.attrs.prekey === "true" || keyEl.attrs.prekey === "1";
    const res = isPreKey ? await cipher.decryptPreKeyWhisperMessage(raw, "binary") : await cipher.decryptWhisperMessage(raw, "binary");
    if (isPreKey) this.replenishPreKeys(V).catch(() => {});
    const kt = Buffer.from(new Uint8Array(res.plaintext));
    const key = kt.subarray(0, 16);
    let tag = kt.subarray(16, 32);
    const iv = b64.dec(header.getChildText("iv"));
    const payloadText = enc.getChildText("payload");
    this.noteDevice(fromBare, sid, V);
    if (!payloadText) return { text: null, sid, trust: this.trustOf(fromBare, sid) }; // key transport only
    let payload = b64.dec(payloadText);
    if (tag.length < 16) {
      // Very old clients appended the tag to the payload instead.
      tag = payload.subarray(payload.length - 16);
      payload = payload.subarray(0, payload.length - 16);
    }
    const d = crypto.createDecipheriv("aes-128-gcm", key, iv);
    d.setAuthTag(tag);
    const text = Buffer.concat([d.update(payload), d.final()]).toString("utf8");
    return { text, sid, trust: this.trustOf(fromBare, sid) };
  }

  async decrypt2(fromBare, enc) {
    const header = enc.getChild("header");
    if (!header) throw new Error("bad omemo header");
    const sid = Number(header.attrs.sid);
    const keyEl = header.getChildren("keys").filter((ks) => ks.attrs.jid === this.own).flatMap((ks) => ks.getChildren("key")).find((k) => Number(k.attrs.rid) === this.deviceId);
    if (!keyEl) return null;
    const cipher = new SessionCipher(this.ps2, this.address(fromBare, sid), V2);
    const raw = b64.decAB(keyEl.text());
    const kex = keyEl.attrs.kex === "true" || keyEl.attrs.kex === "1";
    const res = kex ? await cipher.decryptPreKeyWhisperMessage(raw, "binary") : await cipher.decryptWhisperMessage(raw, "binary");
    if (kex) this.replenishPreKeys(V2).catch(() => {});
    this.noteDevice(fromBare, sid, V2);
    const payloadText = enc.getChildText("payload");
    if (!payloadText) return { text: null, sid, trust: this.trustOf(fromBare, sid) }; // empty OMEMO message (session repair / heartbeat)
    const km = Buffer.from(new Uint8Array(res.plaintext));
    const k = payloadKeys(km.subarray(0, 32));
    const ct = b64.dec(payloadText);
    const mac = crypto.createHmac("sha256", k.auth).update(ct).digest().subarray(0, 16);
    if (!crypto.timingSafeEqual(mac, km.subarray(32, 48))) throw new Error("OMEMO 2 payload failed its check");
    const d = crypto.createDecipheriv("aes-256-cbc", k.enc, k.iv);
    const env = Buffer.concat([d.update(ct), d.final()]).toString("utf8");
    return { text: envelopeBody(env, fromBare), sid, trust: this.trustOf(fromBare, sid) };
  }

  noteDevice(jid, sid, version) {
    const map = version === V2 ? this.devices2 : this.devices;
    const known = map.get(jid) || new Set();
    if (!known.has(sid)) {
      known.add(sid);
      map.set(jid, known);
      this.saveDeviceLists();
    }
  }
}

/** Pull the message text out of an SCE envelope, checking who it says it's from. */
function envelopeBody(envXml, fromBare) {
  // The streaming parser hands over first-level children whole, so wrap it.
  const p = new Parser();
  let env = null, err = null;
  p.on("element", (el) => { if (el.name === "envelope") env = el; });
  p.on("error", (e) => { err = e; });
  p.write("<w>" + envXml + "</w>");
  if (err || !env || env.attrs.xmlns !== NS_SCE) throw new Error("OMEMO 2 envelope can't be read");
  const from = env.getChild("from")?.attrs.jid;
  if (from && from.split("/")[0].toLowerCase() !== String(fromBare).toLowerCase()) throw new Error("OMEMO 2 envelope names another sender");
  const content = env.getChild("content");
  const body = content?.getChild("body");
  return body ? body.getText() : null;
}

// ---- aesgcm:// file encryption (what Conversations and Monal use for OMEMO files) ----
export function encryptFile(buf) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(buf), c.final(), c.getAuthTag()]);
  return { data, fragment: iv.toString("hex") + key.toString("hex") };
}

export function decryptFile(buf, fragment) {
  const hex = fragment.replace(/^#/, "");
  const ivLen = hex.length === 88 ? 12 : 16; // 12-byte (current) or 16-byte (legacy) IV
  const iv = Buffer.from(hex.slice(0, ivLen * 2), "hex");
  const key = Buffer.from(hex.slice(ivLen * 2, ivLen * 2 + 64), "hex");
  const tag = buf.subarray(buf.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
}
