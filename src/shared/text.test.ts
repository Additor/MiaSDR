import { describe, expect, it } from "vitest";
import { escapeHtml, oneLine, safeDecode, textOrNull, truncated, upperFirst } from "./text";

describe("text", () => {
  it("escapes what HTML reads", () => expect(escapeHtml(`<a href="x">A & B</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;A &amp; B&lt;/a&gt;"));
  it("starts a sentence", () => expect([upperFirst("this lead"), upperFirst("")]).toEqual(["This lead", ""]));
  it("puts text on one line", () => expect(oneLine("  a \n\t b ")).toBe("a b"));
  it("marks what it cuts", () => expect([truncated("abc", 3), truncated("abcd", 3)]).toEqual(["abc", "abc\n[truncated]"]));
  it("leaves a stray percent sign", () => expect([safeDecode("a%20b"), safeDecode("100%")]).toEqual(["a b", "100%"]));
  it("reads text and nothing else", () => expect([" a ", "  ", 3, null].map(textOrNull)).toEqual(["a", null, null, null]));
});
