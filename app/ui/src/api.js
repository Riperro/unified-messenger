// SPDX-License-Identifier: AGPL-3.0-or-later
// Talks to the app core over the local WebSocket: rpc(method, params) for
// actions, on(event, fn) for live updates.
const listeners = new Map();
let ws = null;
let nextId = 1;
const pending = new Map();
let queue = [];
let statusFn = () => {};

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => {
    statusFn(true);
    for (const q of queue) ws.send(q);
    queue = [];
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error)) : resolve(msg.result);
      return;
    }
    if (msg.event) for (const fn of listeners.get(msg.event) || []) fn(msg.data);
    for (const fn of listeners.get("*") || []) fn(msg);
  };
  ws.onclose = () => {
    statusFn(false);
    for (const { reject } of pending.values()) reject(new Error("connection to the app core was lost"));
    pending.clear();
    setTimeout(connect, 1000);
  };
}
connect();

export function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const s = JSON.stringify({ id, method, params });
    if (ws?.readyState === 1) ws.send(s);
    else queue.push(s);
  });
}

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event).delete(fn);
}

export function onConnection(fn) { statusFn = fn; }

export async function uploadFile(file, nameOverride) {
  const name = nameOverride || file.name || "file";
  const r = await fetch(`/upload?name=${encodeURIComponent(name)}`, { method: "POST", body: file });
  if (!r.ok) throw new Error("upload failed");
  const { tmpName } = await r.json();
  return { tmpName, name, mime: file.type || undefined };
}
