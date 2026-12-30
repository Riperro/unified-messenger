import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";

const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  // The version shows in the window title: "Unified Messenger 0.4.5".
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: { outDir: "dist", emptyOutDir: true, target: "chrome120", chunkSizeWarningLimit: 1200 },
  server: { port: 5173 },
});
