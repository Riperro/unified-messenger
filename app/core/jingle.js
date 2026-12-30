// SPDX-License-Identifier: AGPL-3.0-or-later
// Converts between WebRTC's SDP and Jingle XML (XEP-0166/0167/0176/0320/0338/
// 0339/0293/0294), the format Conversations, Monal, Dino and Gajim use for
// calls. Covers one audio and one video stream bundled on one connection.
import xml from "@xmpp/xml";

export const NS_JINGLE = "urn:xmpp:jingle:1";
export const NS_RTP = "urn:xmpp:jingle:apps:rtp:1";
export const NS_ICE = "urn:xmpp:jingle:transports:ice-udp:1";
export const NS_DTLS = "urn:xmpp:jingle:apps:dtls:0";
export const NS_FB = "urn:xmpp:jingle:apps:rtp:rtcp-fb:0";
export const NS_HDR = "urn:xmpp:jingle:apps:rtp:rtp-hdrext:0";
export const NS_SSMA = "urn:xmpp:jingle:apps:rtp:ssma:0";
export const NS_GROUP = "urn:xmpp:jingle:apps:grouping:0";
export const NS_JMI = "urn:xmpp:jingle-message:0";

function parseSdp(sdp) {
  const lines = sdp.split(/\r?\n/).filter(Boolean);
  const session = [];
  const media = [];
  let cur = null;
  for (const l of lines) {
    if (l.startsWith("m=")) { cur = { mline: l, lines: [] }; media.push(cur); }
    else if (cur) cur.lines.push(l);
    else session.push(l);
  }
  return { session, media };
}

const attr = (lines, name) => lines.filter((l) => l.startsWith("a=" + name + ":")).map((l) => l.slice(name.length + 3));
const flag = (lines, name) => lines.includes("a=" + name);

export function candidateToJingle(line, idGen = () => Math.random().toString(36).slice(2, 10)) {
  // "candidate:842163049 1 udp 1677729535 1.2.3.4 46154 typ srflx raddr 10.0.0.1 rport 46154 generation 0 network-cost 999"
  const s = line.replace(/^a=/, "").replace(/^candidate:/, "").trim().split(/\s+/);
  if (s.length < 8) return null;
  const c = { foundation: s[0], component: s[1], protocol: s[2].toLowerCase(), priority: s[3], ip: s[4], port: s[5], type: s[7], generation: "0", network: "0", id: idGen() };
  for (let i = 8; i < s.length - 1; i += 2) {
    if (s[i] === "raddr") c["rel-addr"] = s[i + 1];
    else if (s[i] === "rport") c["rel-port"] = s[i + 1];
    else if (s[i] === "generation") c.generation = s[i + 1];
    else if (s[i] === "tcptype") c.tcptype = s[i + 1];
    else if (s[i] === "network-id") c.network = s[i + 1];
  }
  if (c.protocol === "tcp" && !c.tcptype) return null;
  return c;
}

export function candidateFromJingle(c) {
  let l = `candidate:${c.foundation} ${c.component} ${c.protocol} ${c.priority} ${c.ip} ${c.port} typ ${c.type}`;
  if (c["rel-addr"]) l += ` raddr ${c["rel-addr"]} rport ${c["rel-port"]}`;
  if (c.tcptype) l += ` tcptype ${c.tcptype}`;
  l += ` generation ${c.generation || 0}`;
  return l;
}

/** SDP (offer or answer) -> { contents: [<content/>], group: <group/> } */
export function sdpToJingle(sdp, { creator = "initiator" } = {}) {
  const { session, media } = parseSdp(sdp);
  const sUfrag = attr(session, "ice-ufrag")[0];
  const sPwd = attr(session, "ice-pwd")[0];
  const sFp = attr(session, "fingerprint")[0];
  const sSetup = attr(session, "setup")[0];
  const contents = [];
  const mids = [];
  for (const m of media) {
    const [kind, , , ...pts] = m.mline.slice(2).split(" ");
    if (kind !== "audio" && kind !== "video") continue;
    const L = m.lines;
    const mid = attr(L, "mid")[0] || kind;
    mids.push(mid);
    const rtpmap = new Map(attr(L, "rtpmap").map((x) => { const [pt, rest] = x.split(" "); return [pt, rest]; }));
    const fmtp = new Map(attr(L, "fmtp").map((x) => { const i = x.indexOf(" "); return [x.slice(0, i), x.slice(i + 1)]; }));
    const fbs = attr(L, "rtcp-fb").map((x) => { const [pt, type, subtype] = x.split(" "); return { pt, type, subtype }; });
    const payloads = pts.filter((pt) => rtpmap.has(pt)).map((pt) => {
      const [name, clock, ch] = rtpmap.get(pt).split("/");
      const params = (fmtp.get(pt) || "").split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
        const i = p.indexOf("=");
        return i < 0 ? xml("parameter", { name: "", value: p }) : xml("parameter", { name: p.slice(0, i), value: p.slice(i + 1) });
      });
      const fb = fbs.filter((f) => f.pt === pt || f.pt === "*").map((f) => xml("rtcp-fb", { xmlns: NS_FB, type: f.type, ...(f.subtype ? { subtype: f.subtype } : {}) }));
      return xml("payload-type", { id: pt, name, clockrate: clock, ...(ch ? { channels: ch } : {}) }, ...params, ...fb);
    });
    const hdrs = attr(L, "extmap").map((x) => { const [id, uri] = x.split(" "); return xml("rtp-hdrext", { xmlns: NS_HDR, id: id.split("/")[0], uri }); });
    const ssrcs = new Map();
    for (const x of attr(L, "ssrc")) {
      const sp = x.indexOf(" ");
      const id = x.slice(0, sp);
      const [k, ...v] = x.slice(sp + 1).split(":");
      if (!ssrcs.has(id)) ssrcs.set(id, []);
      ssrcs.get(id).push(xml("parameter", { name: k, value: v.join(":") }));
    }
    const sources = [...ssrcs].map(([id, params]) => xml("source", { xmlns: NS_SSMA, ssrc: id }, ...params));
    const groups = attr(L, "ssrc-group").map((x) => { const [sem, ...ids] = x.split(" "); return xml("ssrc-group", { xmlns: NS_SSMA, semantics: sem }, ...ids.map((ssrc) => xml("source", { ssrc }))); });
    const desc = xml("description", { xmlns: NS_RTP, media: kind }, ...payloads, ...hdrs, ...(flag(L, "rtcp-mux") ? [xml("rtcp-mux")] : []), ...sources, ...groups);
    const ufrag = attr(L, "ice-ufrag")[0] || sUfrag;
    const pwd = attr(L, "ice-pwd")[0] || sPwd;
    const fp = attr(L, "fingerprint")[0] || sFp;
    const setup = attr(L, "setup")[0] || sSetup || "actpass";
    const trans = xml("transport", { xmlns: NS_ICE, ufrag, pwd });
    if (fp) { const [hash, value] = fp.split(" "); trans.append(xml("fingerprint", { xmlns: NS_DTLS, hash, setup }, value)); }
    for (const c of attr(L, "candidate")) { const j = candidateToJingle(c); if (j) trans.append(xml("candidate", j)); }
    let senders = "both";
    if (flag(L, "inactive")) senders = "none";
    else if (flag(L, "sendonly")) senders = creator;
    else if (flag(L, "recvonly")) senders = creator === "initiator" ? "responder" : "initiator";
    contents.push(xml("content", { creator: "initiator", name: mid, senders }, desc, trans));
  }
  const group = xml("group", { xmlns: NS_GROUP, semantics: "BUNDLE" }, ...mids.map((name) => xml("content", { name })));
  return { contents, group };
}

/** <jingle/> (session-initiate or session-accept) -> SDP string */
export function jingleToSdp(jingle, { sid = "1", role = "initiator" } = {}) {
  const contents = jingle.getChildren("content");
  const group = jingle.getChild("group", NS_GROUP);
  const names = group ? group.getChildren("content").map((c) => c.attrs.name) : contents.map((c) => c.attrs.name);
  const out = ["v=0", `o=- ${String(sid).replace(/\D/g, "").slice(0, 18) || Date.now()} 2 IN IP4 0.0.0.0`, "s=-", "t=0 0"];
  if (names.length) out.push("a=group:BUNDLE " + names.join(" "));
  out.push("a=msid-semantic: WMS *");
  for (const c of contents) {
    const desc = c.getChild("description", NS_RTP);
    const trans = c.getChild("transport", NS_ICE);
    if (!desc || !trans) continue;
    const pts = desc.getChildren("payload-type");
    out.push(`m=${desc.attrs.media} 9 UDP/TLS/RTP/SAVPF ${pts.map((p) => p.attrs.id).join(" ")}`);
    out.push("c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0");
    out.push(`a=ice-ufrag:${trans.attrs.ufrag}`, `a=ice-pwd:${trans.attrs.pwd}`);
    const fp = trans.getChild("fingerprint", NS_DTLS);
    if (fp) out.push(`a=fingerprint:${fp.attrs.hash} ${fp.text().trim()}`, `a=setup:${fp.attrs.setup || "actpass"}`);
    out.push(`a=mid:${c.attrs.name}`);
    for (const h of desc.getChildren("rtp-hdrext", NS_HDR)) out.push(`a=extmap:${h.attrs.id} ${h.attrs.uri}`);
    const senders = c.attrs.senders || "both";
    // "senders" says who sends media; `role` is ours.
    out.push("a=" + (senders === "both" ? "sendrecv" : senders === "none" ? "inactive" : senders === role ? "sendonly" : "recvonly"));
    if (desc.getChild("rtcp-mux")) out.push("a=rtcp-mux");
    for (const p of pts) {
      out.push(`a=rtpmap:${p.attrs.id} ${p.attrs.name}/${p.attrs.clockrate}${p.attrs.channels && p.attrs.channels !== "1" ? "/" + p.attrs.channels : ""}`);
      const params = p.getChildren("parameter").map((x) => (x.attrs.name ? `${x.attrs.name}=${x.attrs.value}` : x.attrs.value));
      if (params.length) out.push(`a=fmtp:${p.attrs.id} ${params.join(";")}`);
      for (const f of p.getChildren("rtcp-fb", NS_FB)) out.push(`a=rtcp-fb:${p.attrs.id} ${f.attrs.type}${f.attrs.subtype ? " " + f.attrs.subtype : ""}`);
    }
    for (const g of desc.getChildren("ssrc-group", NS_SSMA)) out.push(`a=ssrc-group:${g.attrs.semantics} ${g.getChildren("source").map((s) => s.attrs.ssrc).join(" ")}`);
    for (const s of desc.getChildren("source", NS_SSMA)) {
      const params = s.getChildren("parameter");
      if (!params.length) out.push(`a=ssrc:${s.attrs.ssrc} cname:${s.attrs.ssrc}`);
      for (const p of params) out.push(`a=ssrc:${s.attrs.ssrc} ${p.attrs.name}${p.attrs.value ? ":" + p.attrs.value : ""}`);
    }
    for (const cand of trans.getChildren("candidate")) out.push("a=" + candidateFromJingle(cand.attrs));
  }
  return out.join("\r\n") + "\r\n";
}
