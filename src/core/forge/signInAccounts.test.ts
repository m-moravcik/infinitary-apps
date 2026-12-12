import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ForgesView } from "@shared/forges";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  chooseAccount,
  commitIdentityRevision,
  type ForgeDeviceCode,
  type ForgeSignInProvider,
  ForgeSignInStore,
  ForgeSignIns,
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
    whoAmI: async (token) => ({ state: "ok", login: LOGINS[token] ?? "nobody" }),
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
    expect(store.read("github.com", "bob")).toMatchObject({ token: "tok_bob", login: "Bob" });
    const bobDir = join(root, "github.com", "accounts", "bob");
    expect(statSync(bobDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(bobDir, "sign-in.json")).mode & 0o777).toBe(0o600);
    expect(await signIns.token("github.com")).toBe("tok_alice");
    expect(await signIns.token("github.com", "bob")).toBe("tok_bob");
    expect(signIns.view().signIns.map((row) => [row.login, row.account])).toEqual([
      ["alice", undefined],
      ["Bob", "bob"],
    ]);
  });

  it("renews an account a sign-in names again instead of adding a second row", async () => {
    const { store, signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    await signInAs("tok_bob", false);
    await signInAs("tok_bob", true);
    expect(store.accounts("github.com")).toEqual(["bob"]);
    expect(signIns.view().signIns).toHaveLength(2);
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
    const bob = store.read("github.com", "bob");
    if (!bob || bob === "unreadable") throw new Error("bob missing");
    const identity = { name: "Bob B", email: "bob@example.invalid" };
    signIns.setCommitIdentity("github.com", identity, commitIdentityRevision(bob), "bob");

    signIns.makeDefault("github.com", "bob");

    expect(await signIns.token("github.com")).toBe("tok_bob");
    expect(await signIns.token("github.com", "alice")).toBe("tok_alice");
    expect(signIns.commitIdentity("github.com")).toEqual(identity);
    expect(signIns.commitIdentity("github.com", "alice")).toBeNull();
    expect(store.accounts("github.com")).toEqual(["alice"]);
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

  it("signing out one account leaves the other signed in", async () => {
    const { signIns, signInAs } = setup();
    await signInAs("tok_alice", false);
    await signInAs("tok_bob", true);
    signIns.signOut("github.com", "bob");
    expect(await signIns.token("github.com", "bob")).toBeUndefined();
    expect(await signIns.token("github.com")).toBe("tok_alice");
  });

  it("reads a host's older single-file layout as its default account", async () => {
    const { store, signIns } = setup();
    store.write("github.com", { token: "tok_alice", scopes: [], login: "alice", createdAt: 5 });
    expect(signIns.accountsOn("github.com")).toEqual([{ account: undefined, login: "alice" }]);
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
    { account: undefined, login: "m-moravcik" },
    { account: "pexelo-sk", login: "pexelo-sk" },
    { account: "aventic-sk", login: "aventic-sk" },
  ];
  const orgs = new Map([["m-moravcik", ["monivio"]]]);

  it("uses the account whose login is the repository's owner, whatever the case", () => {
    expect(chooseAccount(accounts, "Pexelo-SK", null)).toBe("pexelo-sk");
    expect(chooseAccount(accounts, "m-moravcik", null)).toBeUndefined();
  });

  it("uses the one account that belongs to the owning organization", () => {
    expect(chooseAccount(accounts, "monivio", null, orgs)).toBeUndefined();
    const other = new Map([["aventic-sk", ["acme"]]]);
    expect(chooseAccount(accounts, "acme", null, other)).toBe("aventic-sk");
  });

  it("lets the repository's own pick win, and falls back to the default for an unknown owner", () => {
    expect(chooseAccount(accounts, "pexelo-sk", "aventic-sk")).toBe("aventic-sk");
    expect(chooseAccount(accounts, "someone-else", null)).toBeUndefined();
    expect(chooseAccount(accounts, "pexelo-sk", "signed-out-account")).toBe("pexelo-sk");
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
          whoAmI: async (token) => ({ state: "ok", login: logins[token] ?? "nobody" }),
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
    signIns.makeDefault("github.com", "bob");
    asked.length = 0;
    const got = await signIns.token("github.com");
    expect(got).toBe("tok-bob");
    expect(asked).toEqual(["bob"]);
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
    expect(existsSync(join(root, "github.com", "accounts", "bob"))).toBe(false);
  });
});
