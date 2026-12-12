import { describe, expect, it } from "vitest";
import { createAccountChoice, ORGANIZATIONS_KEPT_MS } from "./accountChoice";

/**
 * INA-3's approved plan (#585), the review's finding: an organization picks
 * an account only on a complete, fresh answer from every account of the host.
 */
// An account's id is the host's number for the person, which a renamed login keeps.
const ACCOUNTS = [
  { account: undefined, login: "alice", id: "100" },
  { account: "200", login: "bob", id: "200" },
];
const REPO = {
  origin: "git@github.com:acme/app.git",
  host: { kind: "github", name: "github.com" },
};

function setup(answers: Record<string, string[] | Error>) {
  let clock = 1_000;
  const timers: { at: number; run: () => void }[] = [];
  const changes: string[] = [];
  const choice = createAccountChoice({
    signIns: { accountsOn: () => ACCOUNTS },
    repos: () => [REPO as never],
    organizations: async (_host, account) => {
      const answer = answers[account ?? "100"];
      if (answer instanceof Error || answer === undefined) throw new Error("no answer");
      return answer;
    },
    now: () => clock,
    changed: () => changes.push("changed"),
    after: (ms, run) => timers.push({ at: clock + ms, run }),
  });
  return {
    choice,
    changes,
    timers,
    later: (ms: number) => (clock += ms),
    /** Runs the timers that are due, as the clock would. */
    tick: () => {
      for (const due of timers.splice(0).filter((t) => t.at <= clock)) due.run();
    },
  };
}

describe("the account an organization's repository uses", () => {
  it("uses the one account in the organization once every account has answered", async () => {
    const { choice } = setup({ "100": [], "200": ["Acme"] });
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
  });

  it("serves the default when one account's answer is missing", async () => {
    const { choice } = setup({ "100": new Error("down"), "200": ["acme"] });
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
  });

  it("serves the default once the answers are stale and cannot be asked again", async () => {
    const answers: Record<string, string[] | Error> = { "100": [], "200": ["acme"] };
    const { choice, later } = setup(answers);
    await choice.refresh();
    later(ORGANIZATIONS_KEPT_MS + 1);
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
  });

  it("keeps a deliberate default pick even where an account belongs to the organization", async () => {
    const { choice } = setup({ "100": [], "200": ["acme"] });
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app", "100")).toBeUndefined();
  });

  it("names an account by the host's number, so a renamed login keeps the pick", () => {
    const renamed = [
      ACCOUNTS[0] as (typeof ACCOUNTS)[number],
      { account: "200", login: "bobby", id: "200" },
    ];
    const choice = createAccountChoice({
      signIns: { accountsOn: () => renamed },
      repos: () => [{ ...REPO, forgeAccount: "200" } as never],
      organizations: async () => [],
    });
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
  });

  it("serves a repository's delivery fork the way its origin is served", () => {
    const withFork = {
      ...REPO,
      forgeAccount: "200",
      contribution: {
        upstream: { origin: "https://github.com/acme/app.git" },
        fork: { origin: "https://github.com/alice/app.git" },
      },
    };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [withFork as never],
      organizations: async () => [],
    });
    // The fork's owner is the default account's login, yet the repository's pick holds.
    expect(choice.accountFor("github.com", "alice", "app")).toBe("200");
    expect(choice.routes("github.com").get("alice/app")).toBe("200");
    expect(choice.routes("github.com").get("acme/app")).toBe("200");
  });

  it("signs a repository without a pick as its origin's owner, never its fork's", () => {
    const owned = {
      origin: "https://github.com/bob/app.git",
      host: { kind: "github", name: "github.com" },
      contribution: {
        upstream: { origin: "https://github.com/bob/app.git" },
        fork: { origin: "https://github.com/alice/app.git" },
      },
    };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [owned as never],
      organizations: async () => [],
    });
    // alice (the default) owns the fork; bob owns the project, so bob serves every address.
    expect(choice.accountFor("github.com", "alice", "app")).toBe("200");
    expect(choice.routes("github.com").get("alice/app")).toBe("200");
  });

  it("never keeps an answer read for one account under the person who took its slot", async () => {
    const bob = ACCOUNTS[1] as (typeof ACCOUNTS)[number];
    let second = bob;
    const choice = createAccountChoice({
      signIns: { accountsOn: () => [ACCOUNTS[0] as (typeof ACCOUNTS)[number], second] },
      repos: () => [REPO as never],
      organizations: async (_host, account) => {
        // The second slot changes hands while its organizations are being read.
        if (account === "200") second = { account: "200", login: "carol", id: "300" };
        return account === "200" ? ["acme"] : [];
      },
    });
    await choice.refresh();
    second = bob;
    await choice.refresh();
    // The first read belonged to carol: bob's own answer (none) is what counts.
    expect(choice.accountFor("github.com", "acme", "app", null)).toBeUndefined();
  });

  it("gives an address held by two repositories the first one's pick, in every path", () => {
    const first = { ...REPO, forgeAccount: "200" };
    const second = { ...REPO, forgeAccount: "100" };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [first as never, second as never],
      organizations: async () => [],
    });
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
    expect(choice.routes("github.com").get("acme/app")).toBe("200");
  });

  // The review's finding on expiry (#585): the API, the Git routes and Settings stop using an answer together.
  it("tells the routes and Settings when an answer lapses, without waiting for a refresh", async () => {
    const { choice, changes, later, tick } = setup({ "100": [], "200": ["acme"] });
    await choice.refresh();
    expect(changes).toEqual(["changed"]);
    later(ORGANIZATIONS_KEPT_MS + 1);
    tick();
    expect(changes).toEqual(["changed", "changed"]);
    expect(choice.routes("github.com").get("acme/app")).toBe(".");
  });

  it("publishes the default for routes once the answers it used have lapsed", async () => {
    const { choice, later } = setup({ "100": [], "200": ["acme"] });
    await choice.refresh();
    expect(choice.routes("github.com").get("acme/app")).toBe("200");
    later(ORGANIZATIONS_KEPT_MS + 1);
    expect(choice.routes("github.com").get("acme/app")).toBe(".");
  });
});
