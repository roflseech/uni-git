/**
 * uni-git backend: a Node process next to the Neutralino shell.
 *
 * Starts a local HTTP/WS server with a random port and token, writes both to data/session.json for the
 * shell to read, and exits together with the shell (Neutralino extension link, parent watchdog, /shutdown). The
 * extension link also closes the window when the page cannot (see shellLink.ts).
 */
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { API_VERSION, APP_NAME, type SessionInfo } from "@uni-git/shared";
import { Backend } from "./server.js";
import { ShellLink, type ShellHandshake } from "./shellLink.js";
import { APP_VERSION } from "./version.js";

const startedAt = Date.now();
/** The bundle runs from <app>/extensions/backend/main.js; the installed app is two levels up. */
const bundleDir = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(bundleDir, "../..");

let logFile: string | null = null;
/**
 * Started by the window as a replacement (--shell-pid): the shell turns this process's stdout into spawnedProcess
 * events for the page and for every extension, this one included, so console output would echo back without end.
 */
const startedByWindow = process.argv.some((a) => a === "--shell-pid" || a.startsWith("--shell-pid="));

/**
 * data/logs/backend.log, then the console (the shell swallows the extension's stdout). The file goes first: a console
 * write that blocks or fails must not cost the line that explains it.
 */
function log(msg: string): void {
  if (logFile) {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      /* logging is best effort */
    }
  }
  if (startedByWindow) return;
  try {
    console.log(`[${APP_NAME} backend] ${msg}`);
  } catch {
    /* no console */
  }
}

function describeError(e: unknown): string {
  return e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e);
}

function formatGap(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/** How often the pause detector ticks, and the gap that counts as "the process did not run". */
const TICK_MS = 5000;
const PAUSE_LOG_MS = 30000;
/** A backend the window started as a replacement exits if no window connects to it within this time. */
const REPLACEMENT_CLIENT_WAIT_MS = 60000;
const MAX_STRAY_ERRORS = 50;

function openLog(dataDir: string): void {
  try {
    const dir = join(dataDir, "logs");
    mkdirSync(dir, { recursive: true });
    logFile = join(dir, "backend.log");
    // keep the log small: start over when it grows past ~1 MB
    try {
      if (statSync(logFile).size > 1024 * 1024) unlinkSync(logFile);
    } catch {
      /* no file yet */
    }
  } catch {
    logFile = null;
  }
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i >= 0) return process.argv[i + 1];
  const pref = process.argv.find((a) => a.startsWith(`${name}=`));
  return pref ? pref.slice(name.length + 1) : undefined;
}

/** data/ next to the app; falls back to the user profile when that folder is read-only (macOS /Applications). */
function resolveDataDir(): string {
  const explicit = argValue("--data-dir") ?? process.env["UNI_GIT_DATA_DIR"];
  const candidates = [explicit, join(appDir, "data")].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    const dir = resolve(c);
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      return dir;
    } catch {
      /* try next */
    }
  }
  const fallback =
    process.platform === "win32"
      ? join(process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"), APP_NAME)
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", APP_NAME)
        : join(process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share"), APP_NAME);
  mkdirSync(fallback, { recursive: true });
  return fallback;
}

async function pingExisting(file: string): Promise<SessionInfo | null> {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as SessionInfo;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 800);
    try {
      const r = await fetch(`http://127.0.0.1:${s.port}/ping`, {
        method: "POST",
        headers: { Authorization: `Bearer ${s.token}` },
        signal: ctrl.signal,
      });
      if (!r.ok) return null;
      const body = (await r.json()) as { pid?: number };
      return body.pid === s.pid ? s : null;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}

/** Neutralino writes one JSON line to stdin when it spawns us as an extension. */
function readExtensionHandshake(): Promise<ShellHandshake | null> {
  return new Promise((done) => {
    if (process.stdin.isTTY) {
      done(null);
      return;
    }
    let buf = "";
    let finished = false;
    const finish = (v: ShellHandshake | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.pause();
      done(v);
    };
    const timer = setTimeout(() => finish(null), 3000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buf += chunk;
      // Neutralino writes one JSON object; accept it with or without a trailing newline.
      const nl = buf.indexOf("\n");
      const candidate = (nl >= 0 ? buf.slice(0, nl) : buf).trim();
      if (!candidate.startsWith("{") || !candidate.endsWith("}")) return;
      try {
        const j = JSON.parse(candidate) as Record<string, unknown>;
        if (j["nlPort"] && j["nlConnectToken"] && j["nlExtensionId"]) {
          const hs: ShellHandshake = { nlPort: String(j["nlPort"]), nlConnectToken: String(j["nlConnectToken"]), nlExtensionId: String(j["nlExtensionId"]) };
          if (j["nlToken"]) hs.nlToken = String(j["nlToken"]);
          finish(hs);
          return;
        }
      } catch {
        return; // incomplete, wait for more
      }
      log(`stdin JSON is not a Neutralino handshake: ${candidate.slice(0, 160)}`);
      finish(null);
    });
    process.stdin.on("end", () => {
      log(`stdin ended${buf ? ` after ${buf.length} bytes` : " without data"}`);
      finish(null);
    });
    process.stdin.on("error", (e) => {
      log(`stdin error: ${(e as Error).message}`);
      finish(null);
    });
  });
}

async function main(): Promise<void> {
  const dataDir = resolveDataDir();
  openLog(dataDir);
  const sessionFile = join(dataDir, "session.json");

  const alive = await pingExisting(sessionFile);
  if (alive) {
    log(`another backend already serves ${dataDir} (pid ${alive.pid}, port ${alive.port}); exiting`);
    process.exit(0);
  }

  const token = randomBytes(24).toString("hex");
  let shuttingDown = false;
  let shell: ShellLink | null = null;
  const shutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down: ${reason}`);
    backend.close();
    try {
      const cur = JSON.parse(readFileSync(sessionFile, "utf8")) as SessionInfo;
      if (cur.pid === process.pid) unlinkSync(sessionFile);
    } catch {
      /* nothing to clean */
    }
    // While the window is closing, stay until the shell is gone: if the page fails to exit it, the link does.
    void (shell?.shellExit() ?? Promise.resolve()).finally(() => setTimeout(() => process.exit(0), 50).unref());
  };

  // The window starts a replacement itself when its backend is gone (see frontend/src/api.ts): it passes the shell's
  // pid so this process exits with the shell even if no window ever connects to it.
  const argShellPid = Number(argValue("--shell-pid")) || null;
  const replacing = Number(argValue("--replacing")) || null;
  let shellPid: number | null = argShellPid;
  const backend = new Backend({
    dataDir,
    appDir,
    version: APP_VERSION,
    token,
    startedAt,
    log,
    onShutdownRequest: (reason) => shutdown(reason),
    onShellPid: (pid) => {
      if (shellPid === pid) return;
      shellPid = pid;
      log(`watching shell process ${pid}`);
    },
    isShellAlive: () => (shellPid === null ? null : isAlive(shellPid)),
  });
  const port = await backend.listen();

  const session: SessionInfo = { apiVersion: API_VERSION, port, token, pid: process.pid, startedAt };
  writeFileSync(sessionFile, JSON.stringify(session), "utf8");
  log(`${APP_NAME} ${APP_VERSION} listening on 127.0.0.1:${port}, data in ${dataDir}, ${Date.now() - startedAt} ms after start`);
  if (argShellPid !== null) {
    log(
      `started by the window (shell ${argShellPid})${replacing ? ` in place of backend ${replacing}, which stopped answering` : ""}`,
    );
    setTimeout(() => {
      if (!backend.hadClient) shutdown(`no window connected within ${REPLACEMENT_CLIENT_WAIT_MS / 1000} s`);
    }, REPLACEMENT_CLIENT_WAIT_MS).unref();
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // Keep serving after a stray error, but leave a trace: the window can only report "offline". The first few only:
  // the log is trimmed at start, and an error in a loop must not fill the disk meanwhile.
  let strayErrors = 0;
  const stray = (kind: string, e: unknown) => {
    if (++strayErrors <= MAX_STRAY_ERRORS) log(`${kind}: ${describeError(e)}`);
    else if (strayErrors === MAX_STRAY_ERRORS + 1) log(`more uncaught errors follow; not logged`);
  };
  process.on("uncaughtException", (e) => stray("uncaught exception", e));
  process.on("unhandledRejection", (e) => stray("unhandled rejection", e));
  process.on("exit", (code) => log(`process exits with code ${code}`));

  // A long gap between ticks means this process did not run: the computer slept, or the event loop was blocked.
  // Logged so backend.log shows whether a backend lived through a sleep.
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > PAUSE_LOG_MS) log(`running again after a ${formatGap(gap)} pause (system sleep or a blocked event loop)`);
  }, TICK_MS).unref();

  // Watchdogs. The shell's own pid comes from the UI (NL_PID) because on Windows our parent is the cmd.exe
  // wrapper, which outlives the shell. Poll it often: the backend must not outlive the window noticeably.
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const parent = process.ppid;
  setInterval(() => {
    if (!isAlive(parent)) shutdown("parent process exited");
    if (shellPid !== null && !isAlive(shellPid)) shutdown(`shell process ${shellPid} exited`);
  }, 250).unref();

  // Neutralino extension link: the shell closes the socket when it exits.
  const hs = await readExtensionHandshake();
  log(
    hs
      ? `extension handshake received (shell port ${hs.nlPort}, id ${hs.nlExtensionId})`
      : `no extension handshake on stdin (isTTY=${String(process.stdin.isTTY)}), relying on client presence and parent watchdog`,
  );
  if (hs) {
    if (!hs.nlToken) log("the shell sent no access token: a stuck window can only be closed by killing it");
    try {
      shell = new ShellLink({
        handshake: hs,
        log,
        onClosed: (reason) => shutdown(reason),
        shellPid: () => shellPid,
        isAlive,
      });
      shell.connect();
    } catch (e) {
      log(`shell link unavailable: ${(e as Error).message}`);
    }
  }

  // Dev convenience: remove a stale session file left by a crashed run of a different pid.
  if (!existsSync(sessionFile)) writeFileSync(sessionFile, JSON.stringify(session), "utf8");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
