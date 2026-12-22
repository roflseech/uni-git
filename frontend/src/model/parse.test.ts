import { describe, expect, it } from "vitest";
import { parseModel } from "./parse.js";

/** GLB from a glTF document and its binary buffer. */
function glb(json: object, bin: ArrayBuffer): ArrayBuffer {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const pad = (n: number) => (n + 3) & ~3;
  const out = new Uint8Array(12 + 8 + pad(text.length) + 8 + pad(bin.byteLength)).fill(0x20);
  const v = new DataView(out.buffer);
  [0x46546c67, 2, out.length, pad(text.length), 0x4e4f534a].forEach((x, i) => v.setUint32(i * 4, x, true));
  out.set(text, 20);
  const at = 20 + pad(text.length);
  v.setUint32(at, pad(bin.byteLength), true);
  v.setUint32(at + 4, 0x004e4942, true);
  out.set(new Uint8Array(bin), at + 8);
  return out.buffer;
}

/** A unit square in XY (4 vertices, 2 triangles, no normals), in a scene given by `nodes`. */
function square(extra: object): ArrayBuffer {
  const bin = new ArrayBuffer(48 + 12);
  new Float32Array(bin, 0, 12).set([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  new Uint16Array(bin, 48, 6).set([0, 1, 2, 0, 2, 3]);
  return glb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 12 }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, count: 6, type: "SCALAR" },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      ...extra,
    },
    bin,
  );
}

const fbx = (upAxis: number) =>
  new TextEncoder().encode(`; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXVersion: 7400
}
GlobalSettings:  {
	Version: 1000
	Properties70:  {
		P: "UpAxis", "int", "Integer", "",${upAxis}
	}
}
Objects:  {
	Geometry: 100, "Geometry::Quad", "Mesh" {
		Vertices: *12 {
			a: 0,0,0,2,0,0,2,0,2,0,0,2
		}
		PolygonVertexIndex: *4 {
			a: 0,1,2,-4
		}
	}
	Model: 200, "Model::Quad", "Mesh" {
		Version: 232
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,5,0
		}
	}
}
Connections:  {
	C: "OO",200,0
	C: "OO",100,200
}
`).buffer as ArrayBuffer;

describe("parseModel", () => {
  it("reads a GLB in world space, with face normals where the file has none", async () => {
    const m = await parseModel(square({ nodes: [{ mesh: 0, translation: [10, 0, 0], scale: [2, 2, 2] }] }), "glb");
    expect([m.triangles, m.meshes, m.min, m.max]).toEqual([2, 1, [10, 0, 0], [12, 2, 0]]);
    expect([...m.normals.slice(0, 4)]).toEqual([0, 0, 127, 0]);
  });

  it("never requests a texture or material file", async () => {
    const real = globalThis.fetch;
    const asked: unknown[] = [];
    globalThis.fetch = ((u: unknown) => (asked.push(u), Promise.reject(new Error("no network")))) as typeof fetch;
    try {
      const m = await parseModel(
        square({
          nodes: [{ mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
          materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
          textures: [{ source: 0 }],
          images: [{ uri: "http://example.invalid/t.png" }],
        }),
        "glb",
      );
      expect([m.triangles, asked]).toEqual([2, []]);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("says when a GLB is compressed", async () => {
    await expect(parseModel(square({ nodes: [{ mesh: 0 }], extensionsUsed: ["KHR_draco_mesh_compression"], extensionsRequired: ["KHR_draco_mesh_compression"] }), "glb")).rejects.toThrow("Draco-compressed");
  });

  it("reads an FBX: polygons, node transform, up axis", async () => {
    const y = await parseModel(fbx(1), "fbx");
    expect([y.triangles, y.meshes, y.min, y.max]).toEqual([2, 1, [0, 5, 0], [2, 5, 2]]);
    const z = await parseModel(fbx(2), "fbx");
    expect(z.min.map(Math.round)).toEqual([0, 0, -5]);
    expect(z.max.map(Math.round)).toEqual([2, 2, -5]);
  });

  it("rejects something else", async () => {
    await expect(parseModel(new TextEncoder().encode("not a model").buffer as ArrayBuffer, "fbx")).rejects.toThrow();
  });
});
