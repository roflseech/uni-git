/**
 * Entry point. The window is shown by the shell before any data arrives; the App renders its skeleton
 * immediately and fills it in once the backend answers.
 */
import { App } from "./app.js";
import { hasShell, markShellLost } from "./session.js";
import { logUncaughtErrors, uiLog } from "./uilog.js";

logUncaughtErrors();

// Apply the last known theme before the first paint; the backend's setting confirms or corrects it later.
try {
  const t = localStorage.getItem("uni-git.theme");
  if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t);
} catch {
  /* storage unavailable */
}

const WINDOW_LOGICAL = { width: 1180, height: 760 };

/**
 * Neutralino takes the window size in physical pixels on Windows, so the logical size from the config is scaled up on
 * HiDPI screens. On macOS (and GTK) it is in logical units already. There only a window larger than the screen is
 * corrected: versions up to 0.1.11 made one on Retina screens, and the shell restores the size it had when it closed.
 */
async function fitWindow(): Promise<void> {
  if (NL_OS === "Windows") {
    const dpr = window.devicePixelRatio;
    if (dpr <= 1.05) return;
    await Neutralino.window.setSize({ width: Math.round(WINDOW_LOGICAL.width * dpr), height: Math.round(WINDOW_LOGICAL.height * dpr) });
  } else {
    const { width = 0, height = 0 } = await Neutralino.window.getSize();
    if (width <= screen.width && height <= screen.height) return;
    await Neutralino.window.setSize({ width: Math.min(WINDOW_LOGICAL.width, screen.availWidth), height: Math.min(WINDOW_LOGICAL.height, screen.availHeight) });
  }
  await Neutralino.window.center();
}

const root = document.getElementById("app");
if (!root) throw new Error("#app missing");
const app = new App(root);

if (hasShell()) {
  Neutralino.init();

  Neutralino.events.on("ready", async () => {
    if (!sessionStorage.getItem("uni-git.sized")) {
      sessionStorage.setItem("uni-git.sized", "1");
      await fitWindow().catch((e: Error) => uiLog(`could not size the window: ${e.message}`));
    }
    void app.start();
  });

  // The client library never reconnects: from here on the close button cannot reach this page, and native calls
  // wait forever. The backend sees the close on its own link to the shell and closes the window meanwhile; the page
  // reloads to connect again (App.onShellLost).
  Neutralino.events.on("serverOffline", () => {
    markShellLost();
    uiLog("the page lost its connection to the Neutralino shell (serverOffline)");
    void app.onShellLost();
  });

  // Hide first, then exit: WebView2 teardown takes ~300 ms and would keep the window visible otherwise.
  // A failed or hanging hide must not keep the window open.
  Neutralino.events.on("windowClose", async () => {
    app.onWindowClose();
    await Promise.race([Neutralino.window.hide().catch(() => {}), new Promise((r) => window.setTimeout(r, 300))]);
    await Neutralino.app.exit();
  });
} else {
  // Plain browser (debugging): ?port=..&token=.. from data/session.json
  void app.start();
}
