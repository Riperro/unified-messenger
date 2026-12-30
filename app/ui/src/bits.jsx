// SPDX-License-Identifier: AGPL-3.0-or-later
// Small shared pieces: avatars, icons, ticks, formatting.
const PATHS = {
  search: "M10 4a6 6 0 1 0 3.7 10.7l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z",
  compose: "M4 17.2V20h2.8L17 9.8 14.2 7 4 17.2zM19.7 7.1a1 1 0 0 0 0-1.4l-1.4-1.4a1 1 0 0 0-1.4 0L15.6 5.6l2.8 2.8 1.3-1.3z",
  more: "M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  back: "M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20v-2z",
  panel: "M3 4h18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v12h5V6H4zm7 0v12h9V6h-9z",
  info: "M11 7h2v2h-2V7zm0 4h2v6h-2v-6zm1-9a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16z",
  lock: "M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 5a3 3 0 1 1 6 0v3H9V7z",
  send: "M3 20.5V14l9-2-9-2V3.5L22 12 3 20.5z",
  mic: "M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11h-2z",
  attach: "M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6h-1.5z",
  close: "M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z",
  check: "M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z",
  chevron: "M7.4 8.6 12 13.2l4.6-4.6L18 10l-6 6-6-6z",
  trash: "M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
  ban: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM4 12a8 8 0 0 1 12.9-6.3L5.7 16.9A8 8 0 0 1 4 12zm8 8a8 8 0 0 1-4.9-1.7L18.3 7.1A8 8 0 0 1 12 20z",
  image: "M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z",
  video: "M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z",
  download: "M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z",
  "person-add": "M15 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z",
  group: "M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm-8 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm0 2c-2.3 0-7 1.2-7 3.5V19h14v-2.5C15 14.2 10.3 13 8 13zm8 0c-.3 0-.6 0-1 .1 1.2.8 2 2 2 3.4V19h6v-2.5c0-2.3-4.7-3.5-7-3.5z",
  mute: "M16.5 12A4.5 4.5 0 0 0 14 8v2.2l2.5 2.4V12zM19 12a7 7 0 0 1-.5 2.6l1.5 1.5A9 9 0 0 0 14 3.2v2.1A7 7 0 0 1 19 12zM4.3 3 3 4.3 7.7 9H3v6h4l5 5v-6.7l4.3 4.3a7 7 0 0 1-2.3 1.2v2.1a9 9 0 0 0 3.7-1.8l2 2 1.3-1.3L4.3 3zM12 4 9.9 6.1 12 8.2V4z",
  pin: "M16 9V4h1V2H7v2h1v5l-2 2v2h5.2v7h1.6v-7H18v-2l-2-2z",
  archive: "M20.5 5.2 19.1 3.5A1.5 1.5 0 0 0 18 3H6a1.5 1.5 0 0 0-1.2.5L3.5 5.2A2 2 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5a2 2 0 0 0-.5-1.3zM12 17.5 6.5 12H10v-2h4v2h3.5L12 17.5zM5.1 5l.8-1h12l.9 1H5.1z",
  phone: "M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1L6.6 10.8z",
  "phone-off": "M12 9c-1.6 0-3.15.25-4.6.72v3.1a1 1 0 0 1-.56.9 11.5 11.5 0 0 0-2.66 1.85 1 1 0 0 1-1.41 0L.29 13.1a1 1 0 0 1 0-1.41A16.9 16.9 0 0 1 12 7c4.55 0 8.67 1.78 11.71 4.69a1 1 0 0 1 0 1.41l-2.48 2.48a1 1 0 0 1-1.41 0 11.3 11.3 0 0 0-2.67-1.85 1 1 0 0 1-.56-.9v-3.1A15 15 0 0 0 12 9z",
  "mic-off": "M19 11h-1.7a5.3 5.3 0 0 1-.7 2.6l1.2 1.2A7 7 0 0 0 19 11zm-4 .2V5a3 3 0 0 0-5.9-.8L15 10.1v1.1zM4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.5 2.6l1.6 1.6A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 3.5-1.4l3.2 3.2 1.3-1.3L4.3 3z",
  forward: "M14 8V4l7 7-7 7v-4.1c-5 0-8.5 1.6-11 5.1 1-5 4-10 11-11z",
  left: "M15.4 7.4 14 6l-6 6 6 6 1.4-1.4-4.6-4.6z",
  right: "M8.6 16.6 10 18l6-6-6-6-1.4 1.4 4.6 4.6z",
  up: "M7.4 15.4 12 10.8l4.6 4.6L18 14l-6-6-6 6z",
  gallery: "M22 16V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2zm-11-4 2 2.7 3-3.7 4 5H8l3-4zM2 6v14a2 2 0 0 0 2 2h14v-2H4V6H2z",
  exit: "M10.1 15.6 11.5 17l5-5-5-5-1.4 1.4 2.6 2.6H3v2h9.7l-2.6 2.6zM19 3H5a2 2 0 0 0-2 2v4h2V5h14v14H5v-4H3v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z",
};

export function Icon({ name, className = "" }) {
  return <svg className={"icon " + className} viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d={PATHS[name] || ""} fill="currentColor" /></svg>;
}

const BG = ["#e17055", "#0984e3", "#00a884", "#6c5ce7", "#e1a12b", "#00a3c4", "#d63c78", "#5a6fd6", "#2d9c5a"];
export function Avatar({ name = "?", src, size = 40, group, online }) {
  const s = String(name || "?");
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const initials = s.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]?.toUpperCase()).join("") || "?";
  return (
    <span className={"avatar" + (src ? "" : " soft")} style={{ width: size, height: size, fontSize: size * 0.4, "--av": BG[h % BG.length], background: src ? "transparent" : undefined }}>
      {src ? <img src={src} alt="" /> : group ? <Icon name="group" /> : initials}
      {online && <i className="online" />}
    </span>
  );
}

export function Ticks({ status }) {
  if (status === "pending") return <span className="ticks pending" title="Sending">🕓</span>;
  if (status === "failed") return <span className="ticks failed" title="Not sent">!</span>;
  if (status === "sent") return <span className="ticks" title="Sent"><svg viewBox="0 0 16 11" width="16" height="11"><path d="M11.1.6 4.5 7.2 1.9 4.6.8 5.7l3.7 3.7 7.7-7.7z" fill="currentColor" /></svg></span>;
  if (status === "delivered" || status === "read") {
    return (
      <span className={"ticks" + (status === "read" ? " read" : "")} title={status === "read" ? "Read" : "Delivered"}>
        <svg viewBox="0 0 18 11" width="18" height="11"><path d="M11.1.6 4.5 7.2 1.9 4.6.8 5.7l3.7 3.7 7.7-7.7zM16.1.6 9.5 7.2l-.8-.8-1.1 1.1 1.9 1.9 7.7-7.7z" fill="currentColor" /></svg>
      </span>
    );
  }
  return null;
}

// Each network has its own colour, used for its badge, its chats' edge and its chat window.
// [letter, side-bar button colour (white text stays readable on it), name, short name]
export const NET = { xmpp: ["X", "#6d4ad8", "XMPP", "XMPP"], whatsapp: ["W", "#0f7a3e", "WhatsApp", "WhatsApp"], gmessages: ["M", "#1a64d6", "Google Messages", "Texts"] };
// Extra XMPP accounts are "xmpp2", "xmpp3"… and look like the first one.
export const isXmpp = (n) => /^xmpp\d*$/.test(n || "");
const netOf = (n) => NET[isXmpp(n) ? "xmpp" : n];
export const netColor = (network) => (netOf(network) || [])[1] || "#8a94a0";
export const netName = (network) => (netOf(network) || [])[2] || network;
export const netShort = (network) => (netOf(network) || [])[3] || network;
export function NetworkBadge({ network, small }) {
  const [l, , title] = netOf(network) || ["?", "#888", network];
  return <span className={"net-badge" + (small ? " small" : "")} title={title}>{l}</span>;
}
export function NetworkPill({ network, account }) {
  return <span className="net-pill" style={{ "--net": netColor(network) }} title={account || undefined}>{netName(network)}{account ? " · " + account.split("@")[0] : ""}</span>;
}

export function fmtTime(ts, relative) {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (!relative) return time;
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString();
}

export function fmtDay(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" });
}

export function fmtLastSeen(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (now - d < 60000) return "last seen just now";
  if (d.toDateString() === now.toDateString()) return "last seen today at " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "last seen yesterday at " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return "last seen " + d.toLocaleDateString();
}

export function fmtDuration(s) {
  s = Math.max(0, Math.round(s || 0));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

export function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}

export const EMOJI_QUICK = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
