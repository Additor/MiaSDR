import { expect, it } from "vitest";
import { must } from "./must";

it("returns a value, a falsy one included, and names a missing one", () => {
  expect([must(0, "a count"), must("", "a name"), must(false, "a flag")]).toEqual([0, "", false]);
  expect(() => must(new Map().get("x"), "the row")).toThrow("Expected the row, and there is none.");
  expect(() => must(null, "the row")).toThrow();
});
