import { expect, it } from "vitest";
import { mediaExtension, mediaKindOf } from "./media.js";

it("recognizes images and models by extension", () => {
  expect(["Art/a.PNG", "b.jpg", "c.jpeg", "Hero.FBX", "x.glb"].map(mediaKindOf)).toEqual(["image", "image", "image", "model", "model"]);
  expect(["a.png.meta", "png", "dir.png/readme", "x.gltf", "", null, undefined].map(mediaKindOf)).toEqual(Array(7).fill(null));
  expect(mediaExtension("a.b/C.Fbx")).toBe("fbx");
});
