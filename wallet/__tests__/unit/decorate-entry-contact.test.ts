import { describe, expect, it } from "vitest";

import { decorateEntry } from "../../src/screen-actions/createManager";

// A mint's NUT-06 contact list is the mint's own data: an entry that is not
// a method and an info string is no contact, and must not stop the mint page.
describe("decorateEntry: a mint's contact list", () => {
  it("keeps the well-formed contacts and drops the rest", () => {
    const entry = decorateEntry(
      {
        type: "mint",
        mintUrl: "https://mint.example",
        contact: [
          null,
          { info: "no-method" },
          { method: 7, info: "x" },
          { method: "email", info: null },
          { method: "email", info: "op@example.com" },
        ],
      } as never,
      "en",
    );
    const contact = (entry as { contact?: { method: string; info: String }[] }).contact;
    expect(contact?.map((c) => [c.method, c.info.toString()])).toEqual([
      ["email", "op@example.com"],
    ]);
  });
});

describe("decorateEntry: saved lock fields", () => {
  it("skips a p2pkPubkey that is not a string instead of showing it", () => {
    const entry = decorateEntry(
      { type: "send", metadata: { p2pkPubkey: { x: 1 } } } as never,
      "en",
    );
    expect((entry as { p2pkPubkey: unknown }).p2pkPubkey).toBeNull();
  });

  it("reads no lock from token proofs that are not a list", () => {
    expect(() =>
      decorateEntry({ type: "send", token: { proofs: { 0: {} } } } as never, "en"),
    ).not.toThrow();
  });
});
