/** One model per worker: load.ts starts it, and terminates it when the preview moves on to another file. */
import { parseModel, type ModelMesh } from "./parse.js";

export interface ModelRequest {
  bytes: ArrayBuffer;
  extension: string;
}
export type ModelAnswer = { mesh: ModelMesh } | { error: string };

const answer = (a: ModelAnswer, transfer: Transferable[] = []): void => self.postMessage(a, { transfer });

self.onmessage = async (e: MessageEvent<ModelRequest>) => {
  try {
    const mesh = await parseModel(e.data.bytes, e.data.extension);
    answer({ mesh }, [mesh.positions.buffer, mesh.normals.buffer]);
  } catch (err) {
    answer({ error: (err instanceof Error ? err.message : String(err)).replace(/^THREE\.\w+: /, "") });
  }
};
