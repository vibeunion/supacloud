import { describe, expect, test } from "bun:test";
import {
  formatPgVector,
  parsePgVector,
  parsePgVectorFloat32,
  toPgVectorArray,
} from "./vector.js";

describe("pgvector codec helpers", () => {
  test("formats number arrays and typed arrays into canonical pgvector literals", () => {
    expect(formatPgVector([0.1, -0.25, 3])).toBe("[0.1,-0.25,3]");
    expect(formatPgVector(new Float32Array([1, 0.5, -2]), 3)).toBe("[1,0.5,-2]");
    expect(formatPgVector(new Float64Array([1e-5, 2]), 2)).toBe("[0.00001,2]");
  });

  test("rejects empty vectors, dimension mismatches, and non-finite numbers", () => {
    expect(() => formatPgVector([])).toThrow(RangeError);
    expect(() => formatPgVector([0.1, 0.2], 3)).toThrow(RangeError);
    expect(() => formatPgVector([0.1, 0.2], 0)).toThrow(RangeError);
    expect(() => formatPgVector([0.1, Number.NaN])).toThrow(TypeError);
    expect(() => formatPgVector([0.1, Number.POSITIVE_INFINITY])).toThrow(TypeError);
  });

  test("parses bracketed pgvector wire literals, whitespace, and scientific notation", () => {
    expect(parsePgVector("[ 0.1 , -2.5e-3 , 3 ]")).toEqual([0.1, -0.0025, 3]);
    expect(parsePgVector([1, 2, 3])).toEqual([1, 2, 3]);
    expect(parsePgVector(new Float32Array([0.5, 1.5]))).toEqual([0.5, 1.5]);
    expect(toPgVectorArray("[0.25, 0.75]", 2)).toEqual([0.25, 0.75]);
    expect(toPgVectorArray(new Float32Array([1, 2]), 2)).toEqual([1, 2]);
  });

  test("parsePgVectorFloat32 narrows into Float32Array and validates dimension and overflow", () => {
    const vec = parsePgVectorFloat32("[0.5, -1.25, 2]", 3);
    expect(vec).toBeInstanceOf(Float32Array);
    expect(Array.from(vec)).toEqual([0.5, -1.25, 2]);
    expect(() => parsePgVectorFloat32("[0.5, 1]", 3)).toThrow(RangeError);
    expect(() => parsePgVectorFloat32("[1e100]")).toThrow(TypeError);
  });

  test("rejects malformed pgvector strings and trailing tokens", () => {
    expect(() => parsePgVector("0.1,0.2")).toThrow(SyntaxError);
    expect(() => parsePgVector("[0.1,0.2] extra")).toThrow(SyntaxError);
    expect(() => parsePgVector("[]")).toThrow(RangeError);
    expect(() => parsePgVector("[   ]")).toThrow(RangeError);
    expect(() => parsePgVector("[0.1, ]")).toThrow(SyntaxError);
    expect(() => parsePgVector("[0.1, NaN]")).toThrow(SyntaxError);
    expect(() => parsePgVector("[0.1, Infinity]")).toThrow(SyntaxError);
    expect(() => parsePgVector("[0.1, 1e309]")).toThrow(TypeError);
    expect(() => parsePgVector("[0x10, 1]")).toThrow(SyntaxError);
  });
});
