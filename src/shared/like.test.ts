import { expect, it } from "vitest";
import { likeContains } from "./like";

it("escapes the wildcards and the escape character", () => {
  expect(likeContains("50%_a\\b")).toBe("%50\\%\\_a\\\\b%");
  expect(likeContains("acme")).toBe("%acme%");
});
