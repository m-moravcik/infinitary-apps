import { describe, expect, it } from "vitest";
import { githubIntegration } from "./github";

/**
 * Several accounts on github.com (docs/forge.md, "Several accounts on one host"): each is its
 * own connection, and the host's original connection id stays with the person it was first made
 * for, so a grant kept under it never follows another account into its place.
 */
type Entry = {
  account: string | undefined;
  login: string;
  id: string;
  connection?: "." | "account";
};

function bindingOver(entries: () => Entry[]) {
  return githubIntegration({
    signIns: {
      stateOf: () => "ok" as const,
      loginOf: (_host, account) => entries().find((e) => e.account === account)?.login ?? null,
      checkNow: async () => {},
      signOut: () => {},
      accountsOn: () => entries(),
    },
    gateway: {} as never,
  });
}

describe("github accounts as connections", () => {
  it("keeps the original connection id with its person when another account becomes the default", () => {
    // alice was the default (the original connection); bob, added later, is made the default.
    let entries: Entry[] = [
      { account: undefined, login: "alice", id: "100" },
      { account: "200", login: "bob", id: "200" },
    ];
    const binding = bindingOver(() => entries);
    const before = binding.connections();
    const original = before.find((c) => c.id === "github");
    const bobBefore = before.find((c) => c.id !== "github");
    expect(original?.account).toBe("alice");
    expect(bobBefore?.account).toBe("bob");

    // The swap: the files trade places, each carrying the stamp the store set before it ran.
    entries = [
      { account: undefined, login: "bob", id: "200", connection: "account" },
      { account: "100", login: "alice", id: "100", connection: "." },
    ];
    const after = binding.connections();
    expect(after.find((c) => c.id === "github")?.account).toBe("alice");
    expect(after.find((c) => c.id === bobBefore?.id)?.account).toBe("bob");
    expect(after).toHaveLength(2);
  });

  it("gives a replacement account no id of an account that left", () => {
    let entries: Entry[] = [
      { account: undefined, login: "alice", id: "100" },
      { account: "200", login: "bob", id: "200" },
    ];
    const binding = bindingOver(() => entries);
    const bobConnection = binding.connections().find((c) => c.id !== "github")?.id;
    // bob signed out and carol signed in beside alice: carol's id is her own.
    entries = [
      { account: undefined, login: "alice", id: "100" },
      { account: "300", login: "carol", id: "300" },
    ];
    const ids = binding.connections().map((c) => c.id);
    expect(ids).not.toContain(bobConnection);
    expect(ids).toHaveLength(2);
  });
});
