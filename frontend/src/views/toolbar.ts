import type { JobInfo } from "@uni-git/shared";
import type { App } from "../app.js";
import { cls, h } from "../dom.js";
import { elapsed } from "../format.js";
import { taskCodeFromBranch, taskLink } from "@uni-git/shared";

export function renderToolbar(app: App): HTMLElement[] {
  const s = app.state;
  const repo = app.repo;
  const busy = app.isBusy();
  const ready = s.boot === "ready";
  const hasRepo = ready && !!repo;
  const off = !hasRepo || busy;
  const st = s.status;

  const btn = (label: string, opts: { onclick?: () => void; disabled?: boolean; primary?: boolean; caret?: boolean; count?: string | undefined; menu?: string; title?: string | undefined }) =>
    h(
      "button",
      {
        class: cls("btn", opts.primary && "primary"),
        disabled: opts.disabled === true,
        onclick: opts.onclick,
        title: opts.title,
        "data-menu-button": opts.menu,
      },
      label,
      opts.count ? h("span", { class: "count" }, opts.count) : null,
      opts.caret ? h("span", { class: "caret" }, "▼") : null,
    );

  const branchName = st ? (st.branch ?? (st.head ? `detached ${st.head.slice(0, 7)}` : "no commits yet")) : "";
  const ab: string[] = [];
  if (st && st.ahead) ab.push(`↑${st.ahead}`);
  if (st && st.behind) ab.push(`↓${st.behind}`);
  // relation to the main branch is always visible (plan: "questions about branches")
  const vsMain: string[] = [];
  if (st?.mainBranch && st.mainBranch !== st.branch && (st.aheadOfMain !== undefined || st.behindMain !== undefined)) {
    if (st.aheadOfMain) vsMain.push(`↑${st.aheadOfMain}`);
    if (st.behindMain) vsMain.push(`↓${st.behindMain}`);
    if (!vsMain.length) vsMain.push("=");
  }

  const split = (main: HTMLElement, menu: "pull" | "push", title: string) =>
    h(
      "span",
      { class: "split" },
      main,
      h(
        "button",
        { class: "btn caretbtn", disabled: off, "data-menu-button": menu, title, onclick: () => app.store.set({ openMenu: s.openMenu === menu ? null : menu, contextMenu: null }) },
        h("span", { class: "caret" }, "▼"),
      ),
    );

  // Three clusters that wrap as whole units in a narrow window (style.css, "toolbar"): settings, git operations,
  // Open + the current branch. Nothing wraps inside a cluster, so buttons neither overlap nor leave the window.
  const group = (klass: string, ...children: (HTMLElement | null)[]) => h("div", { class: cls("tb-group", klass) }, ...children);
  return [
    h(
      "div",
      { class: "tb-clip" },
      h(
        "div",
        { class: "tb-flow" },
        group(
          "tb-settings",
          btn("Repositories", { caret: true, disabled: !ready, menu: "repos", onclick: () => app.store.set({ openMenu: s.openMenu === "repos" ? null : "repos", contextMenu: null }) }),
          // settings write .git/config directly: not while an operation of this repository runs
          btn("Repo Settings", { disabled: off, title: hasRepo && busy ? "Repository is busy" : undefined, onclick: () => void app.openRepoSettings() }),
          btn("Global Settings", { disabled: !ready, onclick: () => void app.openGlobalSettings() }),
        ),
        group(
          "tb-ops",
          btn("Fetch", { disabled: off, onclick: () => app.fetch() }),
          split(btn("Pull", { disabled: off, onclick: () => app.pull(), count: st?.behind ? `↓${st.behind}` : undefined }), "pull", "Discard changes and pull"),
          split(btn("Push", { disabled: off, onclick: () => app.push(), count: st?.ahead ? `↑${st.ahead}` : undefined }), "push", "Force push, push tags"),
          btn("Commit", { primary: true, disabled: off, onclick: () => app.setView("changes") }),
          btn("Branch", { caret: true, disabled: off, menu: "merge", title: "New branch, merge with main, checks", onclick: () => app.store.set({ openMenu: s.openMenu === "merge" ? null : "merge", contextMenu: null, menuHover: null }) }),
        ),
        group(
          "tb-right",
          btn("Open", {
            caret: true,
            disabled: !hasRepo,
            menu: "open",
            title: `Open the repository or its group folder in ${app.editorName} or ${app.fileManagerName}, copy the remote link`,
            onclick: () => app.store.set({ openMenu: s.openMenu === "open" ? null : "open", contextMenu: null }),
          }),
          h(
            "div",
            { class: "branch", title: repo?.path ?? "" },
            !s.connected && ready
              ? h(
                  "span",
                  {
                    class: "ref bad link",
                    title: "The backend is not answering. uni-git reconnects, or starts a new backend, on its own. Click to retry now.",
                    onclick: () => app.api?.retryNow(),
                  },
                  s.link === "restarting" ? "restarting backend…" : "reconnecting…",
                )
              : null,
            s.stale && hasRepo ? h("span", { class: "ref", title: "Data may be stale" }, "…") : null,
            st ? h("span", { class: "ref head" }, "HEAD") : null,
            h("span", { class: "name" }, hasRepo ? branchName : ready ? "no repository" : ""),
            taskChip(app, st?.branch ?? null),
            ab.length ? h("span", { class: "ab", title: st?.upstream ? `vs ${st.upstream}` : "vs upstream" }, ab.join(" ")) : null,
            vsMain.length && st?.mainBranch ? h("span", { class: "ab main", title: `Relative to ${st.mainBranch}` }, `${vsMain.join(" ")} ${st.mainBranch}`) : null,
          ),
        ),
      ),
    ),
  ];
}

/** "OST-52990 ↗" + a copy button: the task code recognised in the branch name, opens the tracker. */
function taskChip(app: App, branch: string | null): HTMLElement[] | null {
  const t = app.state.template;
  const code = taskCodeFromBranch(t, branch);
  if (!code) return null;
  const link = taskLink(t, code);
  return [
    h("a", { class: "tagchip", title: link ?? "task code from the branch name", onclick: () => link && app.openExternal(link) }, link ? `${code} ↗` : code),
    h("button", { class: "btn small copy", title: `Copy ${code}`, onclick: () => void navigator.clipboard?.writeText(code).then(() => app.toast(`${code} copied`, "info")) }, "copy"),
  ];
}

export function renderOps(app: App, jobs: JobInfo[]): HTMLElement[] {
  return jobs.map((j) =>
    h(
      "span",
      { class: "job" },
      h("span", { class: "spin" }),
      h("b", null, j.repoName),
      " ",
      j.title,
      j.step ? ` · ${j.step}` : "",
      j.state === "queued" ? " · queued" : j.startedAt ? ` · ${elapsed(j.startedAt)}` : "",
      " ",
      h("a", { onclick: () => void app.showJobLog(j.id) }, "log"),
      " ",
      h("a", { onclick: () => app.cancelJob(j.id) }, "cancel"),
    ),
  );
}
