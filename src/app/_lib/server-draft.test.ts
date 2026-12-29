import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { followServer, isSettling, newDraft, saveSent, type Draft } from "./server-draft";

const typing = (draft: Draft<string>, value: string): Draft<string> => ({ ...draft, value });

describe("a draft over the server's copy", () => {
  it("follows the server while nothing is typed", () => {
    expect(followServer(newDraft("Acme"), "Globex")).toEqual(newDraft("Globex"));
  });

  it("keeps an edit and says the copy under it changed", () => {
    expect(followServer(typing(newDraft("Acme"), "Initech"), "Globex")).toMatchObject({ value: "Initech", baseChanged: true });
  });

  it("takes the server's trimmed copy after a save", () => {
    const sent = saveSent(typing(newDraft("Acme"), "Globex "), "Globex ");
    expect(isSettling(sent)).toBe(true);
    expect(followServer(sent, "Globex")).toEqual(newDraft("Globex"));
  });

  it("keeps text typed after a save, without a warning about that save", () => {
    const later = typing(saveSent(typing(newDraft("Acme"), "Globex "), "Globex "), "Globex Inc");
    expect(followServer(later, "Globex")).toMatchObject({ value: "Globex Inc", baseChanged: false, adopting: null });
  });

  it("keeps text typed while the save was on its way", () => {
    const during = saveSent(typing(newDraft("Acme"), "Globex Inc"), "Globex");
    expect(isSettling(during)).toBe(false);
    expect(followServer(during, "Globex")).toMatchObject({ value: "Globex Inc", baseChanged: false });
  });

  it("warns about a colleague's change after a save the server stored as no change", () => {
    // "Acme " is stored as "Acme", so no new copy arrives and the save stays open.
    const sent = followServer(saveSent(typing(newDraft("Acme"), "Acme "), "Acme "), "Acme");
    expect(followServer(typing(sent, "Initech"), "Globex")).toMatchObject({ value: "Initech", baseChanged: true });
  });

  it("never drops an edit, nor hides that someone else changed the copy under it", () => {
    const word = fc.constantFrom("a", "a ", "b", "c");
    const step = fc.oneof(
      fc.record({ kind: fc.constant("type" as const), text: word }),
      fc.record({ kind: fc.constant("save" as const) }),
      fc.record({ kind: fc.constant("colleague" as const), text: word.map((w) => `${w.trim()}!`) }),
      fc.record({ kind: fc.constant("refresh" as const) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 20 }), (steps) => {
        let server = "a";
        let draft = newDraft(server);
        for (const s of steps) {
          if (s.kind === "type") draft = typing(draft, s.text);
          else if (s.kind === "colleague") server = s.text;
          else if (s.kind === "save") {
            server = draft.value.trim();
            draft = saveSent(draft, draft.value);
          } else {
            const unsaved = draft.value !== (draft.adopting === null ? JSON.parse(draft.seen) : JSON.parse(draft.adopting));
            const next = followServer(draft, server);
            if (unsaved) expect(next.value).toBe(draft.value);
            else if (next !== draft) expect(next.value).toBe(server);
            if (unsaved && next !== draft && server.endsWith("!") && draft.value !== server) expect(next.baseChanged).toBe(true);
            draft = next;
          }
        }
      }),
      { numRuns: 2000 },
    );
  });
});
