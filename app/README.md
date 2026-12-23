# app — Neutralino shell

Only the shell lives here: `neutralino.config.json`, the downloaded binaries in `bin/` and client library in `client/`
(both from `npm run neu:update`), `resources/`, which is the **build output of `../frontend`** (Vite writes there), and
`extensions/backend/`, where `npm run build -w backend` puts the bundled backend (`main.js`; `run.sh` is committed).
Nothing in `resources/` or `extensions/backend/main.js` is edited by hand.

- The client library is loaded as a classic `<script src="./js/neutralino.js">` (the Vite build copies it from `client/`).
  Do not switch to the ESM npm package `@neutralinojs/lib` for runtime: bundled through Vite its `init()` fails inside
  the shell (NL_* globals are not visible to it). The package stays as a devDependency for types only.

- `exitProcessOnClose` is off on purpose: the frontend hides the window first and then calls `app.exit()`,
  otherwise WebView2 teardown keeps the window on screen for ~300 ms.
- Window size is in physical pixels on Windows only: there the frontend rescales it by `devicePixelRatio` on start. On
  macOS (and GTK) it is in logical units; scaling it made a 2360 pt window on a 1470 pt Retina screen. The shell restores
  the last size (`.tmp/window_state.config.json`), so a window larger than the screen is brought back to the default.

## Backend as an extension

`enableExtensions` + `extensions[]` start the Node backend with the shell: `node "${NL_PATH}/extensions/backend/main.js"`
on Windows, `/bin/sh "${NL_PATH}/extensions/backend/run.sh"` on macOS/Linux (GUI apps start with a minimal PATH, the
script looks for node in Homebrew/nvm/fnm/volta locations). `neu build` copies `extensions/` into `dist/` (`.map` files
are excluded by `cli.extensionsExclude`).

- The shell writes the handshake JSON to the extension's stdin **without a trailing newline**.
- The backend writes `data/session.json` (port + token) next to the app; the frontend polls it through the Neutralino
  filesystem API. The shell swallows the extension's stdout, so the backend logs to `data/logs/backend.log`.
- Shutdown: the frontend calls `/shutdown` on `windowClose` and passes the shell pid (`NL_PID`) when it connects to
  the events socket; the backend polls that pid every 250 ms and exits as soon as the shell is gone (measured: ~220 ms
  after a force kill). The 15 s no-client timeout applies only when the pid is unknown (page opened in a browser).
  Node does not report the extension socket closing when the shell exits (Windows): rely on the pid, not on that socket.
- Stuck close: `neutralino.js` never reconnects its socket to the shell, and once that socket drops the page gets no
  `windowClose`, so with `exitProcessOnClose: false` the X button does nothing. The shell also sends its events to
  extensions, so the backend (`backend/src/shellLink.ts`) sees `windowClose` too. If the shell is still alive 1.5 s
  later, the backend calls `window.hide` + `app.exit` itself (with `nlToken` from the handshake), and kills the shell pid
  as the last resort. Shell events and the page's `/log` lines (`serverOffline`, uncaught errors) go to `backend.log`.
- Dev mode (`npm run dev`) runs the shell with `--enable-extensions=false` and the backend under `tsx watch` instead,
  with `--data-dir ../app/data` so both modes share the same `data/`.

## When the backend or a link dies

Seen in the field: after a system sleep the backend was gone without a trace (no log line, no crash report: libuv sets
`SEM_NOGPFAULTERRORBOX`, so Windows records nothing) and the window stayed "offline" for good. The shell never restarts
an extension, so the page does it (`frontend/src/api.ts`, `frontend/src/session.ts`):

- The events socket is reopened on close. If the backend at the known address does not answer, `data/session.json` is
  read again (another backend may have taken over; `npm run dev` restarts land here too). If none answers for 2.5 s and
  `extensions.getStats()` shows the backend is no longer linked to the shell, the page starts one: the command from
  `app.getConfig()` with `${NL_PATH}` substituted, through `os.spawnProcess`, plus the shell's handshake on stdin
  (`nlConnectToken` is the second half of `NL_TOKEN`, as `neutralino.js` uses it), so the new backend links to the
  shell as the same extension id. It gets `--shell-pid` (exit with the shell; exit after 60 s if no window connects).
  Measured: ~4.5 s from the kill to a working window.
- An open socket is pinged every 10 s while visible, and at once after a sleep (a gap in the page's timers), on focus
  and on `visibilitychange`. Two misses close it; a backend still linked to the shell gets 10 s more, then the page
  kills it (`taskkill /F` / `kill -9`) before starting another. Otherwise its later exit unregisters the replacement:
  the shell keeps extensions in a map by id and erases by id on any disconnect.
- Requests in flight to a backend that is given up are aborted; calls made while reconnecting wait up to 15 s for it.
  A new backend (another pid in `hello`) makes the page fetch config, status and the repository watcher again.
- A page-started process's stdout and stderr become `spawnedProcess` events for the page **and every extension**. So
  a backend started with `--shell-pid` writes nothing to the console, and `shellLink.ts` ignores those events:
  logging them fed the log back into itself.
- The page's own link to the shell (`serverOffline`): native calls would wait forever and no backend could be started,
  so the page reloads once the shell still serves its files. The token survives in `sessionStorage`; repository, view
  and commit message are kept.
- `backend.log` now shows exit codes, uncaught errors and `running again after a … pause (system sleep or a blocked
  event loop)`: the next time a backend dies, the log tells whether it lived through the sleep.

`npm run dist` at the repo root builds everything and runs `neu build` → `app/dist/uni-git/`.

## Version and updates

- `version` here stays at major.minor.0 (`package.json` gives major.minor): `neu build` writes it into the Windows exe,
  so a fixed value keeps the exe byte-identical across releases and the updater never downloads it again. The full
  version (`0.1.<build>`) lives in the backend bundle (`UNI_GIT_VERSION` → esbuild `define`, see `backend/src/version.ts`).
- Neutralino's own `updater` API is not used: it rewrites only `resources.neu`, in place and unverified, and never the
  backend in `extensions/`. The backend updates every file (`backend/src/updater.ts`); replacing files while the app runs
  is fine because the shell keeps `resources.neu` in memory and a running exe can be renamed on Windows.
- A restart for an update must stop the backend before `Neutralino.app.restartProcess()`: the new shell's backend exits at
  once while an old one still answers on `data/session.json`.
- macOS: `Neutralino.app.restartProcess()` starts the new shell as a child of the old one, and when an app opened from its
  bundle exits, macOS terminates everything it started (`loginwindow`: "still had subordinate processes … terminating its
  subordinates"), about a second later: the new backend gets SIGTERM and WebKit reloads the page, which has lost its
  one-time token and shows `NE_CL_IVCTOKN`. So `restartShell()` (`frontend/src/session.ts`) runs `open -n` on the bundle.
- The mac_arm64 binary is already signed ad hoc by the linker. Do not sign it again after download: that changes its
  checksum, and the updater then "repairs" it and asks for a restart at every start.
