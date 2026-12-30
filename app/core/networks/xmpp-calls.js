// SPDX-License-Identifier: AGPL-3.0-or-later
// XMPP voice and video calls: Jingle (XEP-0166/0167/0176), call invitations
// (XEP-0353) and group calls (a mesh of 1:1 calls).
// These methods are part of XmppNetwork (see the mixin at the end of xmpp.js).
import { xml } from "@xmpp/client";
import { uuid } from "../util.js";
import { sdpToJingle, jingleToSdp, candidateToJingle, candidateFromJingle, NS_JINGLE, NS_RTP, NS_ICE, NS_JMI } from "../jingle.js";
import { NS, NS_GC, MAX_GROUP_CALL, bare, resourceOf } from "./xmpp-common.js";

export class Calls {
  // ---------------- calls (Jingle, XEP-0166/0167/0176/0353) ----------------

  async iceServers() {
    const domain = this.me.split("@")[1];
    try {
      const r = await this.iq(xml("iq", { type: "get", to: domain }, xml("services", { xmlns: "urn:xmpp:extdisco:2" })), 8000);
      const out = [];
      for (const sv of r.getChild("services", "urn:xmpp:extdisco:2")?.getChildren("service") || []) {
        const t = sv.attrs.type;
        if (t !== "stun" && t !== "turn" && t !== "turns") continue;
        const transport = sv.attrs.transport ? `?transport=${sv.attrs.transport}` : "";
        const url = `${t}:${sv.attrs.host}${sv.attrs.port ? ":" + sv.attrs.port : ""}${t === "stun" ? "" : transport}`;
        out.push(sv.attrs.username ? { urls: url, username: sv.attrs.username, credential: sv.attrs.password } : { urls: url });
      }
      return out;
    } catch {
      return [];
    }
  }

  callEmit(c, patch = {}) {
    Object.assign(c, patch);
    this.emit("call", { sid: c.sid, peer: c.peer, state: c.state, direction: c.direction, video: c.media.includes("video"), reason: c.reason, startedAt: c.startedAt, group: c.group, um: !!c.um });
    if (c.state === "ended") setTimeout(() => this.calls.delete(c.sid), 60000);
  }

  /** Ring someone (sends a call invitation to all their devices). */
  async callStart(peer, video, group) {
    peer = bare(peer);
    const sid = uuid();
    const c = { sid, peer, direction: "out", media: video ? ["audio", "video"] : ["audio"], state: "calling", full: null, role: "initiator", group };
    this.calls.set(sid, c);
    await this.send(xml("message", { to: peer, type: "chat", id: uuid() },
      xml("propose", { xmlns: NS_JMI, id: sid }, ...c.media.map((m) => xml("description", { xmlns: NS_RTP, media: m })), group ? xml("group", { xmlns: NS_GC, id: group.id, room: group.room || "", ...(group.name ? { name: String(group.name).slice(0, 100) } : {}) }) : null),
      xml("store", { xmlns: NS.hints })));
    this.callEmit(c);
    c.timer = setTimeout(() => { if (c.state === "calling") this.callHangup(sid, "timeout"); }, 45000);
    return { sid };
  }

  async callAccept(sid) {
    const c = this.calls.get(sid);
    if (!c || c.state !== "ringing") throw new Error("This call isn't ringing any more");
    clearTimeout(c.timer);
    if (c.pendingOffer) {
      this.callEmit(c, { state: "connecting" });
      this.emit("callSignal", { sid, type: "remoteOffer", sdp: c.pendingOffer, video: c.media.includes("video") });
      return;
    }
    // Tell our other devices to stop ringing, and the caller which device answered.
    await this.send(xml("message", { to: this.me, type: "chat", id: uuid() }, xml("accept", { xmlns: NS_JMI, id: sid }), xml("store", { xmlns: NS.hints })));
    await this.send(xml("message", { to: c.full, type: "chat", id: uuid() }, xml("proceed", { xmlns: NS_JMI, id: sid }, c.group ? xml("group", { xmlns: NS_GC, id: c.group.id }) : null), xml("store", { xmlns: NS.hints })));
    this.callEmit(c, { state: "connecting" });
  }

  /** People to ring for a group call: members of the group who are in it now. */
  groupCallTargets(room) {
    const r = this.rooms.get(room);
    if (!r) throw new Error("Group calls need an XMPP group you're in.");
    if (!r.nonAnonymous) throw new Error("This group hides members' addresses, so a call can't reach them.");
    const out = new Set();
    for (const o of r.occupants.values()) if (o.jid && bare(o.jid) !== this.me) out.add(bare(o.jid));
    if (!out.size) throw new Error("Nobody else in this group is online right now.");
    if (out.size > MAX_GROUP_CALL - 1) throw new Error(`Group calls work with up to ${MAX_GROUP_CALL} people. This group has ${out.size + 1} online.`);
    return [...out];
  }

  /** Tell someone who just joined our group call who else is in it. */
  async sendGroupCallMembers(to, group, members) {
    await this.send(xml("message", { to, type: "chat", id: uuid() },
      xml("members", { xmlns: NS_GC, id: group.id, room: group.room || "" }, ...members.map((j) => xml("m", { jid: j }))),
      xml("no-store", { xmlns: NS.hints })));
  }

  inGroupCall(id) { return [...this.calls.values()].some((x) => x.group?.id === id && x.state !== "ended" && x.state !== "ringing"); }

  async callHangup(sid, reason = "success") {
    const c = this.calls.get(sid);
    this.log("call hangup", sid, c?.state, c?.full, reason);
    if (!c || c.state === "ended") return;
    clearTimeout(c.timer);
    try {
      if (c.direction === "out" && c.state === "calling") {
        await this.send(xml("message", { to: c.peer, type: "chat", id: uuid() }, xml("retract", { xmlns: NS_JMI, id: sid }), xml("store", { xmlns: NS.hints })));
      } else if (c.direction === "in" && c.state === "ringing") {
        for (const to of [c.peer, this.me]) await this.send(xml("message", { to, type: "chat", id: uuid() }, xml("reject", { xmlns: NS_JMI, id: sid }), xml("store", { xmlns: NS.hints })));
        reason = "declined";
      } else if (c.full) {
        await this.iq(xml("iq", { type: "set", to: c.full }, xml("jingle", { xmlns: NS_JINGLE, action: "session-terminate", sid },
          xml("reason", {}, xml(reason === "busy" ? "busy" : reason === "timeout" ? "timeout" : reason === "failed" ? "failed-application" : "success"))))).catch(() => {});
      }
    } finally {
      this.callEmit(c, { state: "ended", reason });
    }
  }

  /** The caller's offer (SDP from the window) goes out as session-initiate. */
  async callOffer(sid, sdp) {
    const c = this.calls.get(sid);
    if (!c || !c.full) throw new Error("call not ready");
    const { contents, group } = sdpToJingle(sdp, { creator: "initiator" });
    await this.iq(xml("iq", { type: "set", to: c.full }, xml("jingle", { xmlns: NS_JINGLE, action: "session-initiate", sid, initiator: this.fullJid }, ...contents, group)), 15000);
  }

  /** The callee's answer goes out as session-accept. */
  async callAnswer(sid, sdp) {
    const c = this.calls.get(sid);
    if (!c || !c.full) throw new Error("call not ready");
    const { contents, group } = sdpToJingle(sdp, { creator: "responder" });
    await this.iq(xml("iq", { type: "set", to: c.full }, xml("jingle", { xmlns: NS_JINGLE, action: "session-accept", sid, responder: this.fullJid }, ...contents, group)), 15000);
  }

  /** Extra connection candidates found after the offer/answer (trickle ICE). */
  async callCandidate(sid, mid, candidate) {
    const c = this.calls.get(sid);
    if (!c?.full || !candidate) return;
    const j = candidateToJingle(candidate);
    if (!j) return;
    await this.iq(xml("iq", { type: "set", to: c.full }, xml("jingle", { xmlns: NS_JINGLE, action: "transport-info", sid, initiator: c.role === "initiator" ? this.fullJid : c.full },
      xml("content", { creator: "initiator", name: mid }, xml("transport", { xmlns: NS_ICE }, xml("candidate", j)))))).catch(() => {});
  }

  onJmi(el, from, fromMe, ctx, ts) {
    const sid = el.attrs.id;
    if (!sid) return;
    const peer = bare(from);
    const c = this.calls.get(sid);
    const stale = ctx.mam || Date.now() - ts > 60000;
    switch (el.name) {
      case "propose": {
        if (fromMe) return; // our own call, copied to us
        const media = el.getChildren("description", NS_RTP).map((d) => d.attrs.media).filter(Boolean);
        const g = el.getChild("group", NS_GC);
        const group = g?.attrs.id ? { id: g.attrs.id, room: g.attrs.room || "", name: g.attrs.name || "" } : undefined;
        if (stale) {
          if (!this.calls.has(sid)) this.emit("callLog", { chatId: peer, sid, direction: "in", missed: true, video: media.includes("video"), ts });
          return;
        }
        if (group) {
          // Two people in the same group call ringing each other at once: the
          // one whose address sorts first keeps their call.
          const dup = [...this.calls.values()].find((x) => x.group?.id === group.id && x.peer === peer && x.state !== "ended");
          if (dup) {
            if (this.me < peer) { this.send(xml("message", { to: from, type: "chat", id: uuid() }, xml("reject", { xmlns: NS_JMI, id: sid }))).catch(() => {}); return; }
            clearTimeout(dup.timer);
            if (dup.state === "calling") this.send(xml("message", { to: peer, type: "chat", id: uuid() }, xml("retract", { xmlns: NS_JMI, id: dup.sid }))).catch(() => {});
            this.callEmit(dup, { state: "ended", reason: "merged" });
          }
        }
        const others = [...this.calls.values()].filter((x) => x.state !== "ended" && x.sid !== sid);
        if (others.length && !(group && others.every((x) => x.group?.id === group.id))) {
          this.send(xml("message", { to: peer, type: "chat", id: uuid() }, xml("reject", { xmlns: NS_JMI, id: sid }))).catch(() => {});
          this.emit("callLog", { chatId: peer, sid, direction: "in", missed: true, video: media.includes("video"), ts });
          return;
        }
        const call = { sid, peer, full: from, direction: "in", media: media.length ? media : ["audio"], state: "ringing", role: "responder", group, um: !!group };
        this.calls.set(sid, call);
        this.send(xml("message", { to: from, type: "chat", id: uuid() }, xml("ringing", { xmlns: NS_JMI, id: sid }))).catch(() => {});
        call.timer = setTimeout(() => { if (call.state === "ringing") { this.callEmit(call, { state: "ended", reason: "missed" }); } }, 50000);
        this.callEmit(call);
        // Already in this group call: someone joining is connecting to us, so pick up.
        if (group && this.inGroupCall(group.id)) this.callAccept(sid).catch((e) => this.log("group call auto-answer", e.message));
        return;
      }
      case "retract":
        if (c && c.state !== "ended") { clearTimeout(c.timer); this.callEmit(c, { state: "ended", reason: c.state === "ringing" ? "missed" : "cancelled" }); }
        return;
      case "ringing":
        if (c && c.direction === "out" && c.state === "calling") this.callEmit(c, { ringing: true, state: "calling" });
        return;
      case "proceed":
        if (c && c.direction === "out" && c.state === "calling" && peer === c.peer) {
          clearTimeout(c.timer);
          c.full = from;
          c.um = !!el.getChild("group", NS_GC);
          this.callEmit(c, { state: "connecting" });
          this.emit("callSignal", { sid, type: "makeOffer" });
        }
        return;
      case "accept":
        // Answered on another of our devices.
        if (fromMe && c && c.direction === "in" && c.state === "ringing" && resourceOf(from) !== resourceOf(this.fullJid)) {
          clearTimeout(c.timer);
          this.callEmit(c, { state: "ended", reason: "answered elsewhere" });
        }
        return;
      case "reject":
        if (!c || c.state === "ended") return;
        clearTimeout(c.timer);
        if (fromMe && c.direction === "in") this.callEmit(c, { state: "ended", reason: "declined elsewhere" });
        else if (!fromMe && c.direction === "out") this.callEmit(c, { state: "ended", reason: "declined" });
        return;
    }
  }

  onJingle(stanza, j) {
    const from = stanza.attrs.from;
    const sid = j.attrs.sid;
    const c = this.calls.get(sid);
    const action = j.attrs.action;
    this.log("call", action, sid, c ? c.state : "unknown call");
    if (!c) {
      if (action === "session-initiate") {
        // A call that skipped the ringing step: treat it as ringing now.
        const media = j.getChildren("content").map((x) => x.getChild("description", NS_RTP)?.attrs.media).filter(Boolean);
        const call = { sid, peer: bare(from), full: from, direction: "in", media, state: "ringing", role: "responder", pendingOffer: jingleToSdp(j, { sid, role: "responder" }) };
        this.calls.set(sid, call);
        this.callEmit(call);
        return true;
      }
      return true;
    }
    if (bare(from) !== c.peer) return true;
    switch (action) {
      case "session-initiate":
        if (c.direction !== "in") return true;
        c.full = from;
        this.emit("callSignal", { sid, type: "remoteOffer", sdp: jingleToSdp(j, { sid, role: "responder" }), video: c.media.includes("video") });
        break;
      case "session-accept":
        if (c.direction !== "out") return true;
        c.full = from;
        this.emit("callSignal", { sid, type: "remoteAnswer", sdp: jingleToSdp(j, { sid, role: "initiator" }) });
        break;
      case "transport-info":
        for (const content of j.getChildren("content")) {
          for (const cand of content.getChild("transport", NS_ICE)?.getChildren("candidate") || []) {
            this.emit("callSignal", { sid, type: "remoteCandidate", mid: content.attrs.name, candidate: candidateFromJingle(cand.attrs) });
          }
        }
        break;
      case "session-terminate": {
        clearTimeout(c.timer);
        const why = j.getChild("reason")?.children?.find((x) => x.name)?.name;
        this.callEmit(c, { state: "ended", reason: why === "success" ? "success" : why || "ended" });
        break;
      }
    }
    return true;
  }
}
