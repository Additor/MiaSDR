import { describe, expect, it } from "vitest";
import { sameSecret } from "./same-secret";

describe("sameSecret", () => {
  it("accepts the same text and nothing else", () => {
    expect(sameSecret("Bearer abc", "Bearer abc")).toBe(true);
    for (const other of ["Bearer abd", "Bearer ab", "Bearer abcd", "bearer abc", ""]) expect(sameSecret(other, "Bearer abc"), other).toBe(false);
  });
});
