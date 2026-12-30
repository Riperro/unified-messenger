// SPDX-License-Identifier: AGPL-3.0-or-later
import { Component } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { rpc } from "./api.js";
import "./styles.css";

// Errors in the window go to the app's log file too (Settings → Help).
const report = (where, e) => {
  const message = e?.message || String(e);
  rpc("logClientError", { where, message, stack: e?.stack || message }).catch(() => {});
};
// On Android the app shell gives the page a small "umAndroid" object; wrap it
// so the screens can ask for the Google sign-in window the same way as on the desktop.
if (window.umAndroid && !window.umDesktop) {
  window.umMobile = {
    platform: "android",
    googleSignIn: () => new Promise((resolve) => {
      window.__umGoogleDone = (json) => { try { resolve(JSON.parse(json)); } catch { resolve({ cancelled: true }); } };
      window.umAndroid.googleSignIn();
    }),
  };
}
window.addEventListener("error", (ev) => report("error", ev.error || ev.message));
window.addEventListener("unhandledrejection", (ev) => report("unhandled promise", ev.reason));

/** If a screen crashes, say so and offer a reload instead of a blank window. */
class Guard extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e, info) { report("screen", Object.assign(e, { stack: (e.stack || e.message) + "\n" + (info?.componentStack || "") })); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="crash-screen">
        <h2>Something went wrong in this window</h2>
        <p>Your messages are safe. The problem was written to the log (Settings → Help).</p>
        <button className="btn primary" onClick={() => location.reload()}>Reload</button>
      </div>
    );
  }
}

createRoot(document.getElementById("root")).render(<Guard><App /></Guard>);
