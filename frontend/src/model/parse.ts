/**
 * FBX / GLB → one list of world-space triangles for the viewer. Geometry only: materials, textures and animations are
 * skipped, and nothing is ever fetched, whatever files or URLs the model refers to. Runs in a worker (worker.ts),
 * because three.js is large and a big model takes seconds.
 */
import { LoadingManager, Matrix3, MeshBasicMaterial, Texture, Vector3, type Loader, type Mesh, type Object3D, type SkinnedMesh } from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

export interface ModelMesh {
  /** three corners per triangle, xyz, Y up */
  positions: Float32Array<ArrayBuffer>;
  /** per corner: xyz scaled to ±127, and a padding byte */
  normals: Int8Array<ArrayBuffer>;
  triangles: number;
  /** mesh objects in the file */
  meshes: number;
  min: [number, number, number];
  max: [number, number, number];
}

// FBXLoader sizes a camera without an aspect ratio by the window, and a worker has none
(globalThis as { window?: unknown }).window ??= globalThis;

export async function parseModel(bytes: ArrayBuffer, extension: string): Promise<ModelMesh> {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => (/^(blob|data):/.test(url) ? url : "data:,"));
  if (extension === "fbx") {
    const noTextures = { path: "", setPath: () => noTextures, load: () => new Texture() };
    manager.addHandler(/.*/, noTextures as unknown as Loader);
    return flatten(new FBXLoader(manager).parse(bytes, ""));
  }
  const loader = new GLTFLoader(manager);
  loader.register(() => ({ name: "no-materials", loadMaterial: () => Promise.resolve(new MeshBasicMaterial()) }));
  let gltf;
  try {
    gltf = await loader.parseAsync(bytes, "");
  } catch (e) {
    const compression = /DRACO/.test(String(e)) ? "Draco" : /Meshopt/i.test(String(e)) ? "Meshopt" : null;
    throw compression ? new Error(`${compression}-compressed models cannot be previewed`) : e;
  }
  const scene = gltf.scene ?? gltf.scenes[0];
  if (!scene) throw new Error("The file has no scene");
  return flatten(scene);
}

/** Every mesh of the scene in world space; skinned ones in the pose their skeleton has in the file. */
export function flatten(root: Object3D): ModelMesh {
  root.updateMatrixWorld(true);
  const meshes: Mesh[] = [];
  root.traverse((o) => {
    if ((o as Mesh).isMesh && (o as Mesh).geometry.getAttribute("position")) meshes.push(o as Mesh);
  });
  const triangles = meshes.reduce((n, m) => n + triangleCount(m), 0);
  const positions = new Float32Array(triangles * 9);
  const normals = new Int8Array(triangles * 12);
  let corner = 0;
  for (const mesh of meshes) {
    const { p, n } = worldVertices(mesh);
    const index = mesh.geometry.index;
    for (let c = 0, end = triangleCount(mesh) * 3; c < end; c += 3) {
      const start = corner * 3;
      for (let k = 0; k < 3; k++, corner++) {
        const v = (index ? index.getX(c + k) : c + k) * 3;
        for (let a = 0; a < 3; a++) {
          positions[corner * 3 + a] = p[v + a]!;
          if (n) normals[corner * 4 + a] = Math.round(n[v + a]! * 127);
        }
      }
      fillMissingNormals(positions, normals, start);
    }
  }
  return { positions, normals, triangles, meshes: meshes.length, ...bounds(positions) };
}

function triangleCount(mesh: Mesh): number {
  const g = mesh.geometry;
  return Math.floor((g.index ?? g.getAttribute("position")).count / 3);
}

function worldVertices(mesh: Mesh): { p: Float32Array; n: Float32Array | null } {
  const position = mesh.geometry.getAttribute("position");
  const normal = mesh.geometry.getAttribute("normal");
  const skinned = (mesh as SkinnedMesh).isSkinnedMesh ? (mesh as SkinnedMesh) : null;
  const normalMatrix = new Matrix3().getNormalMatrix(mesh.matrixWorld);
  const p = new Float32Array(position.count * 3);
  const n = normal ? new Float32Array(position.count * 3) : null;
  const v = new Vector3();
  const d = new Vector3();
  for (let i = 0; i < position.count; i++) {
    v.fromBufferAttribute(position, i);
    if (n && normal) d.fromBufferAttribute(normal, i);
    if (skinned) {
      // the skin moves a vertex by an affine transform: a direction is the difference of two moved points
      d.add(v);
      skinned.applyBoneTransform(i, v);
      if (n) skinned.applyBoneTransform(i, d).sub(v);
    }
    v.applyMatrix4(mesh.matrixWorld).toArray(p, i * 3);
    if (n) d.applyMatrix3(normalMatrix).normalize().toArray(n, i * 3);
  }
  return { p, n };
}

/** Corners of one triangle without a normal get the normal of its face. */
function fillMissingNormals(positions: Float32Array, normals: Int8Array, start: number): void {
  const at = (start / 3) * 4;
  const missing = [0, 4, 8].filter((k) => !normals[at + k] && !normals[at + k + 1] && !normals[at + k + 2]);
  if (!missing.length) return;
  const a = new Vector3().fromArray(positions, start);
  const b = new Vector3().fromArray(positions, start + 3).sub(a);
  const face = b.cross(new Vector3().fromArray(positions, start + 6).sub(a)).normalize();
  for (const k of missing) face.toArray().forEach((x, axis) => (normals[at + k + axis] = Math.round(x * 127)));
}

function bounds(positions: Float32Array): Pick<ModelMesh, "min" | "max"> {
  const min: ModelMesh["min"] = [Infinity, Infinity, Infinity];
  const max: ModelMesh["max"] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const x = positions[i]!;
    const a = i % 3;
    // a broken vertex (NaN) must not break the framing of the rest
    if (x < min[a]!) min[a] = x;
    if (x > max[a]!) max[a] = x;
  }
  return Number.isFinite(min[0] + min[1] + min[2] + max[0] + max[1] + max[2]) ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] };
}
