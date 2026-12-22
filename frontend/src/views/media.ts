import { mediaExtension, type MediaPreview, type MediaVersion } from "@uni-git/shared";
import type { App } from "../app.js";
import { cls, h, replaceChildren } from "../dom.js";
import { formatSize } from "../format.js";
import { loadModel } from "../model/load.js";
import type { ModelMesh } from "../model/parse.js";
import { ModelViewer } from "../model/viewer.js";

interface Column {
  title: string;
  tone?: "add" | "del";
  version: MediaVersion | null;
}

/** What a column shows once its bytes are there. */
interface Loaded {
  /** "512 × 512", "1,204 triangles · 3 meshes" */
  info?: string;
  image?: HTMLImageElement;
  model?: ModelMesh;
  error?: string;
}

/**
 * Images and 3D models in place of the text diff, both versions side by side. It keeps its element and the camera
 * across refreshes: the content is replaced only when a version changed, and the old one stays until the new one is ready.
 */
export class MediaPane {
  readonly el = h("div", { class: "media" });
  private viewer: ModelViewer | null = null;
  private loading: AbortController | null = null;
  /** what is shown or being loaded */
  private key = "";
  /** the file on screen */
  private shownFile = "";

  constructor(private readonly app: App) {}

  /** media: null while the backend is still looking for the versions. */
  show(media: MediaPreview | null, conflict: boolean): HTMLElement {
    const repoId = this.app.state.repoId;
    const key = media && repoId ? JSON.stringify([repoId, conflict, media]) : "";
    if (key && key === this.key) return this.el;
    this.loading?.abort();
    this.key = key;
    const file = `${repoId}:${media?.path}`;
    if (file !== this.shownFile) {
      this.shownFile = "";
      replaceChildren(this.el, h("div", { class: "empty late" }, "Loading…"));
    }
    if (media && repoId) void this.load(repoId, media, columns(media, conflict), file);
    return this.el;
  }

  /** Another kind of file is shown now: stop loading and let go of the content. */
  clear(): void {
    if (!this.key && !this.shownFile) return;
    this.loading?.abort();
    this.key = this.shownFile = "";
    this.viewer = null;
    replaceChildren(this.el);
  }

  private async load(repoId: string, media: MediaPreview, cols: Column[], file: string): Promise<void> {
    const loading = (this.loading = new AbortController());
    const extension = mediaExtension(media.path);
    const loaded = await Promise.all(
      cols.map(async ({ version }): Promise<Loaded> => {
        if (!version) return { error: "Deleted" };
        if (version.error) return { error: version.error };
        try {
          const bytes = await this.app.mediaBytes(repoId, media.path, version.id);
          return media.kind === "image" ? await decodeImage(bytes, extension) : await readModel(bytes, extension, loading.signal);
        } catch (e) {
          return { error: (e as Error).message };
        }
      }),
    );
    if (loading.signal.aborted) return;

    const cells = loaded.map((l) => h("div", { class: "cell" }, l.error ? h("div", { class: "empty" }, l.error) : l.image));
    const body = h("div", { class: "cells" });
    if (loaded.some((l) => l.model)) {
      this.viewer ??= new ModelViewer();
      if (this.viewer.show(loaded.map((l) => l.model ?? null), file === this.shownFile)) body.append(this.viewer.el);
      else cells.forEach((c, i) => loaded[i]?.model && c.append(h("div", { class: "empty" }, "3D preview needs WebGL, which is not available here")));
    } else {
      this.viewer = null;
    }
    body.append(...cells);
    this.shownFile = file;
    const caption = ({ title, tone, version }: Column, l: Loaded | undefined) => {
      const info = [l?.info, version ? formatSize(version.size) : null].filter(Boolean).join(" · ");
      return h("div", { class: "cap", title: info }, h("span", { class: cls("what", tone) }, title), h("span", { class: "muted" }, info));
    };
    replaceChildren(this.el, h("div", { class: "caps" }, cols.map((c, i) => caption(c, loaded[i]))), body);
  }
}

function columns({ before, after }: MediaPreview, conflict: boolean): Column[] {
  if (conflict) return [{ title: "Ours", version: before }, { title: "Theirs", version: after }];
  if (before && after) return before.id === after.id ? [{ title: "Content unchanged", version: after }] : [{ title: "Before", version: before }, { title: "After", version: after }];
  return after ? [{ title: "Added", tone: "add", version: after }] : [{ title: "Deleted", tone: "del", version: before }];
}

async function decodeImage(bytes: ArrayBuffer, extension: string): Promise<Loaded> {
  const url = URL.createObjectURL(new Blob([bytes], { type: extension === "png" ? "image/png" : "image/jpeg" }));
  const image = h("img", { src: url, draggable: "false" });
  try {
    await image.decode();
  } catch {
    return { error: "The image cannot be decoded" };
  } finally {
    URL.revokeObjectURL(url);
  }
  return { image, info: `${image.naturalWidth} × ${image.naturalHeight}` };
}

async function readModel(bytes: ArrayBuffer, extension: string, signal: AbortSignal): Promise<Loaded> {
  const model = await loadModel(bytes, extension, signal);
  if (!model.triangles) return { error: "No meshes in this file, only a skeleton, animation or empty objects" };
  const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  return { model, info: `${count(model.triangles, "triangle", "triangles")} · ${count(model.meshes, "mesh", "meshes")}` };
}
