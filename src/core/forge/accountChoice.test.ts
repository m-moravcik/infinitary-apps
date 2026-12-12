import { describe, expect, it } from "vitest";
import { createAccountChoice, ORGANIZATIONS_KEPT_MS } from "./accountChoice";

/**
 * INA-3's approved plan (#585), the review's finding: an organization picks
 * an account only on a complete, fresh answer from every account of the host.
 */
const ACCOUNTS = [
  { account: undefined, login: "alice" },
  { account: "bob", login: "bob" },
];
const REPO = {
  origin: "git@github.com:acme/app.git",
  host: { kind: "github", name: "github.com" },
};

function setup(answers: Record<string, string[] | Error>) {
  let clock = 1_000;
  const choice = createAccountChoice({
    signIns: { accountsOn: () => ACCOUNTS },
    repos: () => [REPO as never],
    organizations: async (_host, account) => {
      const answer = answers[account ?? "alice"];
      if (answer instanceof Error || answer === undefined) throw new Error("no answer");
      return answer;
    },
    now: () => clock,
  });
  return { choice, later: (ms: number) => (clock += ms) };
}

describe("the account an organization's repository uses", () => {
  it("uses the one account in the organization once every account has answered", async () => {
    const { choice } = setup({ alice: [], bob: ["Acme"] });
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app")).toBe("bob");
  });

  it("serves the default when one account's answer is missing", async () => {
    const { choice } = setup({ alice: new Error("down"), bob: ["acme"] });
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
  });

  it("serves the default once the answers are stale and cannot be asked again", async () => {
    const answers: Record<string, string[] | Error> = { alice: [], bob: ["acme"] };
    const { choice, later } = setup(answers);
    await choice.refresh();
    later(ORGANIZATIONS_KEPT_MS + 1);
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
  });

  it("keeps a deliberate default pick even where an account belongs to the organization", async () => {
    const { choice } = setup({ alice: [], bob: ["acme"] });
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app", "alice")).toBeUndefined();
  });
});
