import * as m from "@shared/i18n/messages.generated";
import { describe, expect, it } from "vitest";
import { type AccountChoice, createAccountChoice, ORGANIZATIONS_KEPT_MS } from "./accountChoice";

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
  /** The route the git helper's file would be given at each notification, as the home publishes it. */
  const published: (string | undefined)[] = [];
  const choice: AccountChoice = createAccountChoice({
    signIns: { accountsOn: () => ACCOUNTS },
    repos: () => [REPO as never],
    organizations: async (_host, account) => {
      const answer = answers[account ?? "100"];
      if (answer instanceof Error || answer === undefined) throw new Error("no answer");
      return answer;
    },
    now: () => clock,
    changed: () => {
      changes.push("changed");
      published.push(choice.routes("github.com").get("acme/app"));
    },
    after: (ms, run) => timers.push({ at: clock + ms, run }),
  });
  return {
    choice,
    changes,
    published,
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

  it("chooses a pasted link's account by the owner rule, whatever a project holding that address has picked", async () => {
    const picked = { ...REPO, path: "/work/app", forgeAccount: "200" };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [picked as never],
      // Only alice belongs to acme, so Automatic serves it with her, the host's default.
      organizations: async (_host, account) => (account === undefined ? ["acme"] : []),
    });
    expect(await choice.accountForClone("github.com", "acme", "app")).toBe("100");
    // The project itself keeps its own pick.
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
  });

  it("keeps each of two repositories sharing a remote address on its own pick for Git, by working copy", () => {
    const first = { ...REPO, path: "/work/first", forgeAccount: "200" };
    const second = { ...REPO, path: "/work/second", forgeAccount: "100" };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [first as never, second as never],
      organizations: async () => [],
    });
    expect([...choice.copies("github.com")]).toEqual([
      ["/work/first", { account: "200", addresses: ["acme/app"] }],
      ["/work/second", { account: "100", addresses: ["acme/app"] }],
    ]);
    // An address no working copy answers (a pasted link) falls back to the first repository holding it.
    expect(choice.routes("github.com").get("acme/app")).toBe("200");
  });

  // INA-3: Git from a registered working copy follows that project's own account on every address it holds.
  it("answers a git operation from a working copy by its project's own account, on its fork and upstream addresses too", () => {
    const first = {
      ...REPO,
      path: "/work/first",
      forgeAccount: "200",
      contribution: { upstream: { origin: "git@github.com:other/up.git" }, fork: null },
    };
    const second = { ...REPO, path: "/work/second", forgeAccount: "100" };
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [first as never, second as never],
      organizations: async () => [],
    });
    expect(choice.accountForCopy("github.com", "/work/first", "acme", "app")).toBe("200");
    expect(choice.accountForCopy("github.com", "/work/second", "acme", "app")).toBeUndefined();
    // The upstream is reached with the project's pick, not the default its owner would give.
    expect(choice.accountForCopy("github.com", "/work/first", "other", "up")).toBe("200");
    // An address the working copy's project does not hold is routed by address, never by its pick.
    expect(choice.accountForCopy("github.com", "/work/second", "bob", "tool")).toBe("200");
    expect(choice.accountForCopy("github.com", "/work/unknown", "acme", "app")).toBe("200");
  });

  // The API, the Git routes and Settings stop using an organization answer together.
  it("keeps deciding on the earlier answers until every account has answered again, then publishes once", async () => {
    let clock = 1_000;
    let changes = 0;
    let round: Record<string, string[]> = { "100": [], "200": ["acme"] };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = false;
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [REPO as never],
      organizations: async (_host, account) => {
        if (hold && account === "200") await gate;
        return round[account ?? "100"] ?? [];
      },
      now: () => clock,
      changed: () => changes++,
      after: () => {},
    });
    await choice.refresh();
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
    changes = 0;

    // Membership moves to the first account; its answer arrives while the second's is still being read.
    clock += ORGANIZATIONS_KEPT_MS / 2;
    round = { "100": ["acme"], "200": [] };
    hold = true;
    const reading = choice.refresh();
    await Promise.resolve();
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
    expect(changes).toBe(0);

    release();
    await reading;
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
    expect(changes).toBe(1);
  });

  it("tells the routes and Settings when an answer lapses, without waiting for a refresh", async () => {
    const { choice, changes, later, tick } = setup({ "100": [], "200": ["acme"] });
    await choice.refresh();
    expect(changes).toEqual(["changed"]);
    later(ORGANIZATIONS_KEPT_MS + 1);
    tick();
    expect(changes).toEqual(["changed", "changed"]);
    expect(choice.routes("github.com").get("acme/app")).toBe("100");
  });

  it("publishes the default for routes once the answers it used have lapsed", async () => {
    const { choice, later } = setup({ "100": [], "200": ["acme"] });
    await choice.refresh();
    expect(choice.routes("github.com").get("acme/app")).toBe("200");
    later(ORGANIZATIONS_KEPT_MS + 1);
    expect(choice.routes("github.com").get("acme/app")).toBe("100");
  });
});

describe("the account a pasted link's clone uses", () => {
  function cloneChoice(repos: unknown[]) {
    return createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => repos as never[],
      organizations: async (_host, account) => (account === undefined ? [] : ["acme"]),
      now: () => 1_000,
    });
  }

  it("reads the organizations of a host no project is on before it chooses", async () => {
    expect(await cloneChoice([]).accountForClone("github.com", "acme", "private")).toBe("200");
  });

  it("names the default by its own id when the owner rule picks the default", async () => {
    expect(await cloneChoice([]).accountForClone("github.com", "alice", "notes")).toBe("100");
  });

  it("ignores the pick a registered project holds for the same address", async () => {
    const pinned = { ...REPO, forgeAccount: "100" };
    expect(await cloneChoice([pinned]).accountForClone("github.com", "acme", "app")).toBe("200");
  });

  it("refuses a clone for a default without a verified number, which a swap could hand to another person", async () => {
    const choice = createAccountChoice({
      signIns: {
        accountsOn: () => [
          { account: undefined, login: "alice", id: null },
          { account: "200", login: "bob", id: "200" },
        ],
      },
      repos: () => [],
      organizations: async () => [],
      now: () => 1_000,
    });
    await expect(choice.accountForClone("github.com", "alice", "notes")).rejects.toThrow(
      m.settingsAddProjectCloneNeedsNumber({ host: "github.com" }),
    );
  });

  it("does not wait for another host's read, nor read at all where one account serves", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked: string[] = [];
    const choice = createAccountChoice({
      signIns: {
        accountsOn: (host: string) => (host === "solo.example" ? [ACCOUNTS[0] as never] : ACCOUNTS),
      },
      repos: () => [],
      organizations: async (host, account) => {
        asked.push(host);
        if (host === "slow.example") await gate;
        return account === undefined ? [] : ["acme"];
      },
      now: () => 1_000,
    });
    const slow = choice.accountForClone("slow.example", "acme", "a");
    expect(await choice.accountForClone("github.com", "acme", "b")).toBe("200");
    expect(await choice.accountForClone("solo.example", "acme", "c")).toBeUndefined();
    expect(asked).not.toContain("solo.example");
    release();
    await slow;
  });

  it("reads a host once when the sweep of every host and a pasted clone ask together", async () => {
    let reads = 0;
    const choice = createAccountChoice({
      signIns: { accountsOn: () => ACCOUNTS },
      repos: () => [REPO as never],
      organizations: async (_host, account) => {
        reads += 1;
        await Promise.resolve();
        return account === undefined ? [] : ["acme"];
      },
      now: () => 1_000,
    });
    const [, chosen] = await Promise.all([
      choice.refresh(),
      choice.accountForClone("github.com", "acme", "app"),
    ]);
    expect(reads).toBe(2);
    expect(chosen).toBe("200");
  });

  it("arms the expiry of an answer a pasted clone read, and publishes its lapse", async () => {
    const { choice, timers, changes, published, later, tick } = setup({
      "100": [],
      "200": ["Acme"],
    });
    await choice.accountForClone("github.com", "acme", "app");
    expect(timers).toHaveLength(1);
    expect(choice.accountFor("github.com", "acme", "app")).toBe("200");
    expect(changes).toHaveLength(1);
    later(ORGANIZATIONS_KEPT_MS + 1);
    tick();
    expect(changes).toHaveLength(2);
    // The route published at the lapse is the default's, the very moment the API stops using the answer.
    expect(published).toEqual(["200", "100"]);
    expect(choice.accountFor("github.com", "acme", "app")).toBeUndefined();
  });
});
