import type { ModelMesh } from "./parse.js";
import type { ModelAnswer, ModelRequest } from "./worker.js";

/** Parses a model off the main thread. three.js is loaded only here, with the first model that is opened. */
export function loadModel(bytes: ArrayBuffer, extension: string, signal: AbortSignal): Promise<ModelMesh> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const done = (settle: () => void) => {
      worker.terminate();
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => done(() => reject(new Error("cancelled")));
    signal.addEventListener("abort", onAbort);
    worker.onmessage = (e: MessageEvent<ModelAnswer>) => {
      const a = e.data;
      done(() => ("mesh" in a ? resolve(a.mesh) : reject(new Error(a.error))));
    };
    // out of memory, or the script did not load
    worker.onerror = (e) => done(() => reject(new Error(e.message || "The model could not be read")));
    const request: ModelRequest = { bytes, extension };
    worker.postMessage(request, [bytes]);
  });
}
