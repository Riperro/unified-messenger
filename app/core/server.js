// SPDX-License-Identifier: AGPL-3.0-or-later
// Local server between the UI and the hub. Binds to 127.0.0.1 only and
// requires a per-launch secret: the first page load carries it in the URL and
// gets it back as an HttpOnly cookie; every other request needs that cookie.
import "./guard.js";
import { setLogDir, makeLogger, logWarn } from "./log.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { Hub } from "./hub.js";
import { uuid } from "./util.js";

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4a": "audio/mp4", ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav", ".pdf": "application/pdf",
  ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2",
};

export async function startServer({ dataDir, uiDir, port = 0, secrets, log = console.log, token = crypto.randomBytes(24).toString("hex") }) {
  let version = "?";
  try { version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch {}
  setLogDir(path.join(dataDir, "logs"), { version });
  const toFile = makeLogger();
  const hub = new Hub({ dataDir, secrets, log: (...a) => { toFile(...a); log?.(...a); } });
  const cookieName = "um_session";

  const authed = (req) => {
    const c = req.headers.cookie || "";
    const m = c.split(/;\s*/).find((x) => x.startsWith(cookieName + "="));
    return m && crypto.timingSafeEqual(Buffer.from(m.slice(cookieName.length + 1).padEnd(token.length).slice(0, token.length)), Buffer.from(token));
  };

  const sendFile = (res, file, extraHeaders = {}) => {
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "Content-Length": st.size, "X-Content-Type-Options": "nosniff", ...extraHeaders });
      fs.createReadStream(file).pipe(res);
    });
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.searchParams.get("t") === token) {
      res.writeHead(302, { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`, Location: "/" });
      res.end();
      return;
    }
    if (!authed(req)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Open Unified Messenger from its window.");
      return;
    }
    if (url.pathname.startsWith("/media/")) {
      const name = path.basename(decodeURIComponent(url.pathname.slice(7)));
      return sendFile(res, path.join(hub.store.mediaDir, name), { "Cache-Control": "private, max-age=86400", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; img-src 'self'", ...(url.searchParams.get("dl") ? { "Content-Disposition": `attachment; filename="${encodeURIComponent(url.searchParams.get("dl"))}"` } : {}) });
    }
    if (url.pathname.startsWith("/backup/")) {
      const name = path.basename(decodeURIComponent(url.pathname.slice(8)));
      if (!/^b-[\w-]+\.umbackup$/.test(name)) { res.writeHead(404); res.end(); return; }
      return sendFile(res, path.join(hub.store.tmpDir, name), { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${encodeURIComponent(url.searchParams.get("dl") || name)}"` });
    }
    if (url.pathname === "/upload" && req.method === "POST") {
      const ext = path.extname(url.searchParams.get("name") || "").replace(/[^.\w]/g, "").slice(0, 10);
      const tmpName = "u-" + uuid() + ext;
      const out = fs.createWriteStream(path.join(hub.store.tmpDir, tmpName));
      let size = 0;
      req.on("data", (d) => {
        size += d.length;
        if (size > 4 * 1024 * 1024 * 1024) { req.destroy(); out.destroy(); }
      });
      req.pipe(out);
      out.on("finish", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ tmpName, size })); });
      out.on("error", () => { res.writeHead(500); res.end(); });
      return;
    }
    if (!uiDir) { res.writeHead(404); res.end(); return; }
    let p = path.normalize(path.join(uiDir, decodeURIComponent(url.pathname)));
    if (!p.startsWith(path.normalize(uiDir))) { res.writeHead(403); res.end(); return; }
    if (url.pathname === "/" || !fs.existsSync(p)) p = path.join(uiDir, "index.html");
    sendFile(res, p, { "Cache-Control": "no-cache" });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin || "";
    const host = req.headers.host || "";
    if (!authed(req) || (origin && origin !== `http://${host}`)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      try {
        const result = await hub.rpc(msg.method, msg.params || {});
        ws.send(JSON.stringify({ id: msg.id, result }));
      } catch (e) {
        logWarn("rpc " + String(msg.method).slice(0, 40), e?.message || String(e));
        ws.send(JSON.stringify({ id: msg.id, error: e?.message || String(e) }));
      }
    });
  });
  hub.on("push", (p) => {
    const s = JSON.stringify(p);
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  });

  // The desktop app asks for the same few ports every time, because the window
  // keeps its own small settings (panel width, last network, recent emoji)
  // per address; a new random port each start would lose them.
  const tryPorts = Array.isArray(port) ? [...port, 0] : [port];
  for (const p of tryPorts) {
    const ok = await new Promise((r) => {
      const onErr = () => { server.off("listening", onOk); r(false); };
      const onOk = () => { server.off("error", onErr); r(true); };
      server.once("error", onErr);
      server.once("listening", onOk);
      server.listen(p, "127.0.0.1");
    });
    if (ok) break;
  }
  const actualPort = server.address().port;
  await hub.start();
  return {
    hub,
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/?t=${token}`,
    async close() {
      await hub.stop();
      wss.close();
      server.close();
    },
  };
}
