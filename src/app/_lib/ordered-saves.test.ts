import { describe, expect, it } from "vitest";
import { orderedSaves } from "./ordered-saves";

const gate = <T,>() => Promise.withResolvers<T>();

describe("orderedSaves", () => {
  it("sends the second save after the first came back, and only the last is the newest", async () => {
    const saves = orderedSaves();
    const sent: string[] = [];
    const first = gate<string>();
    const a = saves.save(() => (sent.push("a"), first.promise));
    const b = saves.save(async () => (sent.push("b"), "b done"));
    await Promise.resolve();
    expect(sent).toEqual(["a"]);
    first.resolve("a done");
    expect(await a).toEqual({ answer: "a done", isNewest: false });
    expect(await b).toEqual({ answer: "b done", isNewest: true });
    expect(sent).toEqual(["a", "b"]);
  });

  it("goes on after a save that throws", async () => {
    const saves = orderedSaves();
    await expect(saves.save(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    expect(await saves.save(async () => 1)).toEqual({ answer: 1, isNewest: true });
  });

  it("drops a read that a save overlapped, whichever started first", async () => {
    const saves = orderedSaves();
    const before = saves.readMark();
    expect(before()).toBe(true);
    const held = gate<void>();
    const save = saves.save(() => held.promise);
    const during = saves.readMark();
    expect([before(), during()]).toEqual([false, false]);
    held.resolve();
    await save;
    expect([before(), during()]).toEqual([false, false]);
    expect(saves.readMark()()).toBe(true);
  });
});
