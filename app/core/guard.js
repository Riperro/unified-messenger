// SPDX-License-Identifier: AGPL-3.0-or-later
// Keeps one bad promise from closing the whole app.
//
// The OMEMO crypto library (libomemo.js, built with Emscripten) adds
// process-wide handlers that re-throw any unhandled rejection or exception
// the first time its WebAssembly starts. Re-throwing there kills the
// process, which is what made the app force close. Those handlers are
// refused here, and errors are written to a log file instead.

const WATCHED = new Set(["uncaughtException", "unhandledRejection"]);
const isRethrower = (fn) => /throw\s+(ex|reason|e|I)\b|ExitStatus|instanceof\s+uA/.test(String(fn)) && String(fn).length < 400;

for (const m of ["on", "addListener", "prependListener", "once", "prependOnceListener"]) {
  const orig = process[m].bind(process);
  process[m] = function (ev, fn) {
    if (WATCHED.has(ev) && isRethrower(fn)) return process;
    return orig(ev, fn);
  };
}
for (const ev of WATCHED) for (const l of process.listeners(ev)) if (isRethrower(l)) process.off(ev, l);

export { setLogDir, logError } from "./log.js";
import { logError } from "./log.js";

process.on("uncaughtException", (e) => logError("uncaught exception", e));
process.on("unhandledRejection", (e) => logError("unhandled rejection", e));
