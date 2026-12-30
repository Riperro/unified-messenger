// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, useEffect, useState } from "react";
import { rpc } from "./api.js";
import { Icon, isXmpp } from "./bits.jsx";

// Small pieces several screens share.
export const HubCtx = createContext(null);

export function isMuted(c) { return c.muted === true || (typeof c.muted === "number" && c.muted > Date.now()); }

export function autoGrow(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
}

// ---------------------------------------------------------------- info panel

export function Modal({ title, children, onClose, wide }) {
  useEffect(() => {
    const k = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={"modal" + (wide ? " wide" : "")}>
        <header><h3>{title}</h3><button className="icon-btn" onClick={onClose}><Icon name="close" /></button></header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function contactsOf(hub, networks) {
  return Object.values(hub.chats).filter((c) => !c.isGroup && (!networks || networks.includes(c.network)) && (c.inRoster || !c.hidden)).sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

/** The XMPP accounts signed in here: "xmpp" first, then "xmpp2"… */
export const xmppAccounts = (hub) => Object.keys(hub.accounts).filter((n) => isXmpp(n) && hub.accounts[n]?.saved).sort((a, b) => (a === "xmpp" ? -1 : b === "xmpp" ? 1 : a.localeCompare(b, undefined, { numeric: true })));

export const accountLabel = (hub, n) => hub.accounts[n]?.me || n;

/** A small "Use account" picker, shown only when there's more than one XMPP account. */
export function FromAccount({ hub, value, onChange }) {
  const list = xmppAccounts(hub);
  if (list.length < 2) return null;
  return <label>Use account<select value={value} onChange={(e) => onChange(e.target.value)}>{list.map((n) => <option key={n} value={n}>{accountLabel(hub, n)}</option>)}</select></label>;
}

export function waLabel(a) {
  if (!a || a.available === false) return "Not included in this build";
  if (a.state === "connected") return "Linked" + (a.me ? " · " + phoneOf(a.me) : "");
  if (a.linked && (a.state === "connecting" || a.state === "disconnected")) return "Linked · reconnecting…";
  if (a.state === "pairing") return "Waiting for your phone…";
  if (a.state === "error") return a.error || "Something went wrong";
  return "Not linked";
}

export const phoneOf = (jid) => (!jid ? "" : /^\+/.test(jid) ? jid : "+" + String(jid).split("@")[0].split(":")[0]);

export const COLORS = ["#d4553d", "#3d8bd4", "#2e9e6a", "#a35bd1", "#d18a2b", "#2b9fb3", "#c2477a", "#6a7bd6"];

export function colorFor(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

export const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;

export function richText(text, myNick) {
  const parts = text.split(URL_RE);
  return parts.map((p, i) => {
    if (/^https?:\/\//.test(p)) return <a key={i} href={p} target="_blank" rel="noreferrer noopener">{p}</a>;
    // @mentions
    const bits = p.split(/(@[\w.\-]+)/g);
    return <span key={i}>{bits.map((b, j) => b.startsWith("@") && b.length > 1 ? <span key={j} className={"mention" + (myNick && b.slice(1).toLowerCase() === myNick.toLowerCase() ? " me" : "")}>{b}</span> : b)}</span>;
  });
}

export function geoLink(geo) {
  const [lat, lon] = geo.replace(/^geo:/, "").split(/[;,?]/);
  return `https://www.openstreetmap.org/?mlat=${encodeURIComponent(lat)}&mlon=${encodeURIComponent(lon)}#map=16/${encodeURIComponent(lat)}/${encodeURIComponent(lon)}`;
}

export function LinkPreview({ text }) {
  const url = text.match(URL_RE)?.[0];
  const [p, setP] = useState(null);
  useEffect(() => { if (url) rpc("linkPreview", { url }).then(setP).catch(() => {}); }, [url]);
  if (!url || !p) return null;
  return (
    <a className="link-card" href={p.url} target="_blank" rel="noreferrer noopener">
      {p.image && <img src={p.image} alt="" />}
      <div className="min0"><div className="muted small">{p.site}</div><b className="ellipsis2">{p.title}</b>{p.description && <div className="small ellipsis2">{p.description}</div>}</div>
    </a>
  );
}

export function playPing() {
  try {
    const ctx = (playPing.ctx ||= new AudioContext());
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(880, ctx.currentTime);
    o.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.4);
  } catch {}
}
