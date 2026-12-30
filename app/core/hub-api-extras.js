// SPDX-License-Identifier: AGPL-3.0-or-later
// More of what the window can ask the hub: backup, translation, stickers and calls.
// Each runs with `this` set to the Hub (see Hub.rpc).
import fs from "node:fs";
import path from "node:path";
import { createBackup, readBackup } from "./backup.js";
import { uuid } from "./util.js";
import { splitKey } from "./hub.js";

export const extrasApi = {
    async backup({ passphrase, includeMedia = true }) {
      this.store.flush();
      const name = `unified-messenger-backup-${new Date().toISOString().slice(0, 10)}.umbackup`;
      const file = path.join(this.store.tmpDir, "b-" + uuid().slice(0, 8) + ".umbackup");
      const { size } = await createBackup(this.store.dir, file, { passphrase, includeMedia });
      setTimeout(() => fs.rmSync(file, { force: true }), 30 * 60e3); // only kept long enough to save it
      return { url: "/backup/" + path.basename(file) + "?dl=" + encodeURIComponent(name), name, size };
    },

    async restore({ tmpName, passphrase }) {
      const file = path.join(this.store.tmpDir, path.basename(tmpName));
      if (!fs.existsSync(file)) throw new Error("Upload the backup file again");
      const { entries, work } = await readBackup(file, passphrase, this.store.tmpDir);
      let chats = 0, messages = 0, files = 0;
      try {
        // Photos and files first, so restored messages can point at them.
        for (const e of entries.filter((x) => x.name.startsWith("media/"))) {
          const dest = path.join(this.store.mediaDir, path.basename(e.name));
          if (!fs.existsSync(dest)) { fs.copyFileSync(e.tmp, dest); files++; }
        }
        const st = JSON.parse(fs.readFileSync(entries.find((x) => x.name === "state.json").tmp, "utf8"));
        for (const c of Object.values(st.chats || {})) {
          if (!c?.key) continue;
          const prev = this.store.chat(c.key);
          this.store.state.chats[c.key] = prev ? { ...c, ...prev, lastTs: Math.max(prev.lastTs || 0, c.lastTs || 0) } : { ...c, unread: 0 };
          chats++;
        }
        // Messages: added to what's already here, nothing is removed.
        for (const e of entries.filter((x) => x.name.startsWith("msgs/"))) {
          const list = JSON.parse(fs.readFileSync(e.tmp, "utf8"));
          const key = list.find((m) => m.chatKey)?.chatKey;
          if (!key) continue;
          if (!this.store.chat(key)) { const [network, id] = splitKey(key); this.store.state.chats[key] = { key, network, id, unread: 0, lastTs: list[list.length - 1]?.ts }; }
          for (const m of list) {
            if (m.media?.path) { const p = path.join(this.store.mediaDir, path.basename(m.media.path)); m.media.path = fs.existsSync(p) ? p : undefined; }
            if (m.outbox) continue; // never re-send old unsent messages
            if (this.store.putMessage(key, m).isNew) messages++;
          }
        }
        this.store.saveState();
        this.store.flush();
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
        fs.rmSync(file, { force: true });
      }
      this.push("reload", null);
      return { chats, messages, files };
    },

    // ---- translation (only when you turn it on and give a LibreTranslate server) ----
    async translate({ key, msgId, to }) {
      const t = this.store.state.settings.translate || {};
      if (!t.enabled || !t.url) throw new Error("Turn on translation in Settings first");
      const m = this.store.findMessage(key, msgId);
      if (!m?.text) throw new Error("Nothing to translate");
      const target = to || t.target || "en";
      if (m.translation?.to === target) return m.translation;
      const base = String(t.url).replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(base)) throw new Error("The translation server address should start with https://");
      const ctl = AbortSignal.timeout(15000);
      const res = await fetch(base + "/translate", {
        method: "POST", signal: ctl,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: m.text, source: "auto", target, format: "text", ...(t.apiKey ? { api_key: t.apiKey } : {}) }),
      }).catch((e) => { throw new Error("Couldn't reach the translation server: " + e.message); });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.translatedText) throw new Error(body.error || `The translation server said ${res.status}`);
      m.translation = { to: target, text: body.translatedText, from: body.detectedLanguage?.language };
      this.store.touch(key);
      this.pushMessage(key, m);
      return m.translation;
    },

    async translateLanguages() {
      const t = this.store.state.settings.translate || {};
      if (!t.url) return [];
      const res = await fetch(String(t.url).replace(/\/+$/, "") + "/languages", { signal: AbortSignal.timeout(10000) });
      return res.ok ? (await res.json()).map((l) => ({ code: l.code, name: l.name })) : [];
    },

    // ---- stickers and GIFs you keep ----
    async stickers() {
      return (this.store.state.stickers || []).filter((x) => fs.existsSync(path.join(this.store.mediaDir, x.file))).map((x) => ({ ...x, url: "/media/" + encodeURIComponent(x.file) }));
    },

    async addSticker({ tmpName, kind = "sticker" }) {
      const src = path.join(this.store.tmpDir, path.basename(tmpName));
      if (!fs.existsSync(src)) throw new Error("upload missing");
      if (fs.statSync(src).size > 15 * 1024 * 1024) throw new Error("That file is too big for a sticker or GIF (15 MB at most)");
      const ext = kind === "gif" ? ".gif" : path.extname(tmpName).toLowerCase() || ".webp";
      const file = "stk-" + uuid().slice(0, 12) + ext;
      fs.renameSync(src, path.join(this.store.mediaDir, file));
      const item = { id: uuid().slice(0, 12), file, kind: kind === "gif" ? "gif" : "sticker", ts: Date.now() };
      this.store.state.stickers = [item, ...(this.store.state.stickers || [])].slice(0, 300);
      this.store.saveState();
      return { ...item, url: "/media/" + encodeURIComponent(file) };
    },

    async saveSticker({ key, msgId }) {
      const m = this.store.findMessage(key, msgId);
      if (!m?.media?.path || !fs.existsSync(m.media.path)) throw new Error("Download it first");
      const gif = /\.gif$/i.test(m.media.path) || m.media.mime === "image/gif";
      const tmpName = "u-" + uuid().slice(0, 8) + path.extname(m.media.path);
      fs.copyFileSync(m.media.path, path.join(this.store.tmpDir, tmpName));
      return this.api.addSticker.call(this, { tmpName, kind: gif ? "gif" : "sticker" });
    },

    async removeSticker({ id }) {
      const list = this.store.state.stickers || [];
      const x = list.find((s) => s.id === id);
      if (x) fs.rmSync(path.join(this.store.mediaDir, x.file), { force: true });
      this.store.state.stickers = list.filter((s) => s.id !== id);
      this.store.saveState();
      return true;
    },

    async sendSticker({ key, id }) {
      const x = (this.store.state.stickers || []).find((s) => s.id === id);
      if (!x) throw new Error("That sticker is gone");
      const ext = path.extname(x.file);
      const name = (x.kind === "gif" ? "gif-" : "sticker-") + x.id + ext;
      const tmpName = "u-" + uuid().slice(0, 8) + ext;
      fs.copyFileSync(path.join(this.store.mediaDir, x.file), path.join(this.store.tmpDir, tmpName));
      // Recently used ones move to the front.
      this.store.state.stickers = [x, ...this.store.state.stickers.filter((s) => s.id !== id)];
      this.store.saveState();
      return this.api.send.call(this, { key, file: { tmpName, name, kind: x.kind === "gif" ? "image" : "sticker" } });
    },

    async callStart({ key, video }) {
      const { n, chatId } = this.net(key);
      if (this.store.chat(key)?.isGroup) {
        if (!n.groupCallTargets) throw new Error("Group calls work in XMPP groups.");
        const targets = n.groupCallTargets(chatId);
        const group = { id: uuid(), room: chatId, name: this.store.chat(key)?.name || this.store.chat(key)?.subject || "" };
        (this.groupCalls ||= new Map()).set(group.id, { id: group.id, network: splitKey(key)[0], roomKey: key, video: !!video, startedAt: Date.now(), host: true, notified: true });
        for (const j of targets) await n.callStart(j, !!video, group);
        return { group: group.id };
      }
      return n.callStart(chatId, !!video);
    },

    async groupCallAccept({ group }) {
      const legs = [...(this.calls?.values() || [])].filter((x) => x.group?.id === group && x.state === "ringing");
      if (!legs.length) throw new Error("This call isn't ringing any more");
      for (const x of legs) await this.networks[x.network].callAccept(x.sid).catch((e) => this.log("[hub] accept leg", e.message));
      return true;
    },

    async groupCallHangup({ group }) {
      for (const x of [...(this.calls?.values() || [])].filter((y) => y.group?.id === group && y.state !== "ended")) await this.networks[x.network]?.callHangup(x.sid).catch(() => {});
      return true;
    },

    async callAccept({ sid }) { return this.callNet(sid).callAccept(sid); },

    async callHangup({ sid, reason }) { return this.callNet(sid).callHangup(sid, reason); },

    async callOffer({ sid, sdp }) { return this.callNet(sid).callOffer(sid, sdp); },

    async callAnswer({ sid, sdp }) { return this.callNet(sid).callAnswer(sid, sdp); },

    async callCandidate({ sid, mid, candidate }) { return this.callNet(sid).callCandidate(sid, mid, candidate); },

    async callConnected({ sid }) {
      const c = this.calls?.get(sid);
      if (c && !c.connectedAt) {
        const prev = { ...c };
        c.connectedAt = Date.now(); c.state = "connected";
        if (c.group) this.onGroupLeg(c.network, this.networks[c.network], c, prev);
        else this.push("call", { ...c, name: this.store.chat(c.key)?.name || c.peer });
      }
      return true;
    },

    async callIceServers() { return this.networks.xmpp.iceServers(); },
};
