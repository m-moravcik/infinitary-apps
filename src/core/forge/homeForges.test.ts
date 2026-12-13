/**
 * The home's wiring where projects live (`startHomeForges`) between a
 * Bitbucket sign-in and the crew (docs/forge.md, "Bitbucket sign-in and
 * projects"). INF-5192: a task whose start git refused on bitbucket.org
 * waits behind that sign-in, and a new token the person makes lets the same
 * task start, through the home's own sign-ins, cards and supervisor. Only
 * Bitbucket's API is a stand-in, answering as bitbucket.org does.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostCapabilities } from "@core/host";
import { DEFAULT_ACCOUNT, forgeSignInCardId } from "@shared/forges";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
} from "../../../tests/helpers/crewHarness";
import { SettingsStore } from "../storage/settingsStore";
import { forgeAuthRequired } from "../workspace/forgeAuth";
import { startHomeForges } from "./homeForges";

fakeCrewTimersEachTest();

const HOST = "bitbucket.org";
const API = "https://api.bitbucket.test/2.0";
const ORIGIN = "https://bitbucket.org/field-team/field-notes.git";
const FIRST_KEY = "ATATT3xFfGF0disposable_first-key=0A1B2C3D";
const NEW_KEY = "ATATT3xFfGF0disposable_new-key=4E5F6A7B";
const GIT_REFUSED = `remote: You may not have access to this repository or it no longer exists in this workspace.\nfatal: Authentication failed for '${ORIGIN}/'`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a Bitbucket sign-in at the home", () => {
  it("holds a start git refused on bitbucket.org behind its sign-in, and starts the same task once a new token replaces the kept one", async () => {
    // Bitbucket's /user answers every token it still accepts; git on the
    // project refused the first one (a token missing a repository scope).
    const accepted = new Set([FIRST_KEY]);
    vi.stubEnv("INFINITARY_BITBUCKET_API_URL", API);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "");
        if (String(input) !== `${API}/user` || !token || !accepted.has(token))
          return Response.json(
            { type: "error", error: { message: "Token is invalid" } },
            {
              status: 401,
            },
          );
        return Response.json({
          type: "user",
          nickname: "octo",
          display_name: "Octo Cat",
        });
      }),
    );
    const ctx = setup(fakeCrewmate());
    const { supervisor, tasks, workspace, cards, sessions } = ctx;
    const forges = startHomeForges({
      host: {
        app: {
          packaged: false,
          appDir: ctx.paths.fleetDir,
          resourcesDir: ctx.paths.fleetDir,
        },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    forges.attachCrew({
      supervisor,
      tasks,
      broadcastEvent: () => {},
      settings: new SettingsStore(ctx.db),
    });
    expect(
      await forges.signIns.signInWithKey({
        kind: "bitbucket",
        address: HOST,
        key: FIRST_KEY,
      }),
    ).toEqual({ ok: true, host: HOST });

    // The start's clone is refused: the home's classifier, with the hosts the
    // sign-ins know, names bitbucket.org, and the task waits behind it.
    const refused = forgeAuthRequired(
      ORIGIN,
      Object.assign(new Error("git clone failed"), { stderr: GIT_REFUSED }),
      forges.signIns.knownHosts(),
    );
    expect(refused).toMatchObject({ host: HOST, place: "Bitbucket" });
    vi.mocked(workspace.createTaskWorktree).mockRejectedValueOnce(refused);
    const { taskId } = await supervisor.intake.commission({
      title: "Field notes",
      intent: intentOf("update the field notes"),
      startAfter: { at: Date.now() - 1 },
    });
    await supervisor.starts.dispatchQueuedTask(taskId);
    expect(tasks.get(taskId)).toMatchObject({
      status: "open",
      gate: { kind: "captain", ref: `forge-sign-in:${HOST}` },
    });
    await vi.waitFor(() =>
      expect(cards().some((card) => card.id === forgeSignInCardId(HOST))).toBe(true),
    );
    expect(sessions.open).not.toHaveBeenCalled();

    // The person makes a new token and keeps it over the first, which /user
    // still accepted: the sign-in stays ok, the card comes down and the same
    // task starts.
    accepted.add(NEW_KEY);
    expect(
      await forges.signIns.signInWithKey({
        kind: "bitbucket",
        address: HOST,
        key: NEW_KEY,
      }),
    ).toEqual({ ok: true, host: HOST });
    expect(forges.signIns.stateOf(HOST)).toBe("ok");
    await vi.waitFor(() => expect(tasks.get(taskId)?.status).toBe("active"));
    expect(tasks.get(taskId)?.gate).toBeNull();
    expect(tasks.timeline(taskId).map((event) => event.text)).toEqual(
      expect.arrayContaining([expect.stringContaining("the Bitbucket sign-in is ready")]),
    );
    expect(cards().some((card) => card.id === forgeSignInCardId(HOST))).toBe(false);
    expect(sessions.open).toHaveBeenCalledTimes(1);
    expect(await forges.signIns.token(HOST)).toBe(NEW_KEY);
  });
});

/**
 * INA-3's approved plan (#585): a second GitHub account on one host the person keeps is
 * the one a repository of its own login uses, and the first stays the
 * default for every other owner.
 */
describe("two GitHub Enterprise accounts at the home", () => {
  it("answers a repository owned by the second account's login with that account", async () => {
    const logins: Record<string, string> = {
      ghp_first_disposable_key: "michal",
      ghp_second_disposable_key: "pexelo-sk",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const login = token ? logins[token] : undefined;
        if (!String(input).endsWith("/user") || !login)
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        const id = token === "ghp_first_disposable_key" ? 1 : 2;
        return Response.json({ login, id }, { headers: { "x-oauth-scopes": "repo" } });
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: {
          packaged: false,
          appDir: ctx.paths.fleetDir,
          resourcesDir: ctx.paths.fleetDir,
        },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    for (const [key, addAccount] of [
      ["ghp_first_disposable_key", undefined],
      ["ghp_second_disposable_key", true],
    ] as const)
      expect(
        await forges.signIns.signInWithKey({
          kind: "github",
          address: "code.example.test",
          key,
          ...(addAccount ? { addAccount } : {}),
        }),
      ).toEqual({ ok: true, host: "code.example.test" });

    expect(forges.signIns.accountFor("code.example.test", "pexelo-sk", "app")).toBe("2");
    expect(forges.signIns.accountFor("code.example.test", "octo-org", "app")).toBeUndefined();
    expect(await forges.signIns.token("code.example.test", "2")).toBe("ghp_second_disposable_key");
    expect(await forges.signIns.token("code.example.test")).toBe("ghp_first_disposable_key");
  });

  // Finding 8 of the review (#585): a key signed in again for one account of
  // several renews that account only; another person's key is refused.
  it("renews an account's key for the same person only, the default included", async () => {
    const logins: Record<string, { login: string; id: number }> = {
      ghp_first_disposable_key: { login: "michal", id: 1 },
      ghp_first_renewed_key: { login: "michal", id: 1 },
      ghp_second_disposable_key: { login: "pexelo-sk", id: 2 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who = token ? logins[token] : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    const address = "code.example.test";
    const keyIn = (key: string, options: { addAccount?: boolean; again?: string } = {}) =>
      forges.signIns.signInWithKey(
        { kind: "github", address, key, ...(options.addAccount ? { addAccount: true } : {}) },
        options.again ? { again: options.again } : {},
      );
    await keyIn("ghp_first_disposable_key");
    await keyIn("ghp_second_disposable_key", { addAccount: true });

    // The default's own person renews it; the second account's key never replaces it.
    expect((await keyIn("ghp_first_renewed_key", { again: DEFAULT_ACCOUNT })).ok).toBe(true);
    expect(await forges.signIns.token(address)).toBe("ghp_first_renewed_key");
    expect((await keyIn("ghp_second_disposable_key", { again: DEFAULT_ACCOUNT })).ok).toBe(false);
    expect(await forges.signIns.token(address)).toBe("ghp_first_renewed_key");
    // The second account refuses the default's person and keeps its own key.
    expect((await keyIn("ghp_first_renewed_key", { again: "2" })).ok).toBe(false);
    expect(await forges.signIns.token(address, "2")).toBe("ghp_second_disposable_key");
  });

  // INA-6 review: a key signed in again for one account tells the placement the
  // account changed, naming its host and stable number, before the held work is woken.
  it("announces a renewed account's host and number before it wakes the work it held", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who =
          token === "ghp_second_disposable_key" || token === "ghp_second_renewed_key"
            ? { login: "pexelo-sk", id: 2 }
            : token === "ghp_first_disposable_key"
              ? { login: "michal", id: 1 }
              : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    const order: string[] = [];
    forges.onCredentialsChanged((host, account) => order.push(`changed ${host} ${account}`));
    vi.spyOn(ctx.supervisor, "resumeForgeSignInTasks").mockImplementation(
      async (host, _filter, account) => {
        order.push(`woke ${host} ${account}`);
        return 0;
      },
    );
    forges.attachCrew({
      supervisor: ctx.supervisor,
      tasks: ctx.tasks,
      broadcastEvent: () => {},
      settings: new SettingsStore(ctx.db),
    });
    const address = "code.example.test";
    const keyIn = (key: string, options: { addAccount?: boolean; again?: string } = {}) =>
      forges.signIns.signInWithKey(
        { kind: "github", address, key, ...(options.addAccount ? { addAccount: true } : {}) },
        options.again ? { again: options.again } : {},
      );
    await keyIn("ghp_first_disposable_key");
    await keyIn("ghp_second_disposable_key", { addAccount: true });
    order.length = 0;

    expect((await keyIn("ghp_second_renewed_key", { again: "2" })).ok).toBe(true);
    await vi.waitFor(() => expect(order).toContain(`woke ${address} 2`));
    expect(order.indexOf(`changed ${address} 2`)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(`changed ${address} 2`)).toBeLessThan(order.indexOf(`woke ${address} 2`));
    expect(order.filter((line) => line.startsWith("changed"))).toEqual([`changed ${address} 2`]);
  });

  // The review's findings (#585): the production forge of a registered
  // repository follows its saved pick through the real requests, and a write
  // asked under one default is never signed by its replacement.
  it("signs a registered repository's requests as its saved pick, and a bound send never changes account", async () => {
    const logins: Record<string, { login: string; id: number }> = {
      ghp_first_disposable_key: { login: "michal", id: 1 },
      ghp_second_disposable_key: { login: "pexelo-sk", id: 2 },
    };
    const signedAs: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who = token ? logins[token] : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        if (String(input).endsWith("/user"))
          return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
        // Organization reads of the account chooser also arrive; the repository's own path is what is asserted.
        if (String(input).includes("/repos/")) signedAs.push(who.login);
        return Response.json({ default_branch: "main" });
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    for (const [key, addAccount] of [
      ["ghp_first_disposable_key", undefined],
      ["ghp_second_disposable_key", true],
    ] as const)
      await forges.signIns.signInWithKey({
        kind: "github",
        address: "code.example.test",
        key,
        ...(addAccount ? { addAccount } : {}),
      });
    const { repo } = await ctx.repos.setup({ kind: "init", name: "app" });
    ctx.repos.configure(repo.id, {
      origin: "https://code.example.test/octo-org/app.git",
      forgeAccount: "2",
    });
    const registered = ctx.repos.get(repo.id);
    if (!registered) throw new Error("repository missing");

    // The registry reads an address it has not been told about as plain Git, so the test names the host's kind as a sign-in would.
    const onHost = (view: typeof registered) => ({
      ...view,
      host: { kind: "github" as const, name: "code.example.test" },
    });
    const forge = forges.forgeFor(onHost(registered), ctx.paths.fleetDir);
    expect(forge.actor?.()).toBe("2");
    await forge.api?.call("GET", "/repos/octo-org/app");
    expect(signedAs).toEqual(["pexelo-sk"]);

    // A write approved as pexelo-sk is sent only as that identity: once the
    // default is another account's, the bound send refuses before anything leaves.
    forge.bindActor?.("2");
    // While the account that asked still signs it, the bound send goes out with that account's credential.
    await forge.api?.call("GET", "/repos/octo-org/app");
    expect(signedAs).toEqual(["pexelo-sk", "pexelo-sk"]);
    // A kept write goes out the same way: a POST, as the approved account and with its credential only.
    await forge.api?.call("POST", "/repos/octo-org/app/issues/1/comments", '{"body":"Thanks"}');
    expect(signedAs).toEqual(["pexelo-sk", "pexelo-sk", "pexelo-sk"]);
    ctx.repos.configure(repo.id, { forgeAccount: "1" });
    const after = forges.forgeFor(onHost(ctx.repos.get(repo.id) ?? registered), ctx.paths.fleetDir);
    expect(after.actor?.()).toBe("1");
    after.bindActor?.("2");
    await expect(after.api?.call("GET", "/repos/octo-org/app")).rejects.toThrow(/changed/);
    expect(signedAs).toEqual(["pexelo-sk", "pexelo-sk", "pexelo-sk"]);

    // A default swapped after the approval, with no pick on the repository, is caught at the
    // token itself: the slot now holds another person, whose token is never sent.
    ctx.repos.configure(repo.id, { forgeAccount: null });
    const held = forges.forgeFor(onHost(ctx.repos.get(repo.id) ?? registered), ctx.paths.fleetDir);
    expect(held.actor?.()).toBe("1");
    held.bindActor?.("1");
    forges.signIns.makeDefault("code.example.test", "2");
    await expect(held.api?.call("GET", "/repos/octo-org/app")).rejects.toThrow(/changed/);
    expect(signedAs).toEqual(["pexelo-sk", "pexelo-sk", "pexelo-sk"]);

    // An integration connection names its account: one no longer signed in is refused, never
    // answered by whichever account the chooser would fall back to.
    expect(() => forges.accountForge("code.example.test", "999")).toThrow(/no longer signed in/);
    const named = forges.accountForge("code.example.test", "2");
    expect(named.actor?.()).toBe("2");
  });

  // The git helper reads a host's routes and copies whenever they exist, so a host that is back to one
  // account (by signing out the second, or the default) must have neither left behind.
  it("removes the routes and copies the git helper reads once a host is back to one account, either way", async () => {
    const logins: Record<string, { login: string; id: number }> = {
      ghp_first_disposable_key: { login: "michal", id: 1 },
      ghp_second_disposable_key: { login: "pexelo-sk", id: 2 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who = token ? logins[token] : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
      }),
    );
    for (const leaving of ["second", "default"] as const) {
      const ctx = setup(fakeCrewmate());
      const forges = startHomeForges({
        host: {
          app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
        } as unknown as Pick<HostCapabilities, "app">,
        paths: ctx.paths,
        repos: ctx.repos,
        namingRule: () => null,
        push: () => {},
      });
      const host = "code.example.test";
      for (const [key, addAccount] of [
        ["ghp_first_disposable_key", undefined],
        ["ghp_second_disposable_key", true],
      ] as const)
        await forges.signIns.signInWithKey({
          kind: "github",
          address: host,
          key,
          ...(addAccount ? { addAccount } : {}),
        });
      const { repo } = await ctx.repos.setup({ kind: "init", name: "app" });
      ctx.repos.configure(repo.id, {
        origin: `https://${host}/octo-org/app.git`,
        forgeAccount: "2",
      });
      const files = ["routes", "copies"].map((name) => join(ctx.paths.forgesDir, host, name));
      await vi.waitFor(() => expect(files.map((file) => existsSync(file))).toEqual([true, true]));

      forges.signIns.signOut(host, leaving === "second" ? "2" : undefined);

      await vi.waitFor(() => expect(files.map((file) => existsSync(file))).toEqual([false, false]));
    }
  });
});

describe("discovery across two accounts at the home", () => {
  // INA-3: a named account's listing is read as that account or not at all, never as the default.
  it("refuses a listing for an account that signed out meanwhile instead of reading it as the default", async () => {
    const people: Record<string, { login: string; id: number }> = {
      ghp_first_disposable_key: { login: "michal", id: 1 },
      ghp_second_disposable_key: { login: "pexelo-sk", id: 2 },
    };
    const listedWith: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who = token ? people[token] : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        if (String(input).endsWith("/user"))
          return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
        listedWith.push(token ?? "");
        return Response.json([]);
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    const address = "code.example.test";
    for (const [key, addAccount] of [
      ["ghp_first_disposable_key", false],
      ["ghp_second_disposable_key", true],
    ] as const)
      await forges.signIns.signInWithKey({
        kind: "github",
        address,
        key,
        ...(addAccount ? { addAccount } : {}),
      });
    // The account list the listing starts from still holds both; the second signs out before its read.
    const real = forges.signIns.accountsOn.bind(forges.signIns);
    let first = true;
    vi.spyOn(forges.signIns, "accountsOn").mockImplementation((host) => {
      const rows = real(host);
      if (first && rows.length === 2) {
        first = false;
        forges.signIns.signOut(address, "2");
      }
      return rows;
    });
    await forges.projectsListed(address);
    expect(listedWith).toEqual(["ghp_first_disposable_key"]);
  });

  // INA-3: discovery names the account that read it, so each token request carries that account's
  // number and a person who becomes the lone sign-in meanwhile is still matched, not taken as active.
  it("asks for each named account's credential by its number", async () => {
    const people: Record<string, { login: string; id: number }> = {
      ghp_first_disposable_key: { login: "michal", id: 1 },
      ghp_second_disposable_key: { login: "pexelo-sk", id: 2 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        const who = token ? people[token] : undefined;
        if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
        if (String(input).endsWith("/user"))
          return Response.json(who, { headers: { "x-oauth-scopes": "repo" } });
        return Response.json([]);
      }),
    );
    const ctx = setup(fakeCrewmate());
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    const address = "code.example.test";
    for (const [key, addAccount] of [
      ["ghp_first_disposable_key", false],
      ["ghp_second_disposable_key", true],
    ] as const)
      await forges.signIns.signInWithKey({
        kind: "github",
        address,
        key,
        ...(addAccount ? { addAccount } : {}),
      });
    const asked: Array<string | undefined> = [];
    const real = forges.signIns.token.bind(forges.signIns);
    vi.spyOn(forges.signIns, "token").mockImplementation(async (host, account, expect) => {
      asked.push(expect);
      return real(host, account, expect);
    });
    await forges.projectsListed(address);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((expect) => expect === "1" || expect === "2")).toBe(true);
    expect(new Set(asked)).toEqual(new Set(["1", "2"]));
  });
});

describe("a lone GitHub CLI account at the home", () => {
  // INA-3: one account behaves as before; only a held write's approved person is matched by number.
  it("reads as GitHub CLI's active user for an ordinary request, and refuses a bound send a different person's credential", async () => {
    const ctx = setup(fakeCrewmate());
    mkdirSync(ctx.paths.fleetDir, { recursive: true });
    const program = join(ctx.paths.fleetDir, "gh");
    writeFileSync(
      program,
      [
        "#!/bin/sh",
        'user=active; while [ $# -gt 0 ]; do [ "$1" = --user ] && user=$2; shift; done',
        'echo "gho_$user"',
        "",
      ].join("\n"),
    );
    chmodSync(program, 0o755);
    vi.stubEnv("INFINITARY_GITHUB_CLI", program);
    // The credential GitHub CLI holds for `alice` answers as this number; the active user is alice too.
    let aliceNumber = 9;
    const sentWith: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const token = new Headers(init?.headers)
          .get("Authorization")
          ?.replace(/^(Bearer|token) /, "");
        if (String(input).endsWith("/user")) {
          if (token === "gho_active") return Response.json({ login: "alice", id: 1 });
          if (token === "gho_alice") return Response.json({ login: "alice", id: aliceNumber });
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        if (String(input).includes("/repos/")) sentWith.push(token ?? "");
        return Response.json({ default_branch: "main" });
      }),
    );
    const forges = startHomeForges({
      host: {
        app: { packaged: false, appDir: ctx.paths.fleetDir, resourcesDir: ctx.paths.fleetDir },
      } as unknown as Pick<HostCapabilities, "app">,
      paths: ctx.paths,
      repos: ctx.repos,
      namingRule: () => null,
      push: () => {},
    });
    expect(await forges.signIns.signInWithCli("github.com")).toMatchObject({ ok: true });
    const { repo } = await ctx.repos.setup({ kind: "init", name: "app" });
    ctx.repos.configure(repo.id, { origin: "https://github.com/octo-org/app.git" });
    const registered = ctx.repos.get(repo.id);
    if (!registered) throw new Error("repository missing");

    const ordinary = forges.forgeFor(registered, ctx.paths.fleetDir);
    await ordinary.api?.call("GET", "/repos/octo-org/app");
    expect(sentWith).toEqual(["gho_active"]);

    // Approved as number 1, the send needs a credential that GitHub says is number 1.
    const bound = forges.forgeFor(registered, ctx.paths.fleetDir);
    bound.bindActor?.("1");
    await expect(bound.api?.call("GET", "/repos/octo-org/app")).rejects.toThrow();
    expect(sentWith).toEqual(["gho_active"]);
    aliceNumber = 1;
    await bound.api?.call("GET", "/repos/octo-org/app");
    expect(sentWith).toEqual(["gho_active", "gho_alice"]);
    // The credential kept for the approved person never answers an ordinary read afterwards.
    await ordinary.api?.call("GET", "/repos/octo-org/app");
    expect(sentWith).toEqual(["gho_active", "gho_alice", "gho_active"]);
  });
});
