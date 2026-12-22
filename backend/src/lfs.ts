/**
 * Git LFS: the repository holds a small text pointer, the content is a file under .git/lfs/objects. Only what is
 * already on this computer is read: a preview must not start a download or a sign-in.
 */
import { join } from "node:path";

/** The specification limits a pointer file to less than this many bytes. */
export const LFS_POINTER_MAX = 1024;

export interface LfsPointer {
  /** sha256 of the content, hex */
  oid: string;
  size: number;
}

/** null: the content is not an LFS pointer. */
export function parseLfsPointer(content: Uint8Array): LfsPointer | null {
  if (content.length >= LFS_POINTER_MAX) return null;
  const text = Buffer.from(content).toString("utf8");
  if (!text.startsWith("version https://git-lfs.github.com/spec/")) return null;
  const oid = /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
  const size = /^size (\d+)\r?$/m.exec(text)?.[1];
  return oid && size ? { oid, size: Number(size) } : null;
}

/** Where git-lfs keeps the content with this sha256 (`storage`: .git/lfs, or lfs.storage). */
export function lfsObjectPath(storage: string, oid: string): string {
  return join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
}
