/**
 * Calls to the backend (HTTP) and its event stream (WebSocket), kept alive on its own.
 *
 * Whatever happens to the backend (crash, kill, a system sleep it does not survive, a hang), the window must not
 * stay "offline": a dropped socket is reopened; if the backend at the known address is gone, the session files are
 * read again (another backend may have taken over); if none answers, the page starts a new one through the shell
 * (session.ts). An open socket does not prove the backend answers, so it is pinged now and then, and at once after
 * the computer wakes up.
 */
import type { Api, ApiRoute, ServerEvent } from "@uni-git/shared";
import { ShellUnavailable, backendLinkedToShell, canStartBackend, locateBackend, startBackend, stopBackendProcess, type Session } from "./session.js";

/** The toolbar shows anything but "connected". */
export type LinkState = "connected" | "reconnecting" | "restarting";

export interface ConnectionHooks {
  onEvent: (e: ServerEvent) => void;
  onState: (state: LinkState) => void;
  /** Restoring the connection needs the shell, and the page's own link to it is gone. */
  onShellLost: () => void;
}

/** Pause between reconnect attempts: quick at first, then every 2 s. */
const RETRY_MS = [250, 500, 1000, 2000];
/** Unreachable this long and without its link to the shell: the backend is gone, start a new one. */
const START_AFTER_MS = 2500;
/** Still linked to the shell, but not answering for this long: hung, start a new one anyway. */
const START_HUNG_AFTER_MS = 10000;
/** A started backend gets this long to come up before another one is started. */
const START_AGAIN_MS = 20000;
/** An open socket is checked this often while the window is visible, and at once after a sleep. */
const CHECK_EVERY_MS = 10000;
const CHECK_TIMEOUT_MS = 4000;
const WATCH_TICK_MS = 2000;
/** A gap this long between watchdog ticks means timers did not run: the computer slept. */
const WAKE_GAP_MS = 15000;
/** A hung backend accepts the TCP connection but never answers the upgrade. */
const OPEN_TIMEOUT_MS = 3000;
/** A call made while the connection is being restored waits this long for it, then tries anyway. */
const CALL_WAIT_MS = 15000;
const MAX_PENDING_LOGS = 50;

export class ApiClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private hooks: ConnectionHooks | null = null;
  /** Since when the backend has not been reachable; null while connected and before the first connection. */
  private downSince: number | null = null;
  private recovering = false;
  private waiters: (() => void)[] = [];
  /** When the page last started a backend. */
  private startedAt = 0;
  /** pid of the backend from its hello, for its replacement's log */
  private backendPid: number | null = null;
  private checking = false;
  private lastCheck = 0;
  private misses = 0;
  private pendingLogs: string[] = [];
  /** Ends the current pause of the reconnect loop. */
  private wakeRecovery: (() => void) | null = null;
  /** Requests to the current backend; aborted when it is given up, so nothing waits on a hung one forever. */
  private inflight = new AbortController();

  /** shellPid: NL_PID of the Neutralino shell, so the backend can exit the moment the shell is gone. */
  constructor(
    private session: Session,
    private readonly shellPid: number | null = null,
  ) {}

  async call<R extends ApiRoute>(route: R, body: Api[R]["req"]): Promise<Api[R]["res"]> {
    const r = await this.request(route, body);
    return (await json(route, r)) as Api[R]["res"];
  }

  /** For the routes that answer with raw bytes instead of JSON. */
  async bytes<R extends ApiRoute>(route: R, body: Api[R]["req"]): Promise<ArrayBuffer> {
    return (await this.request(route, body)).arrayBuffer();
  }

  private async request<R extends ApiRoute>(route: R, body: Api[R]["req"]): Promise<Response> {
    if (this.downSince !== null) await this.whenConnected(CALL_WAIT_MS);
    let r: Response;
    try {
      r = await this.post(route, JSON.stringify(body), { signal: this.inflight.signal });
    } catch {
      // Nothing answered: the backend may be gone before the socket noticed.
      void this.check();
      throw new Error("The backend is not answering, reconnecting…");
    }
    if (!r.ok) {
      const err = (await json(route, r)) as { error?: string };
      throw new Error(err.error ?? `${route} failed (${r.status})`);
    }
    return r;
  }

  private post(route: string, body: string | null, init: RequestInit = {}): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.session.port}${route}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.session.token}`, ...(body === null ? {} : { "Content-Type": "application/json" }) },
      body,
      ...init,
    });
  }

  /** Answers within timeoutMs? A refused connection takes about a second to fail on Windows, so a short timeout decides. */
  async alive(timeoutMs = 200): Promise<boolean> {
    try {
      const r = await this.post("/ping", null, { signal: AbortSignal.timeout(timeoutMs) });
      return r.ok;
    } catch {
      return false;
    }
  }

  /** Fire-and-forget line for data/logs/backend.log; kept while the backend is away and sent to the next one. */
  log(message: string): void {
    if (!this.ws) {
      this.keepLog(message);
      return;
    }
    this.post("/log", JSON.stringify({ message })).catch(() => this.keepLog(message));
  }

  private keepLog(message: string): void {
    if (this.pendingLogs.length < MAX_PENDING_LOGS) this.pendingLogs.push(message);
  }

  /** Fire-and-forget shutdown used while the window is closing; nothing is restored after it. */
  shutdown(): void {
    this.closed = true;
    try {
      fetch(`http://127.0.0.1:${this.session.port}/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.session.token}` },
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* closing anyway */
    }
  }

  connectEvents(hooks: ConnectionHooks): void {
    this.hooks = hooks;
    this.watch();
    void this.recover();
  }

  /** The toolbar's "reconnecting" chip: try now instead of waiting for the next attempt. */
  retryNow(): void {
    if (this.ws) void this.check(true);
    else this.nudge();
  }

  /** Cuts the pause between reconnect attempts short (or starts them): a hidden page's timers may run once a minute. */
  private nudge(): void {
    const wake = this.wakeRecovery;
    this.wakeRecovery = null;
    if (wake) wake();
    else void this.recover();
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        if (this.wakeRecovery === done) this.wakeRecovery = null;
        resolve();
      };
      const timer = window.setTimeout(done, ms);
      this.wakeRecovery = done;
    });
  }

  close(): void {
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) drop(ws);
    this.release();
  }

  // ───────────── connection ─────────────

  /** Until the socket is open again: reopen it, find a backend that took over, or start one. */
  private async recover(): Promise<void> {
    if (this.recovering || this.closed || this.ws) return;
    this.recovering = true;
    try {
      for (let attempt = 0; !this.closed; attempt++) {
        if (await this.open()) return;
        if (this.closed) return;
        if (this.downSince === null) {
          // the first connection failed: the backend vanished right after it was found
          this.downSince = Date.now();
          this.hooks?.onState("reconnecting");
        }
        try {
          // A backend that answers there is either this one (open the socket again) or one that took over.
          const found = await locateBackend();
          if (found && (found.port !== this.session.port || found.token !== this.session.token)) {
            this.session = found;
            continue;
          }
          // a started backend is up in a second or two: look for it often again
          if (!found && (await this.startIfGone())) attempt = 0;
        } catch (e) {
          if (e instanceof ShellUnavailable) this.hooks?.onShellLost();
        }
        await this.pause(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] ?? 2000);
      }
    } finally {
      this.recovering = false;
    }
  }

  /** Starts a backend when the old one is evidently gone, at most once per START_AGAIN_MS; true when it did. */
  private async startIfGone(): Promise<boolean> {
    if (!canStartBackend() || this.downSince === null) return false;
    const down = Date.now() - this.downSince;
    if (down < START_AFTER_MS || Date.now() - this.startedAt < START_AGAIN_MS) return false;
    // Still linked to the shell means still running: give a busy backend time before calling it hung.
    const linked = await backendLinkedToShell();
    if (linked && down < START_HUNG_AFTER_MS) return false;
    this.startedAt = Date.now();
    this.hooks?.onState("restarting");
    if (linked && this.backendPid !== null) await stopBackendProcess(this.backendPid).catch(() => {});
    await startBackend(this.backendPid);
    return true;
  }

  /** Opens the events socket: true once open, false when refused, closed or not upgraded within OPEN_TIMEOUT_MS. */
  private open(): Promise<boolean> {
    return new Promise((resolve) => {
      const pid = this.shellPid ? `&shellPid=${this.shellPid}` : "";
      let ws: WebSocket;
      try {
        ws = new WebSocket(`ws://127.0.0.1:${this.session.port}/events?token=${this.session.token}${pid}`);
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(ok);
      };
      const timer = window.setTimeout(() => {
        drop(ws);
        settle(false);
      }, OPEN_TIMEOUT_MS);
      ws.onopen = () => {
        if (settled || this.closed) {
          drop(ws);
          settle(false);
          return;
        }
        this.adopt(ws);
        settle(true);
      };
      ws.onclose = () => settle(false);
      ws.onerror = () => settle(false);
    });
  }

  private adopt(ws: WebSocket): void {
    this.ws = ws;
    ws.onmessage = (m) => this.onMessage(m);
    ws.onclose = () => this.lost(ws);
    ws.onerror = () => this.lost(ws);
    this.downSince = null;
    this.misses = 0;
    this.lastCheck = Date.now();
    this.hooks?.onState("connected");
    this.release();
    for (const line of this.pendingLogs.splice(0)) this.log(line);
  }

  private onMessage(m: MessageEvent): void {
    let e: ServerEvent;
    try {
      e = JSON.parse(String(m.data)) as ServerEvent;
    } catch {
      return; // ignore malformed
    }
    if (e.type === "hello") this.backendPid = e.pid;
    this.hooks?.onEvent(e);
  }

  /** The socket closed, failed, or its backend stopped answering. */
  private lost(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    drop(ws);
    if (this.closed) return;
    this.inflight.abort();
    this.inflight = new AbortController();
    this.downSince ??= Date.now();
    this.hooks?.onState("reconnecting");
    void this.recover();
  }

  /**
   * An open socket can hide a backend that no longer answers (hung, or gone without the socket noticing): ping it,
   * and give the socket up after two misses in a row.
   */
  private async check(force = false): Promise<void> {
    const ws = this.ws;
    if (!ws || this.closed || this.checking) return;
    if (!force && Date.now() - this.lastCheck < 1000) return;
    this.checking = true;
    this.lastCheck = Date.now();
    try {
      if (await this.alive(CHECK_TIMEOUT_MS)) {
        this.misses = 0;
        return;
      }
      if (this.ws !== ws) return;
      if (++this.misses < 2) {
        this.lastCheck = 0; // again on the next tick
        return;
      }
      this.lost(ws);
    } finally {
      this.checking = false;
    }
  }

  /** Periodic check while visible, and an immediate one after a sleep, on focus, on becoming visible or online. */
  private watch(): void {
    let last = Date.now();
    window.setInterval(() => {
      const now = Date.now();
      const slept = now - last > WAKE_GAP_MS;
      last = now;
      if (slept) void this.check(true);
      else if (now - this.lastCheck >= CHECK_EVERY_MS && document.visibilityState === "visible") void this.check();
    }, WATCH_TICK_MS);
    const soon = () => (this.ws ? void this.check() : this.nudge());
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && soon());
    document.addEventListener("resume", soon);
    window.addEventListener("focus", soon);
    window.addEventListener("online", soon);
  }

  private whenConnected(ms: number): Promise<void> {
    if (this.downSince === null || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      }, ms);
      this.waiters.push(done);
    });
  }

  private release(): void {
    for (const w of this.waiters.splice(0)) w();
  }
}

async function json(route: string, r: Response): Promise<unknown> {
  const text = await r.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${route}: invalid response`);
  }
}

/** Closes a socket we no longer listen to (its late events must not count). */
function drop(ws: WebSocket): void {
  ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
  try {
    ws.close();
  } catch {
    /* already closed */
  }
}
