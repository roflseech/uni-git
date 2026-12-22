/**
 * Images and 3D models: shown as pictures (both versions side by side) instead of "Binary file". The backend finds the
 * two versions (index, commit, working copy, Git LFS) and serves their bytes; the page decodes and draws them.
 */

export type MediaKind = "image" | "model";

const MEDIA_EXTENSIONS: Record<string, MediaKind> = { png: "image", jpg: "image", jpeg: "image", fbx: "model", glb: "model" };

/** Lower-case extension without the dot, "" when there is none. */
export function mediaExtension(path: string): string {
  return /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
}

/** null: not an image or model the app can show. */
export function mediaKindOf(path: string | null | undefined): MediaKind | null {
  return path ? (MEDIA_EXTENSIONS[mediaExtension(path)] ?? null) : null;
}

/** One version of the file. */
export interface MediaVersion {
  /** Names these exact bytes for /repo/media/bytes; the same id always means the same content. */
  id: string;
  size: number;
  /** why the bytes cannot be shown: too large, a Git LFS object that was never downloaded */
  error?: string;
}

export interface MediaPreview {
  path: string;
  kind: MediaKind;
  /** the versions the text diff would compare; ours and theirs of a conflicted file. null: absent on that side */
  before: MediaVersion | null;
  after: MediaVersion | null;
}
