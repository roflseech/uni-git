import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lfsObjectPath, parseLfsPointer } from "./lfs.js";

const OID = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
const pointer = (eol = "\n") => Buffer.from(["version https://git-lfs.github.com/spec/v1", `oid sha256:${OID}`, "size 12345", ""].join(eol));

describe("parseLfsPointer", () => {
  it("reads oid and size", () => {
    expect(parseLfsPointer(pointer())).toEqual({ oid: OID, size: 12345 });
    expect(parseLfsPointer(pointer("\r\n"))).toEqual({ oid: OID, size: 12345 });
  });

  it("leaves real content alone", () => {
    expect(parseLfsPointer(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(parseLfsPointer(Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:short\nsize 1\n"))).toBeNull();
    expect(parseLfsPointer(Buffer.concat([pointer(), Buffer.alloc(2000)]))).toBeNull();
  });

  it("finds the object like git-lfs does", () => {
    expect(lfsObjectPath("lfs", OID)).toBe(join("lfs", "objects", "4d", "7a", OID));
  });
});
