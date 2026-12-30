// SPDX-License-Identifier: AGPL-3.0-or-later
// Run the app core without Electron and open it in any browser.
//   node core/cli.mjs [--data DIR] [--port N]
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.js";

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = opt("--data", path.join(os.homedir(), ".unified-messenger"));
const s = await startServer({ dataDir, uiDir: path.join(here, "..", "ui", "dist"), port: Number(opt("--port", 0)), token: opt("--token") });
console.log("Unified Messenger core running. Open:\n  " + s.url);
const stop = async () => { await s.close(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
