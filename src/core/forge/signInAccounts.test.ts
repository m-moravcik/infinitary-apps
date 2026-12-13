import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ForgesView } from "@shared/forges";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { configureGitSignIn, gitHelperResetParameters } from "../hostEnv";
import { cardsAfterSignOut } from "./homeForges";
import {
  chooseAccount,
  commitIdentityRevision,
  type ForgeDeviceCode,
  type ForgeSignInProvider,
  ForgeSignInStore,
  ForgeSignIns,
  forgeFiledHosts,
} from "./signIns";

/**
 * Several accounts on one host (infinitary-labs/infinitary-apps #585): the
 * default stays where older builds read it, the others sit beside it, and
 * every account answers with its own token.
 */

const CODE: ForgeDeviceCode = {
  deviceCode: "dev",
  userCode: "WDJB-MJHT",
  verificationUri: "https://github.com/login/device",
  expiresInS: 900,
  intervalS: 5,
};

const LOGINS: Record<string, string> = { tok_alice: "alice", tok_bob: "Bob" };
/** The host's number for each person: adding an account needs it, a login alone names no one. */
const NUMBERS: Record<string, string> = { tok_alice: "100", tok_bob: "200" };

/** A GitHub whose device flow signs in whoever the test says is at the browser. */
function github(browser: { token: string }): ForgeSignInProvider {
  return {
    host: "github.com",
    name: "GitHub",
    start: async () => CODE,
    wait: async () => ({
      outcome: "signed-in",
      token: browser.token,
      scopes: ["repo", "read:org"],
    }),
    whoAmI: async (token) => ({
      state: "ok",
      login: LOGINS[token] ?? "nobody",
      ...(NUMBERS[token] ? { id: NUMBERS[token] } : {}),
    }),
  };
}

function setup() {
  const root = join(scratchDir("infinitary-accounts-"), "forges");
  const store = new ForgeSignInStore(root);
  const browser = { token: "tok_alice" };
  const pushed: ForgesView[] = [];
  const signIns = new ForgeSignIns({
    store,
    providers: [github(browser)],
    projectsOn: () => 0,
    push: (view) => pushed.push(view),
    now: () => 1_000,
  });
  const signInAs = async (token: string, add: boolean) => {
    browser.token = token;
    const ended = new Promise<string>((resolve) => {
      void signIns.signIn("github.com", { add, onEnd: resolve });
    });
    return ended;
  };
  return { root, store, signIns, signInAs, pushed };
}

describe("several accounts on one host", () => {
  it("keeps the first account as the host's default file and a second in accounts/<login>", async () => {
    const { root, store, signIns, signInAs } = setup();
    expect(await signInAs("tok_alice", false)).toBe("signed-in");
    expect(await signInAs("tok_bob", true)).toBe("signed-in");

    expect(store.read("github.com")).toMatchObject({ token: "tok_alice", login: "alice" });
    expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob", login: "Bob" });
    const bobDir = join(root, "github.com", "accounts", "200");
    expect(statSync(bobDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(bobDir, "sign-in.json")).mode & 0o777).toBe(0o600);
    expect(await signIns.token("github.com")).toBe("tok_alice");
    expect(await signIns.token("github.com", "200")).toBe("tok_bob");
    expect(signIns.view().signIns.map((row) => [row.login, row.account])).toEqual([
      ["alice", undefined],
      ["Bob", "200"],
    ]);
  });

  it("renews an account a sign-in names again instead of adding a second row", async () => {
    const { store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    await signInAs("tok_bob", false);
    await signInAs("tok_bob", true);
    expect(store.accounts("github.com")).toEqual(["200"]);
    expect(signIns.view().signIns).toHaveLength(2);
  });

  it("adds an account only under the host's number for the person, never by a login alone", async () => {
    const root = join(scratchDir("infinitary-accounts-numberless-"), "forges");
    const store = new ForgeSignInStore(root);
    const people: Record<string, { login: string; id?: string }> = {
      tok_alice: { login: "alice", id: "100" },
      tok_alice_numberless: { login: "alice" },
      tok_carol_numberless: { login: "carol" },
    };
    const browser = { token: "tok_alice" };
    const signIns = new ForgeSignIns({
      store,
      providers: [
        {
          ...github(browser),
          whoAmI: async (token) => ({ state: "ok", ...(people[token] ?? { login: "nobody" }) }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
    });
    const signInAs = (token: string, add: boolean) => {
      browser.token = token;
      return new Promise<string>((resolve) => {
        void signIns.signIn("github.com", { add, onEnd: resolve });
      });
    };
    await signInAs("tok_alice", false);
    // A number-less answer matching the verified account by login neither replaces it nor adds a row,
    // and one for a new login does not create a folder named after it.
    expect(await signInAs("tok_alice_numberless", true)).not.toBe("signed-in");
    expect(await signInAs("tok_carol_numberless", true)).not.toBe("signed-in");
    expect(store.read("github.com")).toMatchObject({ token: "tok_alice", userId: "100" });
    expect(store.accounts("github.com")).toEqual([]);
  });

  it("with one account changes nothing: no account field and no accounts folder", async () => {
    const { root, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    expect(signIns.view().signIns.map((row) => row.account)).toEqual([undefined]);
    expect(existsSync(join(root, "github.com", "accounts"))).toBe(false);
  });

  it("makes another account the default, its commit identity moving with it", async () => {
    const { store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    const bob = store.read("github.com", "200");
    if (!bob || bob === "unreadable") throw new Error("bob missing");
    const identity = { name: "Bob B", email: "bob@example.invalid" };
    signIns.setCommitIdentity("github.com", identity, commitIdentityRevision(bob), "200");

    signIns.makeDefault("github.com", "200");

    expect(await signIns.token("github.com")).toBe("tok_bob");
    expect(await signIns.token("github.com", "100")).toBe("tok_alice");
    expect(signIns.commitIdentity("github.com")).toEqual(identity);
    expect(signIns.commitIdentity("github.com", "100")).toBeNull();
    expect(store.accounts("github.com")).toEqual(["100"]);
  });

  it("signing out the default promotes the oldest account that remains", async () => {
    const { store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);

    signIns.signOut("github.com");

    expect(await signIns.token("github.com")).toBe("tok_bob");
    expect(store.accounts("github.com")).toEqual([]);
    expect(signIns.accountsOn("github.com")).toHaveLength(1);
  });

  it("fixes which connection each sign-in is before a swap, so it follows the person", async () => {
    const { store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    signIns.makeDefault("github.com", "200");
    expect(
      signIns.accountsOn("github.com").map((a) => [a.login?.toLowerCase(), a.connection]),
    ).toEqual([
      ["bob", "account"],
      ["alice", "."],
    ]);
    expect(store.read("github.com", "100")).toMatchObject({ connection: "." });
  });

  it("signing out one account leaves the other signed in", async () => {
    const { signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    signIns.signOut("github.com", "200");
    expect(await signIns.token("github.com", "200")).toBeUndefined();
    expect(await signIns.token("github.com")).toBe("tok_alice");
  });

  it("reads a host's older single-file layout as its default account", async () => {
    const { store, signIns } = setup();
    store.write("github.com", { token: "tok_alice", scopes: [], login: "alice", createdAt: 5 });
    expect(signIns.accountsOn("github.com")).toEqual([
      // A sign-in shipped before the host's number was kept has none yet, so no durable pick names it.
      { account: undefined, login: "alice", id: null },
    ]);
    expect(readFileSync(join(store.dirFor("github.com"), "sign-in.json"), "utf8")).toContain(
      "tok_alice",
    );
  });

  it("keeps a host's routes in one file the git helper reads, and drops them when empty", () => {
    const { store } = setup();
    store.write("github.com", { token: "t", scopes: [], login: "alice", createdAt: 1 });
    store.setRoutes("github.com", new Map([["pexelo-sk/visionplus", "bob"]]));
    expect(readFileSync(join(store.dirFor("github.com"), "routes"), "utf8")).toBe(
      "pexelo-sk/visionplus\tbob\n",
    );
    expect(store.routes("github.com").get("pexelo-sk/visionplus")).toBe("bob");
    store.setRoutes("github.com", new Map());
    expect(store.routes("github.com").size).toBe(0);
  });
});

describe("which account serves a repository", () => {
  const accounts = [
    { account: undefined, login: "m-moravcik", id: "1" },
    { account: "2", login: "pexelo-sk", id: "2" },
    { account: "3", login: "aventic-sk", id: "3" },
  ];
  const orgs = new Map([["1", ["monivio"]]]);

  it("uses the account whose login is the repository's owner, whatever the case", () => {
    expect(chooseAccount(accounts, "Pexelo-SK", null)).toBe("2");
    expect(chooseAccount(accounts, "m-moravcik", null)).toBeUndefined();
  });

  it("uses the one account that belongs to the owning organization", () => {
    expect(chooseAccount(accounts, "monivio", null, orgs)).toBeUndefined();
    const other = new Map([["3", ["acme"]]]);
    expect(chooseAccount(accounts, "acme", null, other)).toBe("3");
  });

  it("lets the repository's own pick win, and falls back to the default for an unknown owner", () => {
    expect(chooseAccount(accounts, "pexelo-sk", "3")).toBe("3");
    expect(chooseAccount(accounts, "someone-else", null)).toBeUndefined();
    expect(chooseAccount(accounts, "pexelo-sk", "signed-out-account")).toBe("2");
  });

  it("is always the default with one account or none", () => {
    expect(chooseAccount([accounts[1]!], "pexelo-sk", null)).toBeUndefined();
    expect(chooseAccount([], "pexelo-sk", "x")).toBeUndefined();
  });

  it("does not choose by organization when two accounts belong to it", () => {
    const both = new Map([
      ["pexelo-sk", ["acme"]],
      ["aventic-sk", ["acme"]],
    ]);
    expect(chooseAccount(accounts, "acme", null, both)).toBeUndefined();
  });
});

describe("GitHub CLI accounts on one host", () => {
  // INA-3's approved plan (#585), the review's finding: a named GitHub CLI
  // account asks for its own login's token after it becomes the default.
  it("asks GitHub CLI for the named account's token after promotion, never its active one", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-"), "forges");
    const asked: (string | undefined)[] = [];
    const logins: Record<string, string> = { "tok-alice": "alice", "tok-bob": "bob" };
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => ({
            state: "ok",
            login: logins[token] ?? "nobody",
            id: token === "tok-bob" ? "200" : "100",
          }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
      cli: {
        find: () => "/opt/gh",
        token: async (_program, _host, user) => {
          asked.push(user);
          return { token: user === "bob" ? "tok-bob" : "tok-alice" };
        },
      },
    });
    expect(await signIns.signInWithCli("github.com", { user: "alice" })).toMatchObject({
      ok: true,
    });
    expect(await signIns.signInWithCli("github.com", { add: true, user: "bob" })).toMatchObject({
      ok: true,
    });
    signIns.makeDefault("github.com", "200");
    asked.length = 0;
    const got = await signIns.token("github.com");
    expect(got).toBe("tok-bob");
    expect(asked).toEqual(["bob"]);
  });

  // INA-3: repairing one person's CLI sign-in never adds or replaces another person.
  it("repairs a CLI account only as that person, refusing whoever else GitHub CLI answers with", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-again-"), "forges");
    const people: Record<string, { login: string; id: string }> = {
      "tok-alice": { login: "alice", id: "100" },
      "tok-bob": { login: "bob", id: "200" },
      "tok-reassigned": { login: "alice", id: "300" },
      "tok-no-number": { login: "alice", id: "" },
    };
    let active = "tok-alice";
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => ({
            state: "ok",
            login: people[token]?.login ?? "nobody",
            ...(people[token]?.id ? { id: people[token].id } : {}),
          }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
      cli: { find: () => "/opt/gh", token: async () => ({ token: active }) },
    });
    await signIns.signInWithCli("github.com", { user: "alice" });
    active = "tok-bob";
    await signIns.signInWithCli("github.com", { add: true, user: "bob" });
    const before = signIns.accountsOn("github.com").map((entry) => entry.id);
    expect(before).toEqual(["100", "200"]);

    // Alice's login now answers with another person: neither a new account nor a replacement results.
    active = "tok-reassigned";
    expect(
      await signIns.accountOrder({
        kind: "add-cli",
        host: "github.com",
        user: "alice",
        account: "#100",
      }),
    ).toMatchObject({ ok: false });
    expect(signIns.accountsOn("github.com").map((entry) => entry.id)).toEqual(before);

    // An answer that names no number is not the verified person either, though the login matches.
    active = "tok-no-number";
    expect(
      await signIns.accountOrder({
        kind: "add-cli",
        host: "github.com",
        user: "alice",
        account: "#100",
      }),
    ).toMatchObject({ ok: false });
    expect(signIns.accountsOn("github.com").map((entry) => entry.id)).toEqual(before);

    active = "tok-alice";
    expect(
      await signIns.accountOrder({
        kind: "add-cli",
        host: "github.com",
        user: "alice",
        account: "#100",
      }),
    ).toMatchObject({ ok: true });
    expect(signIns.accountsOn("github.com").map((entry) => entry.id)).toEqual(before);
  });

  // The review's finding on CLI credentials (#585): GitHub CLI's answer is the account's only when the host says so.
  it("gives no token when GitHub CLI answers with another person's credential", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-mismatch-"), "forges");
    const people: Record<string, { login: string; id: string }> = {
      "tok-alice": { login: "alice", id: "100" },
      "tok-bob": { login: "bob", id: "200" },
    };
    let active = "tok-alice";
    let clock = 1_000;
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => {
            const who = people[token];
            return who ? { state: "ok", ...who } : { state: "rejected" };
          },
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => clock,
      cli: {
        find: () => "/opt/gh",
        token: async (_program, _host, user) => ({
          token: user === "bob" && active === "tok-bob" ? "tok-bob" : active,
        }),
      },
    });
    await signIns.signInWithCli("github.com", { user: "alice" });
    active = "tok-bob";
    await signIns.signInWithCli("github.com", { add: true, user: "bob" });
    active = "tok-alice";
    // Past the minute a CLI answer is kept for.
    clock += 120_000;
    // GitHub CLI's active user is alice, whoever was asked for.
    expect(await signIns.token("github.com", "200")).toBeUndefined();
    active = "tok-bob";
    clock += 120_000;
    expect(await signIns.token("github.com", "200")).toBe("tok-bob");
  });

  // The review's finding on kept writes (#585): an identity check that cannot answer is no match, even on a one-account host.
  it("gives no token when GitHub's answer about the CLI credential is unavailable", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-unavailable-"), "forges");
    let reachable = true;
    let clock = 1_000;
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async () =>
            reachable
              ? { state: "ok", login: "alice", id: "100" }
              : { state: "unavailable", reason: "offline" },
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => clock,
      cli: { find: () => "/opt/gh", token: async () => ({ token: "tok-alice" }) },
    });
    await signIns.signInWithCli("github.com", { user: "alice" });
    reachable = false;
    // Past the minute a CLI answer is kept for.
    clock += 120_000;
    expect(await signIns.token("github.com", undefined, "100")).toBeUndefined();
    reachable = true;
    clock += 120_000;
    expect(await signIns.token("github.com", undefined, "100")).toBe("tok-alice");
  });

  it("answers the default for a repository when the chooser says default, whoever owns it", () => {
    const { signIns } = setup();
    signIns.setAccountChoice(() => undefined);
    expect(signIns.accountFor("github.com", "bob", "app")).toBeUndefined();
  });
});

describe("signing out the default", () => {
  // INA-3's approved plan (#585), the review's finding: an unreadable account
  // is never the one that takes the default's place, and nothing is deleted first.
  it("promotes the oldest readable account and leaves an unreadable one alone", async () => {
    const { root, store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    mkdirSync(join(root, "github.com", "accounts", "aaa-broken"), { recursive: true });
    writeFileSync(join(root, "github.com", "accounts", "aaa-broken", "sign-in.json"), "{not json");
    signIns.signOut("github.com");
    expect(signIns.loginOf("github.com")).toBe("Bob");
    expect(store.read("github.com")).toMatchObject({ login: "Bob" });
    expect(existsSync(join(root, "github.com", "accounts", "200"))).toBe(false);
  });
});

describe("a default's sign-out names who left", () => {
  // INA-3: the accounts have moved by the time a card is taken down, so the change itself says who left.
  it("carries the leaving person's number, not the number of whoever takes the default's place", async () => {
    const root = join(scratchDir("infinitary-signout-person-"), "forges");
    const store = new ForgeSignInStore(root);
    const record = (token: string, login: string, userId: string) => ({
      token,
      scopes: [],
      login,
      userId,
      createdAt: 1,
    });
    store.write("github.com", record("tok_alice", "alice", "100"));
    store.write("github.com", record("tok_bob", "bob", "200"), "200");
    const changes: { person?: string; account?: string; to: string }[] = [];
    const signIns = new ForgeSignIns({
      store,
      providers: [github({ token: "tok_alice" })],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
      onHealthChange: (change) => changes.push(change),
    });
    await signIns.checkNow("github.com");
    changes.length = 0;
    signIns.signOut("github.com");
    expect(changes.filter((change) => change.to === "none")).toEqual([
      expect.objectContaining({ person: "100" }),
    ]);
    expect(cardsAfterSignOut("github.com", "100", 1)).toEqual([
      "card-forge-github.com-account-100",
    ]);
    expect(cardsAfterSignOut("github.com", "100", 0)).toEqual([
      "card-forge-github.com-account-100",
      "card-forge-github.com",
    ]);
  });
});

/**
 * The captain's pick "Use stable IDs and keep saved overrides" (#585): an
 * account is the host's number for the person, so a renamed login keeps its
 * folder and every pick of it.
 */
describe("accounts by the host's own number", () => {
  const IDS: Record<string, { login: string; id: string }> = {
    tok_alice: { login: "alice", id: "100" },
    tok_bob: { login: "Bob", id: "200" },
    tok_bob_renamed: { login: "bobby", id: "200" },
    tok_mallory: { login: "mallory", id: "300" },
  };
  function withIds() {
    const root = join(scratchDir("infinitary-account-ids-"), "forges");
    const store = new ForgeSignInStore(root);
    const browser = { token: "tok_alice" };
    const provider: ForgeSignInProvider = {
      host: "github.com",
      name: "GitHub",
      start: async () => CODE,
      wait: async () => ({ outcome: "signed-in", token: browser.token, scopes: [] }),
      whoAmI: async (token) => {
        const who = IDS[token];
        return who ? { state: "ok", login: who.login, id: who.id } : { state: "rejected" };
      },
    };
    const signIns = new ForgeSignIns({
      store,
      providers: [provider],
      projectsOn: () => 0,
      push: () => undefined,
      now: () => 1_000,
    });
    const signInAs = (token: string, options: { add?: boolean; again?: string }) => {
      browser.token = token;
      return new Promise<string>((resolve) => {
        void signIns.signIn("github.com", { ...options, onEnd: resolve });
      });
    };
    return { root, store, signIns, signInAs, browser };
  }

  it("keeps an account under the host's number and offers that number as its id", async () => {
    const { store, signIns, signInAs } = withIds();
    await signInAs("tok_alice", {});
    await signInAs("tok_bob", { add: true });
    expect(store.accounts("github.com")).toEqual(["200"]);
    expect(signIns.accountsOn("github.com")).toEqual([
      { account: undefined, login: "alice", id: "100" },
      { account: "200", login: "Bob", id: "200" },
    ]);
    expect(signIns.view().signIns.map((row) => row.id)).toEqual(["100", "200"]);
  });

  it("renews a renamed account in its own folder instead of adding a third", async () => {
    const { store, signIns, signInAs } = withIds();
    await signInAs("tok_alice", {});
    await signInAs("tok_bob", { add: true });
    await signInAs("tok_bob_renamed", { add: true });
    expect(store.accounts("github.com")).toEqual(["200"]);
    expect(store.read("github.com", "200")).toMatchObject({ login: "bobby", userId: "200" });
    expect(chooseAccount(signIns.accountsOn("github.com"), "acme", "200")).toBe("200");
  });

  it("signing an account in again refuses another person's sign-in and keeps the account's", async () => {
    const { store, signInAs } = withIds();
    await signInAs("tok_alice", {});
    await signInAs("tok_bob", { add: true });
    expect(await signInAs("tok_mallory", { add: true, again: "200" })).toBe("failed");
    expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob" });
    expect(store.accounts("github.com")).toEqual(["200"]);
    expect(await signInAs("tok_bob_renamed", { add: true, again: "200" })).toBe("signed-in");
    expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob_renamed" });
  });

  it("signs the person named by number in again after a default swap, never the one who now holds the slot", async () => {
    const { store, signIns, signInAs } = withIds();
    await signInAs("tok_alice", {});
    await signInAs("tok_bob", { add: true });
    // Bob's row was opened as the secondary account; the default is swapped before the code is entered.
    await signIns.accountOrder({ kind: "make-default", host: "github.com", account: "200" });
    expect(store.read("github.com")).toMatchObject({ token: "tok_bob" });

    // `#200` is bob wherever he sits: alice's token is refused, bob's renews the default file.
    expect(await signInAs("tok_alice", { add: true, again: "#200" })).toBe("failed");
    expect(await signInAs("tok_bob_renamed", { add: true, again: "#200" })).toBe("signed-in");
    expect(store.read("github.com")).toMatchObject({ token: "tok_bob_renamed", userId: "200" });
    expect(store.read("github.com", "100")).toMatchObject({ token: "tok_alice" });
  });
});

describe("a swap a stop interrupted", () => {
  // INA-3's plan: the pair of sign-ins and their commit identities survives a stop
  // at any point of making an account the default or signing the default out.
  const record = (token: string, login: string, userId: string) => ({
    token,
    scopes: [],
    login,
    userId,
    createdAt: 1,
  });
  function twoAccounts(prefix: string) {
    const root = join(scratchDir(prefix), "forges");
    const store = new ForgeSignInStore(root);
    store.write("github.com", record("tok_alice", "alice", "100"));
    store.write("github.com", record("tok_bob", "bob", "200"), "200");
    for (const [account, who] of [
      [undefined, "alice"],
      ["200", "bob"],
    ] as const)
      writeFileSync(
        join(store.dirFor("github.com", account), "commit-identity.json"),
        JSON.stringify({ who }),
      );
    return { root, store, host: store.dirFor("github.com") };
  }
  const expectSwapped = (store: ForgeSignInStore, host: string) => {
    expect(store.read("github.com")).toMatchObject({ token: "tok_bob" });
    expect(store.read("github.com", "100")).toMatchObject({ token: "tok_alice" });
    expect(JSON.parse(readFileSync(join(host, "commit-identity.json"), "utf8"))).toEqual({
      who: "bob",
    });
    expect(
      JSON.parse(
        readFileSync(join(store.dirFor("github.com", "100"), "commit-identity.json"), "utf8"),
      ),
    ).toEqual({ who: "alice" });
    expect(existsSync(join(host, "swap.journal"))).toBe(false);
    expect(existsSync(join(host, "accounts.swap"))).toBe(false);
    expect(existsSync(store.dirFor("github.com", "200"))).toBe(false);
  };
  /** The journal and staging a swap writes, built by hand so a test can stop it at any step. */
  function journaled(store: ForgeSignInStore, host: string) {
    const staging = join(host, "accounts.swap");
    const there = store.dirFor("github.com", "200");
    const kept = store.dirFor("github.com", "100");
    const names = ["sign-in.json", "commit-identity.json"];
    const place: [string, string][] = [];
    for (const [from, role, to] of [
      [host, "outgoing", kept],
      [there, "default", host],
    ] as const)
      for (const name of names) {
        const staged = join(staging, role, name);
        mkdirSync(join(staging, role), { recursive: true });
        copyFileSync(join(from, name), staged);
        place.push([staged, join(to, name)]);
      }
    writeFileSync(
      join(host, "swap.journal"),
      JSON.stringify({ place, remove: [], drop: [there, staging] }),
    );
    return { place, kept };
  }

  it("is finished forward at the next start from any step, both sign-ins and both identities intact", () => {
    for (const made of [0, 1, 2, 3, 4]) {
      const { root, store, host } = twoAccounts(`infinitary-swap-forward-${made}-`);
      const { place, kept } = journaled(store, host);
      mkdirSync(kept, { recursive: true });
      for (const [staged, target] of place.slice(0, made)) renameSync(staged, target);

      new ForgeSignInStore(root).recoverAll();

      expectSwapped(store, host);
    }
  });

  it("changes nothing when it stopped before its journal was written, and clears the staging", () => {
    const { root, store, host } = twoAccounts("infinitary-swap-unjournaled-");
    mkdirSync(join(host, "accounts.swap", "default"), { recursive: true });
    writeFileSync(join(host, "accounts.swap", "default", "sign-in.json"), "{}");

    new ForgeSignInStore(root).recoverAll();

    expect(store.read("github.com")).toMatchObject({ token: "tok_alice" });
    expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob" });
    expect(existsSync(join(host, "accounts.swap"))).toBe(false);
  });

  it("leaves both sign-ins as they were, with no journal, when a place it must write to is not a file", () => {
    const { store, host } = twoAccounts("infinitary-swap-blocked-");
    // The default's place under its own number is taken by a folder.
    mkdirSync(join(store.dirFor("github.com", "100"), "sign-in.json", "inside"), {
      recursive: true,
    });

    expect(() => store.makeDefault("github.com", "200")).toThrow();

    expect(store.read("github.com")).toMatchObject({ token: "tok_alice" });
    expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob" });
    expect(existsSync(join(host, "swap.journal"))).toBe(false);
    expect(existsSync(join(host, "accounts.swap"))).toBe(false);
  });

  it("refuses a swap whose commit identity cannot be removed or placed, before any file moves", () => {
    for (const act of ["makeDefault", "promote"] as const) {
      const { store, host } = twoAccounts(`infinitary-swap-identity-blocked-${act}-`);
      // The incoming account has no commit identity, so the default's must be removed; a folder holds its place.
      rmSync(join(store.dirFor("github.com", "200"), "commit-identity.json"));
      rmSync(join(host, "commit-identity.json"));
      mkdirSync(join(host, "commit-identity.json", "inside"), { recursive: true });

      expect(() => store[act]("github.com", "200")).toThrow();

      expect(store.read("github.com")).toMatchObject({ token: "tok_alice" });
      expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob" });
      expect(existsSync(join(host, "swap.journal"))).toBe(false);
      expect(existsSync(join(host, "accounts.swap"))).toBe(false);
    }
  });

  // A parent that takes no changes lets the files move and then stops the account's folder being
  // dropped, so the swap is refused before it begins rather than finished halfway.
  it.skipIf(process.getuid?.() === 0)(
    "refuses a swap whose source folder cannot be dropped, before any file moves",
    () => {
      for (const act of ["makeDefault", "promote"] as const) {
        const { store, host } = twoAccounts(`infinitary-swap-undroppable-${act}-`);
        const accounts = join(host, "accounts");
        chmodSync(accounts, 0o500);
        try {
          expect(() => store[act]("github.com", "200")).toThrow();
        } finally {
          chmodSync(accounts, 0o700);
        }
        expect(store.read("github.com")).toMatchObject({ token: "tok_alice" });
        expect(store.read("github.com", "200")).toMatchObject({ token: "tok_bob" });
        expect(existsSync(join(host, "swap.journal"))).toBe(false);
        expect(existsSync(join(host, "accounts.swap"))).toBe(false);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "serves no sign-in on a host whose journaled swap cannot be finished, and finishes it once it can",
    () => {
      const { root, store, host } = twoAccounts("infinitary-swap-withheld-");
      const { kept } = journaled(store, host);
      mkdirSync(kept, { recursive: true });
      const accounts = join(host, "accounts");
      chmodSync(accounts, 0o500);
      try {
        new ForgeSignInStore(root).recoverAll();
        // The files were placed and the source folder could not be dropped: nothing is served.
        expect(store.read("github.com")).toBeUndefined();
        expect(store.accounts("github.com")).toEqual([]);
        expect(store.hosts()).toContain("github.com");
      } finally {
        chmodSync(accounts, 0o700);
      }
      new ForgeSignInStore(root).recoverAll();
      expectSwapped(store, host);
    },
  );

  // INA-3: an unfinished swap is unavailable for changes, not signed out: its journal and staged
  // copies are all that recover the two accounts it was moving.
  it.skipIf(process.getuid?.() === 0)(
    "refuses to sign in, sign out or edit on a host whose swap is unfinished, keeping what recovers it",
    () => {
      const { root, store, host } = twoAccounts("infinitary-swap-refuses-");
      const { kept } = journaled(store, host);
      mkdirSync(kept, { recursive: true });
      const accounts = join(host, "accounts");
      chmodSync(accounts, 0o500);
      try {
        const signIns = new ForgeSignIns({
          store: new ForgeSignInStore(root),
          providers: [github({ token: "tok_alice" })],
          projectsOn: () => 0,
          push: () => {},
          now: () => 1_000,
        });
        expect(() => signIns.signOut("github.com")).toThrow(/unfinished/);
        expect(() => signIns.signOut("github.com", "200")).toThrow(/unfinished/);
        expect(() => signIns.makeDefault("github.com", "200")).toThrow();
        expect(() =>
          store.replace("github.com", {
            token: "tok_new",
            scopes: [],
            login: "alice",
            createdAt: 2,
          }),
        ).toThrow(/unfinished/);
        expect(existsSync(join(host, "swap.journal"))).toBe(true);
        expect(existsSync(join(host, "accounts.swap"))).toBe(true);
      } finally {
        chmodSync(accounts, 0o700);
      }
      new ForgeSignInStore(root).recoverAll();
      expectSwapped(store, host);
    },
  );

  // INA-3: an order made while the host was withheld never runs against the recovered host.
  it("refuses a sign-out issued before a swap's replay could finish, and keeps both recovered sign-ins", () => {
    const { root, store, host } = twoAccounts("infinitary-swap-stale-order-");
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [github({ token: "tok_alice" })],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
    });
    const { kept } = journaled(store, host);
    mkdirSync(kept, { recursive: true });

    expect(() => signIns.signOut("github.com")).toThrow(/finished/);

    expectSwapped(store, host);
    expect(signIns.accountsOn("github.com").map((entry) => entry.id)).toEqual(["200", "100"]);
  });

  // INA-3: a replay finished by a refused order moves sign-ins under the process's caches.
  it("drops what was kept for a slot when a refused order finishes a swap, and refuses an untargeted sign-in", async () => {
    const root = join(scratchDir("infinitary-swap-caches-"), "forges");
    const people: Record<string, { login: string; id: string }> = {
      "tok-alice": { login: "alice", id: "100" },
      "tok-bob": { login: "bob", id: "200" },
    };
    const asked: (string | undefined)[] = [];
    const store = new ForgeSignInStore(root);
    const signIns = new ForgeSignIns({
      store,
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => ({ state: "ok", ...(people[token] ?? { login: "nobody" }) }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
      cli: {
        find: () => "/opt/gh",
        token: async (_program, _host, user) => {
          asked.push(user);
          return { token: user === "bob" ? "tok-bob" : "tok-alice" };
        },
      },
    });
    await signIns.signInWithCli("github.com", { user: "alice" });
    await signIns.signInWithCli("github.com", { add: true, user: "bob" });
    const host = store.dirFor("github.com");
    for (const account of [undefined, "200"] as const)
      writeFileSync(
        join(store.dirFor("github.com", account), "commit-identity.json"),
        JSON.stringify({ who: account ?? "alice" }),
      );
    // Alice's token is kept for the default slot; then a swap whose replay can finish stands.
    expect(await signIns.token("github.com")).toBe("tok-alice");
    const { kept } = journaled(store, host);
    mkdirSync(kept, { recursive: true });

    // An untargeted sign-in finds the swap standing: it is refused, and finishing the replay is all it does.
    expect(await signIns.signInWithCli("github.com", { user: "alice" })).toMatchObject({
      ok: false,
    });

    // Bob now holds the default, and the default slot answers as Bob, never from Alice's kept token.
    asked.length = 0;
    expect(await signIns.token("github.com")).toBe("tok-bob");
    expect(asked).toEqual(["bob"]);
  });

  // INA-3: nothing changes for one account: GitHub CLI is asked as it always was.
  it("asks GitHub CLI for a lone sign-in as it always did, and by number only for an approved person", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-lone-"), "forges");
    const asked: (string | undefined)[] = [];
    let calls = 0;
    let clock = 1_000;
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          // The host answers another number than the record's: only a matched credential would refuse.
          whoAmI: async (token) => ({
            state: "ok",
            login: "alice",
            id: token === "tok-first" ? "100" : "999",
          }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => clock,
      cli: {
        find: () => "/opt/gh",
        token: async (_program, _host, user) => {
          asked.push(user);
          calls += 1;
          return { token: calls === 1 ? "tok-first" : "tok-active" };
        },
      },
    });
    await signIns.signInWithCli("github.com");
    asked.length = 0;
    // What the lone read just kept was never matched to a person, so an approved person is not
    // answered from it, within its lifetime or not.
    expect(await signIns.token("github.com")).toBe("tok-first");
    asked.length = 0;
    expect(await signIns.token("github.com", undefined, "100")).toBeUndefined();
    expect(asked).toEqual(["alice"]);
    asked.length = 0;
    clock += 10 * 60_000;
    expect(await signIns.token("github.com")).toBe("tok-active");
    expect(asked).toEqual([undefined]);

    clock += 10 * 60_000;
    asked.length = 0;
    expect(await signIns.token("github.com", undefined, "100")).toBeUndefined();
    expect(asked).toEqual(["alice"]);
  });

  // INA-3: a credential matched to one number never answers for the number a sign-in holds now.
  it("does not reuse a matched GitHub CLI token once the slot holds another number", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-rebound-"), "forges");
    const store = new ForgeSignInStore(root);
    let calls = 0;
    let held = "tok-a";
    const signIns = new ForgeSignIns({
      store,
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => ({
            state: "ok",
            login: token === "tok-a" ? "alice" : "carol",
            id: token === "tok-a" ? "100" : "300",
          }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => 1_000,
      cli: {
        find: () => "/opt/gh",
        token: async () => {
          calls += 1;
          return { token: held };
        },
      },
    });
    await signIns.signInWithCli("github.com", { user: "alice" });
    expect(await signIns.token("github.com", undefined, "100")).toBe("tok-a");
    expect(await signIns.token("github.com", undefined, "100")).toBe("tok-a");
    expect(calls).toBe(2);
    held = "tok-b";
    store.write("github.com", {
      token: "",
      way: "cli",
      program: "/opt/gh",
      scopes: [],
      login: "carol",
      userId: "300",
      createdAt: 2,
    });
    expect(await signIns.token("github.com", undefined, "300")).toBe("tok-b");
    expect(calls).toBe(3);
  });

  // INA-3: approval for one person never lets another's lookup, still running, answer for it.
  it("does not let an approved person's ask join a lone read that is still running", async () => {
    const root = join(scratchDir("infinitary-accounts-cli-overlap-"), "forges");
    const releases: (() => void)[] = [];
    let calls = 0;
    let clock = 1_000;
    const signIns = new ForgeSignIns({
      store: new ForgeSignInStore(root),
      providers: [
        {
          host: "github.com",
          name: "GitHub",
          start: async () => CODE,
          wait: async () => ({ outcome: "denied" }),
          whoAmI: async (token) => ({
            state: "ok",
            login: "alice",
            id: token === "tok-first" ? "100" : "999",
          }),
        },
      ],
      projectsOn: () => 0,
      push: () => {},
      now: () => clock,
      cli: {
        find: () => "/opt/gh",
        token: (_program, _host, _user) =>
          new Promise((resolve) => {
            calls += 1;
            const token = calls === 1 ? "tok-first" : "tok-active";
            releases.push(() => resolve({ token }));
          }),
      },
    });
    const signing = signIns.signInWithCli("github.com");
    releases.shift()?.();
    await signing;
    calls = 1;
    clock += 10 * 60_000;
    const lone = signIns.token("github.com");
    const approved = signIns.token("github.com", undefined, "100");
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(releases).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    expect(await lone).toBeDefined();
    expect(await approved).toBeUndefined();
  });

  it("keeps the helpers other programs answer with reset for a host whose swap is unfinished", () => {
    const { store, host } = twoAccounts("infinitary-swap-filed-");
    const sources = {
      store,
      providers: [],
      servers: [{ kind: "github" as const, hosts: ["github.com"] }],
    };
    expect(forgeFiledHosts(sources)).toEqual(["github.com"]);
    const { place, kept } = journaled(store, host);
    mkdirSync(kept, { recursive: true });
    for (const [staged, target] of place.slice(0, 1)) renameSync(staged, target);
    expect(store.read("github.com")).toBeUndefined();
    expect(forgeFiledHosts(sources)).toEqual(["github.com"]);
  });

  it("keeps resetting another program's git helper for a host whose swap is unfinished, and for the others", () => {
    const { root, store, host } = twoAccounts("infinitary-swap-helper-");
    store.write("gitea.example", { token: "t", scopes: [], login: "dev", createdAt: 1 });
    const sources = {
      store,
      providers: [],
      servers: [{ kind: "github" as const, hosts: ["github.com", "gitea.example"] }],
    };
    configureGitSignIn({
      askpass: "/opt/askpass",
      signInDir: root,
      hosts: () => forgeFiledHosts(sources),
    });
    try {
      const { place, kept } = journaled(store, host);
      mkdirSync(kept, { recursive: true });
      for (const [staged, target] of place.slice(0, 1)) renameSync(staged, target);
      const reset = gitHelperResetParameters();
      expect(reset).toContain("'credential.https://github.com.helper='");
      expect(reset).toContain("'credential.https://gitea.example.helper='");
    } finally {
      configureGitSignIn(undefined);
    }
  });

  it("opens every other host when one host's interrupted swap cannot be finished", () => {
    const { root, store, host } = twoAccounts("infinitary-swap-isolated-");
    const { place, kept } = journaled(store, host);
    mkdirSync(kept, { recursive: true });
    for (const [staged, target] of place.slice(0, 2)) renameSync(staged, target);
    // A host that sorts first whose journal asks to remove a folder: it cannot finish.
    const stuck = join(root, "gitea.example");
    mkdirSync(join(stuck, "blocked"), { recursive: true });
    writeFileSync(
      join(stuck, "swap.journal"),
      JSON.stringify({ place: [], remove: [join(stuck, "blocked")], drop: [] }),
    );

    expect(() => new ForgeSignInStore(root).recoverAll()).not.toThrow();

    expectSwapped(store, host);
  });

  it("never repeats a finished step: a stop after every file was placed keeps the promoted account", () => {
    const { root, store, host } = twoAccounts("infinitary-swap-done-");
    const { place, kept } = journaled(store, host);
    mkdirSync(kept, { recursive: true });
    for (const [staged, target] of place) renameSync(staged, target);
    // The old default was already replaced; only the clean-up is left.
    new ForgeSignInStore(root).recoverAll();
    new ForgeSignInStore(root).recoverAll();

    expectSwapped(store, host);
  });

  it("makes a swap and a default's sign-out in one pass when nothing stops", () => {
    const { store, host } = twoAccounts("infinitary-swap-plain-");
    store.makeDefault("github.com", "200");
    expectSwapped(store, host);

    const second = twoAccounts("infinitary-promote-plain-");
    second.store.promote("github.com", "200");
    expect(second.store.read("github.com")).toMatchObject({ token: "tok_bob" });
    expect(second.store.accounts("github.com")).toEqual([]);
  });

  it("keeps a connection stamp across the same person's new sign-in, and a login is no durable pick", () => {
    const root = join(scratchDir("infinitary-stamp-keep-"), "forges");
    const store = new ForgeSignInStore(root);
    const record = (token: string, login: string) => ({
      token,
      scopes: [],
      login,
      userId: "200",
      createdAt: 1,
    });
    store.write("github.com", { ...record("tok_alice", "alice"), userId: "100" });
    store.write(
      "github.com",
      { ...record("tok_bob", "bob"), connection: "account" as const },
      "200",
    );
    store.replace("github.com", record("tok_bob_renewed", "bob"), "200");
    expect(store.read("github.com", "200")).toMatchObject({
      token: "tok_bob_renewed",
      connection: "account",
    });
    const accounts = [
      { account: undefined, login: "alice", id: "100" },
      { account: "200", login: "bob", id: "200" },
    ];
    expect(chooseAccount(accounts, "alice", "200")).toBe("200");
    expect(chooseAccount(accounts, "carol", "bob")).toBeUndefined();
  });
});
