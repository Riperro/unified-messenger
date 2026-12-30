// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState, lazy, Suspense } from "react";
import QRCode from "qrcode";
import { rpc, on, uploadFile } from "./api.js";
import { Avatar, Icon, NetworkBadge, isXmpp, fmtSize } from "./bits.jsx";
import { Modal, waLabel, xmppAccounts } from "./shared.jsx";
import { DEFAULT_QUICK, TONES, TONE_NAMES, getTone, setTone, withTone } from "./emoji.js";
const EmojiPicker = lazy(() => import("./EmojiPicker.jsx").then((m) => ({ default: m.EmojiPicker })));
const PickerSlot = (props) => <Suspense fallback={<div className="muted small" style={{ padding: 12 }}>Loading emoji…</div>}><EmojiPicker {...props} /></Suspense>;

/** Sign in to (or create) an XMPP account: the first-start screen and Settings use it. */
export function XmppSignIn({ account, autoFocus = true }) {
  const [mode, setMode] = useState("signin"); // signin | create
  const [password2, setPassword2] = useState("");
  const [jid, setJid] = useState(account?.me || "");
  const [password, setPassword] = useState("");
  const [service, setService] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(account?.state === "error" ? account.error : "");
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "create") {
        if (password !== password2) throw new Error("The two passwords don't match");
        await rpc("register", { network: "xmpp", jid, password, service: service || undefined });
      } else {
        await rpc("login", { network: "xmpp", jid, password, service: service || undefined });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="form">
      <div className="seg">
        <button type="button" className={mode === "signin" ? "on" : ""} onClick={() => setMode("signin")}>Sign in</button>
        <button type="button" className={mode === "create" ? "on" : ""} onClick={() => setMode("create")}>Create account</button>
      </div>
      <label>{mode === "create" ? "Pick your new address" : "Your XMPP address"}<input autoFocus={autoFocus} value={jid} onChange={(e) => setJid(e.target.value)} placeholder={mode === "create" ? "yourname@server.org" : "name@example.org"} autoComplete="username" /></label>
      <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "create" ? "new-password" : "current-password"} /></label>
      {mode === "create" && <label>Type the password again<input type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} autoComplete="new-password" /></label>}
      {advanced && (
        <label>Server address (optional)<input value={service} onChange={(e) => setService(e.target.value)} placeholder="xmpp://chat.example.org:5222 or wss://…/xmpp-websocket" /></label>
      )}
      {error && <div className="error">{error}</div>}
      <button className="btn primary wide" disabled={busy || !jid || !password}>{busy ? (mode === "create" ? "Creating your account…" : "Signing in…") : mode === "create" ? "Create account" : "Sign in"}</button>
      <button type="button" className="link" onClick={() => setAdvanced((v) => !v)}>{advanced ? "Hide" : "Show"} advanced options</button>
      <p className="muted small">{mode === "create"
        ? "The part after @ is the server that keeps your account. Some servers only take sign-ups on their website; the app will tell you if so."
        : "Any XMPP provider works, for example conversations.im, jabber.de, yax.im or your own server. No account yet? Choose Create account."}</p>
    </form>
  );
}

export function AddXmppAccount({ onClose, flash }) {
  const [jid, setJid] = useState("");
  const [password, setPassword] = useState("");
  const [service, setService] = useState("");
  const [create, setCreate] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  return (
    <Modal title="Add another XMPP account" onClose={onClose}>
      <form className="form" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr("");
        try { await rpc("addXmppAccount", { jid, password, service: service || undefined, register: create }); flash("Signed in as " + jid.trim()); onClose(); }
        catch (x) { setErr(x.message); } finally { setBusy(false); }
      }}>
        <p className="muted small">Both accounts stay signed in. Each account's chats show its name, and you pick which one to use when you start a chat or group.</p>
        <div className="seg"><button type="button" className={!create ? "on" : ""} onClick={() => setCreate(false)}>I have an account</button><button type="button" className={create ? "on" : ""} onClick={() => setCreate(true)}>Make a new one</button></div>
        <label>Address<input autoFocus value={jid} onChange={(e) => setJid(e.target.value)} placeholder="you@example.org" /></label>
        <label>Password<input type="password" autoComplete={create ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {more ? <label>Server address (optional)<input value={service} onChange={(e) => setService(e.target.value)} placeholder="xmpp://chat.example.org:5222" /></label>
          : <button type="button" className="link" onClick={() => setMore(true)}>Server settings</button>}
        {err && <div className="error">{err}</div>}
        <button className="btn primary" disabled={busy || !jid.includes("@") || !password}>{busy ? "Signing in…" : create ? "Make account" : "Sign in"}</button>
      </form>
    </Modal>
  );
}

// ---- unread badges for the taskbar and tray (numbers, like 1, 2, 3… and 99+) ----
export const badgeText = (n) => (n > 99 ? "99+" : String(n));

export function paintBadge(ctx, n, cx, cy, r) {
  ctx.fillStyle = "#e5484d";
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = Math.max(1, r / 6); ctx.strokeStyle = "#fff"; ctx.stroke();
  const t = badgeText(n);
  ctx.fillStyle = "#fff";
  ctx.font = `bold ${Math.round(r * (t.length > 2 ? 0.95 : t.length > 1 ? 1.2 : 1.45))}px "Segoe UI", Arial, sans-serif`;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(t, cx, cy + r * 0.07);
}

let trayBaseImg = null;

export async function drawBadges(n) {
  if (!n) return ["", ""];
  // Taskbar overlay: Windows shows it at 16x16 in the corner of the button.
  const o = document.createElement("canvas"); o.width = o.height = 32;
  paintBadge(o.getContext("2d"), n, 16, 16, 15);
  // Tray: the normal icon with the number in its corner.
  if (!trayBaseImg && window.umDesktop?.trayBase) {
    const url = await window.umDesktop.trayBase();
    trayBaseImg = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
  }
  const t = document.createElement("canvas"); t.width = t.height = 32;
  const tc = t.getContext("2d");
  if (trayBaseImg) tc.drawImage(trayBaseImg, 0, 0, 32, 32);
  paintBadge(tc, n, 21, 21, 11);
  return [o.toDataURL("image/png"), t.toDataURL("image/png")];
}

/** Settings → Desktop: updates from the app's GitHub releases. */
function UpdatesRow({ s, set }) {
  const [st, setSt] = useState(null);
  useEffect(() => {
    window.umDesktop.updates("state").then(setSt).catch(() => {});
    return window.umDesktop.onUpdate(setSt);
  }, []);
  const text = {
    checking: "Checking for updates…",
    none: "You have the newest version.",
    downloading: `Downloading version ${st?.version}${st?.percent ? ` (${st.percent}%)` : ""}…`,
    ready: `Version ${st?.version} is ready. It installs when you restart the app.`,
    manual: `Version ${st?.version} is out. This copy can't update itself, so download it from the release page.`,
    error: st?.message,
  }[st?.state];
  return (
    <>
      <label className="toggle"><input type="checkbox" checked={s.autoUpdate !== false} onChange={(e) => set({ autoUpdate: e.target.checked })} /> Check for updates automatically</label>
      <div className="row gap wrap">
        <span className="muted small">Version {__APP_VERSION__}{text ? ". " + text : ""}</span>
        {st?.state === "ready" && <button className="btn primary" onClick={() => window.umDesktop.updates("install")}>Restart and update</button>}
        {st?.state === "manual" && <a className="btn" href={st.url} target="_blank" rel="noreferrer">Open the release page</a>}
        {!["checking", "downloading", "ready"].includes(st?.state) && <button className="btn" onClick={() => window.umDesktop.updates("check").then(setSt)}>Check now</button>}
      </div>
    </>
  );
}

/** Settings → Help: recent errors, the log folder, and a copy for a bug report. */
export function HelpLogs({ flash }) {
  const [r, setR] = useState(null);
  const [open, setOpen] = useState(false);
  const load = () => rpc("recentErrors").then(setR).catch(() => {});
  useEffect(() => { if (open) load(); }, [open]);
  return (
    <>
      <h4>Help</h4>
      <p className="muted small">If something goes wrong, the app writes it to its log files. Passwords and keys are left out.</p>
      <div className="row gap wrap">
        <button className="btn" onClick={() => setOpen((v) => !v)}>{open ? "Hide recent errors" : "Show recent errors"}</button>
        {window.umDesktop?.openLogs && <button className="btn" onClick={() => window.umDesktop.openLogs()}>Open log folder</button>}
        <button className="btn" onClick={async () => { const x = await rpc("recentErrors"); await navigator.clipboard?.writeText(`${x.info}\n\n${x.lines.join("\n") || "No errors logged."}`); flash("Copied. Paste it into a message to send it."); }}>Copy for a bug report</button>
      </div>
      {open && r && (r.lines.length ? <div className="log-lines">{r.lines.join("\n")}</div> : <p className="muted small">No errors logged.</p>)}
      {open && r?.dir && <p className="muted small">Log folder: {r.dir}</p>}
    </>
  );
}

export function StartMenuRow({ flash }) {
  const [st, setSt] = useState(null);
  useEffect(() => { window.umDesktop?.startMenu?.(false).then(setSt).catch(() => {}); }, []);
  if (!st?.supported) return null;
  return (
    <div className="member-row">
      <div className="grow"><div>Start menu</div><div className="muted small">{st.have ? "Added. Windows shows message pop-ups for it." : "Windows only shows message pop-ups for apps in the Start menu."}</div></div>
      {!st.have && <button className="btn" onClick={async () => { const r = await window.umDesktop.startMenu(true); setSt(r); flash(r.have ? "Added to the Start menu" : "Couldn't add it to the Start menu", r.have ? "info" : "error"); }}>Add</button>}
    </div>
  );
}

/** Windows only shows pop-ups for apps in the Start menu; the portable copy isn't, until you add it. */
export function StartMenuBanner() {
  const [st, setSt] = useState(null);
  const [hide, setHide] = useState(() => localStorage.getItem("um-startmenu-later") === "1");
  useEffect(() => { window.umDesktop?.startMenu?.(false).then(setSt).catch(() => {}); }, []);
  if (hide || !st?.supported || st.have) return null;
  return (
    <div className="startmenu-banner">
      <span>Windows only shows message pop-ups for apps in the Start menu.</span>
      <button className="btn primary" onClick={async () => setSt(await window.umDesktop.startMenu(true))}>Add to Start menu</button>
      <button className="link" onClick={() => { localStorage.setItem("um-startmenu-later", "1"); setHide(true); }}>Not now</button>
    </div>
  );
}

// What differs between linking WhatsApp and pairing Google Messages.
export const LINK = {
  whatsapp: {
    name: "WhatsApp", verb: "Link", phoneCode: true,
    intro: "Link WhatsApp to see your WhatsApp chats here and reply to them. This app joins your account as a linked device, like WhatsApp Web.",
    warn: "this uses an unofficial WhatsApp connection. WhatsApp's terms don't allow unofficial apps, and WhatsApp has banned numbers it caught using them. Try it with a spare number first if you can.",
    agree: "I understand, and I want to link my WhatsApp",
    steps: <>On your phone, open WhatsApp, go to <b>Settings → Linked devices → Link a device</b>, and point the camera at this code.</>,
    linked: "Your WhatsApp chats show up in the chat list with a grey WhatsApp label. New messages and the last few months of history come from your phone.",
    unlink: "Unlink WhatsApp from this computer? Your chats stay on your phone.",
  },
  gmessages: {
    name: "Google Messages", verb: "Pair", google: true,
    intro: "Pair Google Messages to see your phone's texts (SMS and RCS) here and reply to them. It works like messages.google.com: sign in to the Google account your phone's Google Messages uses, then tap a matching emoji on your phone. Your phone stays on and keeps sending the texts.",
    warn: "this uses an unofficial connection to Google Messages, the same one other open-source apps use. Google doesn't support it officially, so Google could sign this computer out or stop it working at any time. Your phone needs to stay on and online.",
    agree: "I understand, and I want to pair Google Messages",
    steps: <>On your Android phone, open <b>Google Messages</b>, tap your profile picture, then <b>Device pairing → QR code scanner</b>, and point the camera at this code.</>,
    qrNote: "Google turned off QR pairing in the US in 2026, so use this only if your phone still offers a QR code scanner.",
    linked: "Your texts show up in the chat list with a grey Texts label. Your phone keeps sending and receiving them, so leave it on and online.",
    unlink: "Unpair Google Messages from this computer? Your texts stay on your phone.",
  },
};

export function LinkAccount({ hub, network, onClose, flash, inline }) {
  const L = LINK[network];
  const a = hub.accounts[network] || {};
  const [qrImg, setQrImg] = useState(null);
  const googleSignIn = window.umDesktop?.googleSignIn || window.umMobile?.googleSignIn;
  const desktopGoogle = !!googleSignIn;
  const [mode, setMode] = useState(L.google ? "google" : "qr");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [agreed, setAgreed] = useState(false);
  useEffect(() => {
    if (a.state === "pairing" && a.qr) QRCode.toDataURL(a.qr, { margin: 1, width: 260, errorCorrectionLevel: "L" }).then(setQrImg).catch(() => setQrImg(null));
    else setQrImg(null);
  }, [a.qr, a.state]);
  const start = async () => {
    setBusy(true);
    try {
      if (mode === "google") {
        // Google's own sign-in page opens in its own window; you sign in there.
        const r = await googleSignIn();
        if (r?.error) throw new Error(r.error);
        if (!r || r.cancelled) return;
        await rpc("login", { network, google: { cookies: r.cookies, botguard: r.botguard } });
      } else await rpc("login", { network, phone: mode === "phone" ? phone : undefined });
    }
    catch (x) { flash(x.message, "error"); }
    finally { setBusy(false); }
  };
  const linked = a.state === "connected" || (a.linked && a.state !== "pairing");
  const body = (
    <>
      {a.available === false ? (
        <p>This copy of the app was built without the {L.name} helper.</p>
      ) : linked ? (
        <>
          <div className="member-row"><NetworkBadge network={network} /><div className="grow"><div>{a.name || L.name}</div><div className="muted small">{waLabel(a)}</div></div></div>
          <p className="muted small">{L.linked}</p>
          <div className="row end gap">
            <button className="btn danger" onClick={async () => { if (!confirm(L.unlink)) return; await rpc("logout", { network }).catch((x) => flash(x.message, "error")); }}>{L.verb === "Pair" ? "Unpair" : "Unlink"} {L.name}</button>
          </div>
        </>
      ) : a.state === "pairing" ? (
        <>
          {a.emoji ? (
            <>
              <p>Your phone will ask you to pick an emoji. On your Android phone, open <b>Google Messages</b> if it doesn't pop up by itself, and tap this one:</p>
              <div className="pair-emoji" aria-label={`Tap ${a.emoji} on your phone`}>{a.emojiImg ? <img src={a.emojiImg} alt={a.emoji} /> : a.emoji}</div>
              <p className="muted small">Waiting for your phone… Keep Google Messages open on it.</p>
            </>
          ) : a.code ? (
            <>
              <p>On your phone, open WhatsApp, go to <b>Settings → Linked devices → Link a device</b>, tap <b>Link with phone number instead</b>, and enter this code:</p>
              <div className="pair-code">{a.code.slice(0, 4)}-{a.code.slice(4)}</div>
            </>
          ) : (
            <>
              <p>{L.steps}</p>
              <div className="wa-qr">{qrImg ? <img src={qrImg} alt={`${L.name} pairing code`} /> : <span className="muted">Getting a code…</span>}</div>
              <p className="muted small">The code changes now and then. That's normal.</p>
              {L.qrNote && <p className="muted small">{L.qrNote}</p>}
            </>
          )}
          <div className="row end gap"><button className="btn" onClick={() => rpc("logout", { network }).catch(() => {})}>Cancel</button></div>
        </>
      ) : (
        <>
          <p>{L.intro}</p>
          <div className="warn-box"><b>Heads up:</b> {L.warn}</div>
          <label className="toggle"><input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> {L.agree}</label>
          {L.phoneCode && (
            <div className="seg">
              <button className={mode === "qr" ? "on" : ""} onClick={() => setMode("qr")}>Scan a QR code</button>
              <button className={mode === "phone" ? "on" : ""} onClick={() => setMode("phone")}>Use my phone number</button>
            </div>
          )}
          {L.google && (
            <div className="seg">
              <button className={mode === "google" ? "on" : ""} onClick={() => setMode("google")}>Sign in with Google</button>
              <button className={mode === "qr" ? "on" : ""} onClick={() => setMode("qr")}>QR code (outside the US)</button>
            </div>
          )}
          {L.google && mode === "google" && !desktopGoogle && <p className="muted small">Signing in with Google works in the Unified Messenger app on your computer or Android phone.</p>}
          {L.google && mode === "google" && desktopGoogle && <p className="muted small">Google's sign-in page opens in a new window. You type your password there, on Google's page; this app never sees it. On your phone, Google Messages needs to use the same Google account (profile picture → Device pairing).</p>}
          {L.google && mode === "qr" && <p className="muted small">{L.qrNote}</p>}
          {L.phoneCode && mode === "phone" && <label className="form">Your WhatsApp number<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+1 214 555 0100" /></label>}
          {a.error && <div className="error">{a.error}</div>}
          <div className="row end gap"><button className="btn primary" disabled={!agreed || busy || (mode === "phone" && phone.replace(/\D/g, "").length < 8) || (mode === "google" && !desktopGoogle)} onClick={start}>{busy ? (mode === "google" ? "Waiting for Google…" : "Starting…") : mode === "google" ? "Sign in with Google" : `${L.verb} ${L.name}`}</button></div>
        </>
      )}
    </>
  );
  return inline ? <div className="link-inline">{body}</div> : <Modal title={L.name} onClose={onClose}>{body}</Modal>;
}

export const LANGS = [["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["pt", "Portuguese"], ["it", "Italian"], ["nl", "Dutch"], ["ru", "Russian"], ["uk", "Ukrainian"], ["pl", "Polish"], ["tr", "Turkish"], ["ar", "Arabic"], ["hi", "Hindi"], ["zh", "Chinese"], ["ja", "Japanese"], ["ko", "Korean"], ["vi", "Vietnamese"], ["id", "Indonesian"], ["fa", "Persian"], ["he", "Hebrew"]];

export function Translation({ s, set }) {
  const t = s.translate || {};
  const [url, setUrl] = useState(t.url || "");
  const [key, setKey] = useState(t.apiKey || "");
  const save = (patch) => set({ translate: { ...t, ...patch } });
  return (
    <>
      <h4>Translation</h4>
      <label className="toggle"><input type="checkbox" checked={!!t.enabled} onChange={(e) => save({ enabled: e.target.checked, target: t.target || (navigator.language || "en").slice(0, 2) })} /> Let me translate messages (adds Translate to the message menu)</label>
      {t.enabled && (
        <div className="form">
          <p className="muted small">Translation uses a LibreTranslate server, an open-source translator. The text of each message you translate is sent to that server, so use one you trust, or run your own.</p>
          <label>Server address<input value={url} placeholder="https://your-libretranslate-server" onChange={(e) => setUrl(e.target.value)} onBlur={() => url !== (t.url || "") && save({ url: url.trim() })} /></label>
          <label>API key (if the server needs one)<input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} onBlur={() => key !== (t.apiKey || "") && save({ apiKey: key.trim() })} /></label>
          <label>Translate into<select value={t.target || "en"} onChange={(e) => save({ target: e.target.value })}>{LANGS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></label>
        </div>
      )}
    </>
  );
}

export function Backup({ flash }) {
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [media, setMedia] = useState(true);
  const [busy, setBusy] = useState("");
  const [rpass, setRpass] = useState("");
  const fileRef = useRef(null);
  const make = async () => {
    if (pass !== pass2) return flash("The two passphrases don't match", "error");
    setBusy("backup");
    try {
      const r = await rpc("backup", { passphrase: pass, includeMedia: media });
      const a = document.createElement("a"); a.href = r.url; a.download = r.name; a.click();
      flash(`Backup ready (${fmtSize(r.size)}). Keep the passphrase somewhere safe: without it the backup can't be opened.`);
      setPass(""); setPass2("");
    } catch (x) { flash(x.message, "error"); } finally { setBusy(""); }
  };
  const restore = async (f) => {
    if (!f) return;
    setBusy("restore");
    try {
      const up = await uploadFile(f);
      const r = await rpc("restore", { tmpName: up.tmpName, passphrase: rpass });
      flash(`Restored ${r.messages} messages in ${r.chats} chats${r.files ? ` and ${r.files} files` : ""}.`);
      setRpass("");
    } catch (x) { flash(x.message, "error"); } finally { setBusy(""); if (fileRef.current) fileRef.current.value = ""; }
  };
  return (
    <>
      <h4>Backup and restore</h4>
      <p className="muted small">A backup holds your chats, messages and settings, and photos and files if you choose. It's locked with a passphrase you pick. Saved passwords, encryption keys and the WhatsApp link aren't included, so sign in and link again after restoring on a new computer.</p>
      <div className="form">
        <label>Passphrase for the backup<input type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder="At least 8 characters" /></label>
        <label>Type it again<input type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} /></label>
        <label className="toggle"><input type="checkbox" checked={media} onChange={(e) => setMedia(e.target.checked)} /> Include photos, videos and files</label>
        <button className="btn primary" disabled={!!busy || pass.length < 8} onClick={make}>{busy === "backup" ? "Making backup…" : "Make a backup"}</button>
      </div>
      <div className="form">
        <label>Restore from a backup: its passphrase<input type="password" autoComplete="off" value={rpass} onChange={(e) => setRpass(e.target.value)} /></label>
        <input type="file" accept=".umbackup" hidden ref={fileRef} onChange={(e) => restore(e.target.files[0])} />
        <button className="btn" disabled={!!busy || rpass.length < 8} onClick={() => fileRef.current.click()}>{busy === "restore" ? "Restoring…" : "Choose backup file…"}</button>
        <p className="muted small">Restoring adds the backup's chats and messages to what's here. Nothing here is deleted.</p>
      </div>
    </>
  );
}

export function Settings({ hub, onClose, flash }) {
  const [name, setName] = useState(hub.profile.name || "");
  const [about, setAbout] = useState(hub.profile.statusText || "");
  const [pw, setPw] = useState({ open: false, a: "", b: "", busy: false });
  const [qr, setQr] = useState(null);
  const [waOpen, setWaOpen] = useState(false);
  const [addAcc, setAddAcc] = useState(false);
  const [xmppSignIn, setXmppSignIn] = useState(false);
  useEffect(() => { if (xmppSignIn && hub.accounts.xmpp?.saved && hub.accounts.xmpp.state === "connected") setXmppSignIn(false); }, [xmppSignIn, hub.accounts.xmpp?.saved, hub.accounts.xmpp?.state]);
  const me = hub.accounts.xmpp?.me || "";
  useEffect(() => { if (me) QRCode.toDataURL("xmpp:" + me, { margin: 1, width: 180 }).then(setQr).catch(() => {}); }, [me]);
  const s = hub.settings;
  const set = (patch) => rpc("settings", patch).catch((e) => flash(e.message, "error"));
  const avatarRef = useRef(null);
  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="profile-edit">
        <button className="avatar-btn" onClick={() => avatarRef.current.click()} title="Change photo"><Avatar name={name || hub.accounts.xmpp?.me} src={hub.profile.avatar} size={72} /></button>
        <input type="file" accept="image/png,image/jpeg" hidden ref={avatarRef} onChange={async (e) => { const f = e.target.files[0]; if (!f) return; try { const up = await uploadFile(f); await rpc("setProfile", { avatarTmp: up.tmpName }); flash("Photo updated"); } catch (x) { flash(x.message, "error"); } }} />
        <div className="grow">
          <label className="form">Your name<input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== hub.profile.name && rpc("setProfile", { name }).catch((x) => flash(x.message, "error"))} /></label>
          <label className="form">About<input value={about} maxLength={140} placeholder="Hey there! I'm using Unified Messenger." onChange={(e) => setAbout(e.target.value)} onBlur={() => about !== (hub.profile.statusText || "") && rpc("setStatusText", { text: about }).catch((x) => flash(x.message, "error"))} /></label>
        </div>
      </div>
      {me && <>
      <h4>Your address</h4>
      <div className="share-row">
        {qr && <img src={qr} alt="QR code of your address" className="qr" />}
        <div className="grow">
          <div className="addr">{me}</div>
          <p className="muted small">People add you with this address. They can also scan the code with Conversations, Monal or another XMPP app.</p>
          <button className="btn" onClick={() => { navigator.clipboard?.writeText(me); flash("Address copied"); }}>Copy address</button>
        </div>
      </div>
      </>}
      <h4>Privacy</h4>
      <label className="toggle"><input type="checkbox" checked={s.readReceipts !== false} onChange={(e) => set({ readReceipts: e.target.checked })} /> Send read receipts</label>
      <label className="toggle"><input type="checkbox" checked={s.typingIndicators !== false} onChange={(e) => set({ typingIndicators: e.target.checked })} /> Show and send typing</label>
      <h4>Notifications</h4>
      <label className="toggle"><input type="checkbox" checked={s.notifications !== false} onChange={(e) => set({ notifications: e.target.checked })} /> Desktop notifications</label>
      <label className="toggle"><input type="checkbox" checked={s.notificationPreview !== false} onChange={(e) => set({ notificationPreview: e.target.checked })} /> Show message text in notifications</label>
      <label className="toggle"><input type="checkbox" checked={s.sounds !== false} onChange={(e) => set({ sounds: e.target.checked })} /> Play a sound for new messages</label>
      {window.umDesktop && <>
        <h4>Desktop</h4>
        <label className="toggle"><input type="checkbox" checked={s.runInBackground !== false} onChange={(e) => set({ runInBackground: e.target.checked })} /> Keep running in the tray when I close the window (so notifications keep coming)</label>
        <label className="toggle"><input type="checkbox" checked={!!s.startWithWindows} onChange={(e) => set({ startWithWindows: e.target.checked })} /> Start when I sign in to {window.umDesktop.platform === "linux" ? "my computer" : "Windows"}</label>
        {window.umDesktop.platform === "win32" && <StartMenuRow flash={flash} />}
        {window.umDesktop.updates && <UpdatesRow s={s} set={set} />}
      </>}
      <h4>Chats</h4>
      <label className="toggle"><input type="checkbox" checked={s.separateNetworks !== false} onChange={(e) => set({ separateNetworks: e.target.checked })} /> Keep networks separate (the side bar switches between XMPP, WhatsApp and Texts, with no All list)</label>
      <label className="toggle"><input type="checkbox" checked={s.enterToSend !== false} onChange={(e) => set({ enterToSend: e.target.checked })} /> Enter sends the message</label>
      <label className="toggle"><input type="checkbox" checked={!!s.linkPreviews} onChange={(e) => set({ linkPreviews: e.target.checked })} /> Show link previews (this computer visits the link to get its title and picture)</label>
      <EmojiSettings s={s} set={set} />
      <label className="form">Theme<select value={s.theme || "system"} onChange={(e) => set({ theme: e.target.value })}><option value="system">Match my computer</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      <h4>Accounts</h4>
      {xmppAccounts(hub).map((id) => (
        <div key={id} className="member-row">
          <NetworkBadge network={id} />
          <div className="grow min0"><div>XMPP{id !== "xmpp" ? "" : xmppAccounts(hub).length > 1 ? " (main)" : ""}</div><div className="muted small ellipsis">{hub.accounts[id]?.me || ""} · {hub.accounts[id]?.state || ""}</div></div>
          <button className="btn" onClick={() => setPw({ ...pw, open: !(pw.open && pw.network === id), network: id })}>Change password</button>
          <button className="btn danger" onClick={() => confirm(`Sign out of ${hub.accounts[id]?.me || "XMPP"} on this computer? Your chats stay on the server.`) && rpc("logout", { network: id }).catch((x) => flash(x.message, "error"))}>Sign out</button>
        </div>
      ))}
      {xmppAccounts(hub).length ? (
        <button className="list-btn" onClick={() => setAddAcc(true)}><Icon name="person-add" /> Add another XMPP account</button>
      ) : (
        <button className="list-btn" onClick={() => setXmppSignIn(true)}><Icon name="person-add" /> Sign in to an XMPP account</button>
      )}
      {xmppSignIn && <Modal title="XMPP account" onClose={() => setXmppSignIn(false)}><XmppSignIn account={hub.accounts.xmpp} /></Modal>}
      {hub.networks.filter((n) => !isXmpp(n.id)).map((n) => (
        <div key={n.id} className="member-row">
          <NetworkBadge network={n.id} />
          <div className="grow"><div>{n.name}</div><div className="muted small">{waLabel(hub.accounts[n.id])}</div></div>
          <button className="btn" onClick={() => setWaOpen(n.id)}>{hub.accounts[n.id]?.linked ? "Manage" : n.id === "gmessages" ? "Pair" : "Link"}</button>
        </div>
      ))}
      {addAcc && <AddXmppAccount onClose={() => setAddAcc(false)} flash={flash} />}
      {pw.open && (
        <form className="form" onSubmit={async (e) => {
          e.preventDefault();
          if (pw.a !== pw.b) return flash("The two passwords don't match", "error");
          setPw({ ...pw, busy: true });
          try { await rpc("changePassword", { password: pw.a, network: pw.network || "xmpp" }); flash("Password changed"); setPw({ open: false, a: "", b: "", busy: false }); }
          catch (x) { flash(x.message, "error"); setPw({ ...pw, busy: false }); }
        }}>
          {xmppAccounts(hub).length > 1 && <p className="muted small">New password for {hub.accounts[pw.network || "xmpp"]?.me}</p>}
          <label>New password<input type="password" autoComplete="new-password" value={pw.a} onChange={(e) => setPw({ ...pw, a: e.target.value })} /></label>
          <label>Type it again<input type="password" autoComplete="new-password" value={pw.b} onChange={(e) => setPw({ ...pw, b: e.target.value })} /></label>
          <button className="btn primary" disabled={pw.busy || pw.a.length < 6}>{pw.busy ? "Changing…" : "Change password"}</button>
          <p className="muted small">This changes it on your server, so use the new password in your other apps too.</p>
        </form>
      )}
      {waOpen && <LinkAccount hub={hub} network={waOpen} onClose={() => setWaOpen(false)} flash={flash} />}
      <Translation s={s} set={set} />
      <Backup flash={flash} />
      <HelpLogs flash={flash} />
      <h4>Keyboard shortcuts</h4>
      <p className="muted small">Ctrl+N new chat · Ctrl+B hide or show the chat list · Ctrl+K find a chat · Ctrl+F search this chat · Ctrl+Shift+F search all chats · Alt+↑/↓ previous or next chat · Esc close · ↑ in an empty box edits your last message</p>
    </Modal>
  );
}

// ---------------------------------------------------------------- chat list menu, forward, starred, send preview

// Emoji: which emoji pictures to use, default skin tone, text faces, word hints and your quick reactions.
function EmojiSettings({ s, set }) {
  const [tone, setToneS] = useState(getTone());
  const [slot, setSlot] = useState(-1);
  const quick = s.quickReactions?.length ? s.quickReactions : DEFAULT_QUICK;
  return (
    <>
      <h4>Emoji</h4>
      <label className="form">Emoji style<select value={s.emojiStyle === "system" ? "system" : "noto"} onChange={(e) => set({ emojiStyle: e.target.value })}><option value="noto">Google (same as Android phones, with flags)</option><option value="system">This computer's emoji</option></select></label>
      <div className="row gap wrap"><span>Skin tone</span>{TONES.map((_, i) => <button key={i} className={"tone-btn" + (tone === i ? " on" : "")} title={TONE_NAMES[i]} onClick={() => { setTone(i); setToneS(i); }}>{withTone("👍", i)}</button>)}</div>
      <label className="toggle"><input type="checkbox" checked={s.emoticons !== false} onChange={(e) => set({ emoticons: e.target.checked })} /> Turn :) and other text faces into emoji as I type</label>
      <label className="toggle"><input type="checkbox" checked={s.emojiSuggest !== false} onChange={(e) => set({ emojiSuggest: e.target.checked })} /> Suggest emoji for words as I type (like "pizza" → 🍕)</label>
      <div className="form">
        <span>Quick reactions <span className="muted small">(click one to change it)</span></span>
        <div className="row gap wrap">
          {quick.map((e, i) => <button key={i} className={"tone-btn" + (slot === i ? " on" : "")} onClick={() => setSlot(slot === i ? -1 : i)} title="Change this reaction">{e}</button>)}
          <button className="link small" onClick={() => { set({ quickReactions: DEFAULT_QUICK }); setSlot(-1); }}>Reset</button>
        </div>
        {slot >= 0 && <div className="settings-picker"><PickerSlot autoFocus emojiStyle={s.emojiStyle} onPick={(e) => { const q = [...quick]; q[slot] = e; set({ quickReactions: q }); setSlot(-1); }} /></div>}
      </div>
    </>
  );
}

