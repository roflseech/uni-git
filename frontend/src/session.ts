/**
 * Finds the running backend: the shell reads data/session.json written by the backend
 * (port + token); in a plain browser the values come from the URL (?port=..&token=..).
 *
 * The backend normally starts with the shell, as its extension. When it is gone (crashed, killed, did not live
 * through a system sleep), the page starts a replacement exactly as the shell does: the same command from
 * neutralino.config.json and the same handshake on stdin, so the new backend also gets its own link to the shell.
 */
import type { SessionInfo } from "@uni-git/shared";
import { APP_NAME } from "@uni-git/shared";
import { uiLog } from "./uilog.js";

export interface Session {
  port: number;
  token: string;
}

/** The extension id in neutralino.config.json. */
export const BACKEND_EXTENSION_ID = "dev.unigit.backend";

const POLL_MS = 100;
const TIMEOUT_MS = 30000;
/** The extension answers ~100 ms after the shell starts; with none after this long, the page starts one itself. */
const START_GRACE_MS = 3000;
/** Quick native calls answer in milliseconds; past this the page's link to the shell is taken as broken. */
const NATIVE_TIMEOUT_MS = 3000;

export function hasShell(): boolean {
  return typeof Neutralino !== "undefined" && typeof NL_PATH === "string";
}

/** The page can start a backend: inside the shell with extensions on (npm run dev runs the backend under tsx instead). */
export function canStartBackend(): boolean {
  return hasShell() && typeof NL_EXTENABLED !== "undefined" && NL_EXTENABLED === true;
}

/** The page's link to the shell is gone: neutralino.js never reconnects it, so native calls would wait forever. */
export class ShellUnavailable extends Error {
  constructor() {
    super("the window lost its connection to the shell");
  }
}

let shellLost = false;

/** Called on the client library's serverOffline event. */
export function markShellLost(): void {
  shellLost = true;
}

/** A quick native call (not a dialog) that fails instead of waiting forever on a broken link to the shell. */
export async function native<T>(call: () => Promise<T>, ms = NATIVE_TIMEOUT_MS): Promise<T> {
  if (shellLost) throw new ShellUnavailable();
  let timer = 0;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new ShellUnavailable()), ms);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

export async function findSession(onProgress: (msg: string) => void): Promise<Session> {
  const params = new URLSearchParams(location.search);
  const port = Number(params.get("port"));
  const token = params.get("token");
  if (port && token) {
    const s = { port, token };
    if (await ping(s)) return s;
    throw new Error(`backend at 127.0.0.1:${port} does not answer`);
  }

  const cached = readLocal();
  if (cached && (await ping(cached))) return cached;

  if (!hasShell()) {
    throw new Error("No backend: open the page with ?port=…&token=… (see data/session.json) or run inside the shell.");
  }

  const started = Date.now();
  let startedOwn = false;
  let lastNote = "";
  while (Date.now() - started < TIMEOUT_MS) {
    const found = await locateBackend((note) => (lastNote = note));
    if (found) return found;
    const waited = Date.now() - started;
    // No backend (the extension failed to start, or the page was reloaded after it died): start one, once.
    if (!startedOwn && waited >= START_GRACE_MS && canStartBackend()) {
      const linked = await backendLinkedToShell().catch(() => true);
      if (!linked) {
        startedOwn = true;
        onProgress("Starting backend…");
        await startBackend(null).catch((e: Error) => (lastNote = `could not start the backend: ${e.message}`));
      }
    }
    if (waited >= 3000) onProgress(lastNote || `Starting backend… ${Math.round(waited / 1000)} s`);
    await sleep(POLL_MS);
  }
  throw new Error("Backend did not start within 30 s. Is Node.js installed? See data/logs.");
}

/**
 * One look at the session files: the backend that wrote one and answers there, else null. Throws ShellUnavailable
 * when the shell does not answer (the files are read through it).
 */
export async function locateBackend(onNote?: (note: string) => void): Promise<Session | null> {
  if (!hasShell()) return null;
  for (const file of await sessionFileCandidates()) {
    const info = await readSessionFile(file);
    if (!info) continue;
    const s = { port: info.port, token: info.token };
    if (await ping(s, info.pid)) {
      writeLocal(s);
      return s;
    }
    onNote?.(`backend from ${file} is not answering, waiting…`);
  }
  return null;
}

/** The backend holds its link to the shell (the shell's own view): it is running, even if it does not answer. */
export async function backendLinkedToShell(): Promise<boolean> {
  const stats = await native(() => Neutralino.extensions.getStats());
  return stats.connected.includes(BACKEND_EXTENSION_ID);
}

/**
 * Starts a backend as the shell starts its extension. --shell-pid makes it exit with the shell even if this page
 * never connects; --replacing only goes to its log.
 */
export async function startBackend(replacing: number | null): Promise<void> {
  const config = (await native(() => Neutralino.app.getConfig())) as { extensions?: Record<string, unknown>[] };
  const ext = config.extensions?.find((e) => e["id"] === BACKEND_EXTENSION_ID);
  const key = NL_OS === "Windows" ? "commandWindows" : NL_OS === "Darwin" ? "commandDarwin" : "commandLinux";
  const template = ext?.[key] ?? ext?.["command"];
  if (typeof template !== "string" || !NL_PATH) throw new Error("no backend command in neutralino.config.json");
  const command =
    template.split("${NL_PATH}").join(NL_PATH) + (NL_PID ? ` --shell-pid ${NL_PID}` : "") + (replacing ? ` --replacing ${replacing}` : "");
  const proc = await native(() => Neutralino.os.spawnProcess(command, { cwd: NL_PATH }));
  // The handshake the shell writes to its extensions; the connect token is the second half of the access token.
  const token = shellToken();
  const handshake = { nlPort: String(NL_PORT ?? ""), nlToken: token, nlConnectToken: token.split(".")[1] ?? "", nlExtensionId: BACKEND_EXTENSION_ID };
  await native(() => Neutralino.os.updateSpawnedProcess(proc.id, "stdIn", JSON.stringify(handshake)));
  await native(() => Neutralino.os.updateSpawnedProcess(proc.id, "stdInEnd"));
  uiLog(`the window started a backend (process ${proc.pid})${replacing ? ` in place of ${replacing}` : ""}`);
  watchExit(proc.id, proc.pid);
}

/**
 * Stops a hung backend before its replacement starts. Left running, it would exit later and take the replacement's
 * registration with the shell along (the shell tracks extensions by id), and the two would share the data folder.
 * Its git processes are left to finish, as after a crash.
 */
export async function stopBackendProcess(pid: number): Promise<void> {
  const command = NL_OS === "Windows" ? `taskkill /F /PID ${pid}` : `kill -9 ${pid}`;
  const result = await native(() => Neutralino.os.execCommand(command), 5000);
  uiLog(`stopped the backend ${pid}, which hung (exit code ${result.exitCode})`);
}

/**
 * Restarts the app after an update. On macOS app.restartProcess() does not work for an app opened from its bundle: the
 * new shell is a child of the old one, and when an app exits, macOS terminates everything it started, the new window's
 * backend and web page included (the page comes back without its token: "cannot connect with the framework core").
 * So the bundle is opened again through Launch Services, which makes the new shell an app of its own.
 */
export async function restartShell(): Promise<void> {
  const bundle = NL_OS === "Darwin" ? await macBundle().catch(() => null) : null;
  if (bundle) {
    // -n: a new instance, while this one is still there
    const r = await Neutralino.os.execCommand(`open -n ${shellQuote(bundle)}`);
    if (r.exitCode === 0) return Neutralino.app.exit();
    uiLog(`open -n ${bundle} failed (exit code ${r.exitCode}): ${r.stdErr.trim()}`);
  }
  await Neutralino.app.restartProcess();
}

/** The .app this shell was opened from (install.sh writes a launcher bundle); null when started from a terminal. */
async function macBundle(): Promise<string | null> {
  const r = await native(() => Neutralino.os.execCommand(`lsappinfo info -only bundlepath ${NL_PID}`));
  return /="(\/.+\.app)\/?"/.exec(r.stdOut)?.[1] ?? null;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Reported to the next backend's log: a replacement that exits at once (node missing, a broken bundle). */
function watchExit(id: number, pid: number): void {
  const onEvent = (e: CustomEvent<{ id: number; action: string; data: unknown }>) => {
    if (e.detail?.id !== id || e.detail.action !== "exit") return;
    void Neutralino.events.off("spawnedProcess", onEvent);
    uiLog(`the backend the window started (pid ${pid}) exited with code ${String(e.detail.data)}`);
  };
  void Neutralino.events.on("spawnedProcess", onEvent);
}

function shellToken(): string {
  const injected = (window as { NL_TOKEN?: string }).NL_TOKEN;
  try {
    return injected || sessionStorage.getItem("NL_TOKEN") || "";
  } catch {
    return injected ?? "";
  }
}

let candidates: Promise<string[]> | null = null;

function sessionFileCandidates(): Promise<string[]> {
  candidates ??= findCandidates().catch((e: unknown) => {
    candidates = null;
    throw e;
  });
  return candidates;
}

async function findCandidates(): Promise<string[]> {
  const list = [`${NL_PATH}/data/session.json`];
  const env = (name: string) => native(() => Neutralino.os.getEnv(name));
  try {
    const os = typeof NL_OS === "string" ? NL_OS : "";
    if (os === "Darwin") {
      const home = await env("HOME");
      if (home) list.push(`${home}/Library/Application Support/${APP_NAME}/session.json`);
    } else if (os === "Windows") {
      const local = await env("LOCALAPPDATA");
      if (local) list.push(`${local}\\${APP_NAME}\\session.json`);
    } else {
      const xdg = await env("XDG_DATA_HOME");
      const home = await env("HOME");
      list.push(`${xdg || `${home}/.local/share`}/${APP_NAME}/session.json`);
    }
  } catch (e) {
    if (e instanceof ShellUnavailable) throw e;
    /* env lookup failed: the app-local candidate is enough */
  }
  return list;
}

async function readSessionFile(path: string): Promise<SessionInfo | null> {
  try {
    const text = await native(() => Neutralino.filesystem.readFile(path));
    const info = JSON.parse(text) as SessionInfo;
    if (typeof info.port === "number" && typeof info.token === "string") return info;
  } catch (e) {
    if (e instanceof ShellUnavailable) throw e;
    /* not there yet */
  }
  return null;
}

async function ping(s: Session, expectPid?: number): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 700);
  try {
    const r = await fetch(`http://127.0.0.1:${s.port}/ping`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.token}` },
      signal: ctrl.signal,
    });
    if (!r.ok) return false;
    const body = (await r.json()) as { pid?: number };
    return expectPid === undefined || body.pid === expectPid;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

const LOCAL_KEY = "uni-git.session";

function readLocal(): Session | null {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    return s.port && s.token ? s : null;
  } catch {
    return null;
  }
}

function writeLocal(s: Session): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(s));
  } catch {
    /* storage may be unavailable */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
