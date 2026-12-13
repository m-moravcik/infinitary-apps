import { execFile, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_NAMING } from "../../tests/helpers/namingRunbook";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { ForgeSignInStore, forgeGitHosts } from "./forge";
import { configureBundledGit, configureGitSignIn, hostEnv } from "./hostEnv";
import { appPathsFor } from "./paths";
import { resolveBundledGit } from "./workspace/bundledGit";
import { ForgeAuthRequiredError } from "./workspace/forgeAuth";
import { git as gitIn } from "./workspace/git";
import { WorkspaceService } from "./workspace/workspaceService";

/**
 * Git that never prompts, and answers GitHub only with the app's own
 * sign-in (git integration PR 1.2, `docs/forge.md`), proven with real git
 * against a local HTTPS host that asks for a sign-in the way GitHub does:
 * a 401 with a Basic challenge. The host here is 127.0.0.1 on a random
 * port, standing where github.com stands in the app.
 *
 * - The app's helper answers with `x-access-token` and the stored sign-in.
 * - A credential helper in the person's own git config (the keychain's,
 *   another program's sign-in) is never asked for that host.
 * - A host with no sign-in here gets nothing, and git fails at once rather
 *   than waiting on a prompt nobody sees.
 */

const ASKPASS = join(__dirname, "../../resources/git-askpass");

let tls: { key: string; cert: string };
let server: Server | undefined;

beforeAll(() => {
  const dir = scratchDir("infinitary-git-tls-");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  tls = {
    key: readFileSync(join(dir, "key.pem"), "utf8"),
    cert: readFileSync(join(dir, "cert.pem"), "utf8"),
  };
});

afterEach(async () => {
  configureGitSignIn(undefined);
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function challengingHost(): Promise<{ port: number; auths: string[] }> {
  const auths: string[] = [];
  server = createServer(tls, (req, res) => {
    const auth = req.headers.authorization;
    if (auth) auths.push(Buffer.from(auth.replace(/^Basic /, ""), "base64").toString("utf8"));
    // Every attempt is refused, so git stops after the answer it was given.
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
    res.end();
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", () => resolve()));
  return { port: (listening.address() as AddressInfo).port, auths };
}

function setup(signedIn: boolean, port: number) {
  const home = scratchDir("infinitary-git-home-");
  const store = new ForgeSignInStore(join(home, "forges"));
  if (signedIn) {
    store.write("127.0.0.1", { token: "gho_app_sign_in", scopes: [], login: "o", createdAt: 1 });
  }
  // The person's own git config carries a helper that would answer with
  // another sign-in: the app must never let it speak for its host.
  const globalConfig = join(home, "gitconfig");
  writeFileSync(
    globalConfig,
    '[credential]\n\thelper = "!f() { echo username=someone-else; echo password=not-the-app; }; f"\n',
  );
  configureGitSignIn({
    askpass: ASKPASS,
    signInDir: store.root,
    hosts: [`127.0.0.1:${port}`],
  });
  return { home, globalConfig };
}

function lsRemote(
  port: number,
  globalConfig: string,
  home: string,
  path = "o/r",
  cwd = home,
  extraEnv: Record<string, string> = {},
) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = execFile(
      "git",
      ["ls-remote", `https://127.0.0.1:${port}/${path}.git`],
      {
        cwd,
        env: hostEnv({
          HOME: home,
          GIT_CONFIG_GLOBAL: globalConfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_SSL_NO_VERIFY: "1",
          ...extraEnv,
        }),
        timeout: 20_000,
      },
      (error, _stdout, stderr) => {
        resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr });
      },
    );
    child.stdin?.end();
  });
}

/**
 * The same two answers from the git on the search path and, where
 * `pnpm install` vendored it (a Mac), from the app's own git, which a
 * crewmate's shell finds first (git integration phase 2).
 */
const appGit = resolveBundledGit(
  { packaged: false, appDir: join(__dirname, "../.."), resourcesDir: "" },
  {},
);
const gits = [
  { name: "the git on the search path", bundled: undefined },
  ...(appGit ? [{ name: "the app's own git", bundled: appGit }] : []),
];

/**
 * A local HTTPS git host serving alice/notes and acme/tool, each with one commit, that answers
 * only the person a token belongs to (`people`) and only for the repositories that person owns
 * (`owners` by first path segment); `writers` collects who pushed.
 */
async function servedRepos(people: Record<string, string>, owners: Record<string, string>) {
  const served = scratchDir("infinitary-git-served-");
  const identity = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: { ...process.env, ...identity }, stdio: "pipe" });
  // alice/notes belongs to alice and acme/tool to pexelo-sk; each starts with one commit.
  for (const path of ["alice/notes", "acme/tool"]) {
    const bare = join(served, `${path}.git`);
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "--quiet", "--bare", "-b", "main");
    git(bare, "config", "http.receivepack", "true");
    const seed = scratchDir("infinitary-git-seed-");
    git(seed, "init", "--quiet", "-b", "main");
    writeFileSync(join(seed, "README"), `${path}\n`);
    git(seed, "add", "README");
    git(seed, "commit", "--quiet", "-m", "first");
    git(seed, "push", "--quiet", bare, "main");
  }
  const writers: string[] = [];
  server = createServer(tls, (req, res) => {
    const auth = req.headers.authorization;
    const token = auth
      ? Buffer.from(auth.replace(/^Basic /, ""), "base64")
          .toString("utf8")
          .split(":")[1]
      : undefined;
    const who = token ? people[token] : undefined;
    const path = (req.url ?? "").split("?")[0]?.split("/").filter(Boolean) ?? [];
    if (!who) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
      res.end();
      return;
    }
    if (owners[path[0] ?? ""] !== who) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.url?.includes("git-receive-pack")) writers.push(who);
    const [urlPath, query = ""] = (req.url ?? "").split("?");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: served,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: urlPath ?? "",
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_USER: who,
        REMOTE_ADDR: "127.0.0.1",
        ...(req.headers["content-encoding"]
          ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) }
          : {}),
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on("data", (chunk: Buffer) => {
      if (sent) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const [name, ...rest] = line.split(": ");
        if (name?.toLowerCase() === "status") status = Number.parseInt(rest.join(": "), 10);
        else if (name) headers[name] = rest.join(": ");
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
      sent = true;
    });
    cgi.on("close", () => res.end());
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", () => resolve()));
  const port = (listening.address() as AddressInfo).port;

  return { port, writers };
}

describe.each(gits)("$name under the app", ({ bundled }) => {
  beforeEach(() => configureBundledGit(bundled));
  afterEach(() => configureBundledGit(undefined));

  it("answers the host with the app's own sign-in, never another helper's", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(true, host.port);
    const result = await lsRemote(host.port, globalConfig, home);
    expect(result.code).not.toBe(0);
    expect(host.auths).toContain("x-access-token:gho_app_sign_in");
    expect(host.auths.join("\n")).not.toContain("not-the-app");
  });

  it("answers a host on the person's own server signed in after the helper was named, with that host's own user name", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    // The hosts are read at each spawn: a sign-in made since counts.
    const signedIn: string[] = [];
    configureGitSignIn({ askpass: ASKPASS, signInDir: store.root, hosts: () => signedIn });
    store.write("127.0.0.1", {
      token: "glpat_server_key",
      scopes: [],
      login: "o",
      createdAt: 1,
      kind: "gitlab",
      gitUser: "oauth2",
    });
    signedIn.push(`127.0.0.1:${host.port}`);
    const result = await lsRemote(host.port, globalConfig, home);
    expect(result.code).not.toBe(0);
    expect(host.auths).toContain("oauth2:glpat_server_key");
    expect(host.auths.join("\n")).not.toContain("not-the-app");
  });

  // Several accounts on one host (infinitary-labs/infinitary-apps #585): git
  // is told to send the repository's path, and the helper answers with that
  // repository's account.
  it("answers each repository of a host with its own account's sign-in", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    const name = "127.0.0.1";
    store.write(name, { token: "gho_alice", scopes: [], login: "alice", createdAt: 1 });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "pexelo-sk", createdAt: 2 },
      "pexelo-sk",
    );
    store.setRoutes(name, new Map([["acme/tool", "pexelo-sk"]]));
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordFor = async (path: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, path);
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordFor("Pexelo-SK/site")).toContain("gho_pexelo");
    expect(await passwordFor("acme/tool")).toContain("gho_pexelo");
    expect(await passwordFor("alice/notes")).toEqual(["gho_alice"]);
    expect(await passwordFor("other/thing")).toEqual(["gho_alice"]);
  });

  it("answers a repository without a route as the account whose login is its owner, whatever its folder is named", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    const name = "127.0.0.1";
    store.write(name, {
      token: "gho_alice",
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "Pexelo-SK", userId: "200", createdAt: 2 },
      "200",
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    await lsRemote(host.port, globalConfig, home, "pexelo-sk/site");
    expect(host.auths.map((auth) => auth.split(":")[1])).toContain("gho_pexelo");
  });

  // Two projects can share one remote address and pick different accounts: git answers by the
  // working copy it runs in, and a linked worktree answers as the copy it belongs to.
  it("answers two working copies of one remote address each with its own account, and a worktree as its copy", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    const name = "127.0.0.1";
    store.write(name, {
      token: "gho_alice",
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "pexelo-sk", userId: "200", createdAt: 2 },
      "200",
    );
    const identity = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: identity, stdio: "pipe" });
    const make = (folder: string) => {
      const dir = realpathSync(scratchDir(`infinitary-git-copy-${folder}-`));
      git(dir, "init", "--quiet", "-b", "main");
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "first");
      return dir;
    };
    const byPexelo = make("pexelo");
    const byAlice = make("alice");
    const worktree = join(realpathSync(home), "linked");
    git(byPexelo, "worktree", "add", "--quiet", worktree, "-b", "linked");
    store.setCopies(
      name,
      new Map([
        [byPexelo, { account: "200", addresses: ["acme/tool"] }],
        [byAlice, { account: "100", addresses: ["acme/tool"] }],
      ]),
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordIn = async (cwd: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, "acme/tool", cwd);
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordIn(byPexelo)).toEqual(["gho_pexelo"]);
    expect(await passwordIn(byAlice)).toEqual(["gho_alice"]);
    expect(await passwordIn(worktree)).toEqual(["gho_pexelo"]);
    // An address the project does not hold is answered as for any other repository: by its owner here.
    host.auths.length = 0;
    await lsRemote(host.port, globalConfig, home, "pexelo-sk/other", byAlice);
    expect(host.auths.map((auth) => auth.split(":")[1])).toEqual(["gho_pexelo"]);
  }, 20_000);

  it("answers a task's worktree as the registered checkout it was made from, even when that checkout is another project's linked worktree, and nobody while a swap is unfinished", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    const name = "127.0.0.1";
    store.write(name, {
      token: "gho_alice",
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "pexelo-sk", userId: "200", createdAt: 2 },
      "200",
    );
    const identity = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: identity, stdio: "pipe" });
    // One repository, its main checkout registered to the default account and a linked checkout of
    // it, adopted as a second project, registered to the other account on the same remote address.
    const main = realpathSync(scratchDir("infinitary-git-main-"));
    git(main, "init", "--quiet", "-b", "main");
    git(main, "commit", "--quiet", "--allow-empty", "-m", "first");
    const adopted = join(realpathSync(home), "adopted");
    git(main, "worktree", "add", "--quiet", adopted, "-b", "adopted");
    store.setCopies(
      name,
      new Map([
        [main, { account: "100", addresses: ["acme/tool"] }],
        [adopted, { account: "200", addresses: ["acme/tool"] }],
      ]),
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordIn = async (cwd: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, "acme/tool", cwd);
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordIn(adopted)).toEqual(["gho_pexelo"]);
    expect(await passwordIn(main)).toEqual(["gho_alice"]);
    // The task's worktree is made by the app, as a start makes it: the first from this checkout.
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-git-ws-")), {
      namingRule: () => BUNDLED_NAMING,
    });
    const task = (await workspace.createTaskWorktree("task0001", adopted)).cwd;
    expect(await passwordIn(task)).toEqual(["gho_pexelo"]);
    // A swap that began and could not finish leaves the host half moved: git is answered by no one.
    writeFileSync(join(store.root, name, "swap.journal"), "{}");
    expect(await passwordIn(task)).toEqual([]);
  }, 20_000);

  it("answers as a promoted GitHub CLI account by its own login and number, whoever the CLI has active", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    // A stand-in for GitHub CLI: bob is its active user; a token answers `api user` as the person it
    // belongs to, read from GH_TOKEN as the program does on *.ghe.com.
    const program = join(home, "gh");
    writeFileSync(
      program,
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        '  "auth token") user=bob; while [ $# -gt 0 ]; do [ "$1" = --user ] && user=$2; shift; done; echo "gho_cli_$user" ;;',
        '  "api user") case "$GH_TOKEN" in gho_cli_alice) echo 100 ;; gho_cli_bob) echo 200 ;; esac ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(program, 0o755);
    const store = new ForgeSignInStore(join(home, "forges"));
    const cli = { token: "", way: "cli" as const, program, scopes: [], createdAt: 1 };
    store.write(name, { ...cli, login: "alice", userId: "100" });
    store.write(name, { ...cli, login: "bob", userId: "200" }, "200");
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    await lsRemote(host.port, globalConfig, home, "alice/notes");
    expect(host.auths.map((auth) => auth.split(":")[1])).toEqual(["gho_cli_alice"]);

    // Make Bob the default, as Settings' Make default does: the swap moves the files, and each account
    // is still asked for by its own login, so neither answers as whoever GitHub CLI has active.
    store.makeDefault(name, "200");
    host.auths.length = 0;
    await lsRemote(host.port, globalConfig, home, "carol/other");
    expect(host.auths.map((auth) => auth.split(":")[1])).toEqual(["gho_cli_bob"]);
    host.auths.length = 0;
    await lsRemote(host.port, globalConfig, home, "alice/notes");
    expect(host.auths.map((auth) => auth.split(":")[1])).toEqual(["gho_cli_alice"]);
    store.makeDefault(name, "100");

    // A credential that belongs to another person than the account's number is never handed to Git.
    store.write(name, { ...cli, login: "bob", userId: "100" });
    host.auths.length = 0;
    await lsRemote(host.port, globalConfig, home, "alice/notes");
    expect(host.auths).toEqual([]);
  });

  // Clone, fetch and push each go out as the repository's own account, against a host that serves
  // repositories to their owners only.
  it("clones, fetches and pushes each repository as its own account, and refuses the other's", async () => {
    const { port, writers } = await servedRepos(
      { gho_alice: "alice", gho_pexelo: "pexelo-sk" },
      { alice: "alice", acme: "pexelo-sk" },
    );
    const { home, globalConfig } = setup(false, port);
    const store = new ForgeSignInStore(join(home, "forges"));
    const name = "127.0.0.1";
    // alice is the default; pexelo-sk is a second account that serves acme/tool through a pick.
    store.write(name, {
      token: "gho_alice",
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "pexelo-sk", userId: "200", createdAt: 2 },
      "200",
    );
    store.setRoutes(
      name,
      new Map([
        ["acme/tool", "200"],
        ["alice/notes", "100"],
      ]),
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${port}`],
      pathHosts: [`127.0.0.1:${port}`],
    });
    const env = hostEnv({
      HOME: home,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSL_NO_VERIFY: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    });
    const run = (cwd: string, ...args: string[]) =>
      new Promise<number>((resolve) => {
        const child = execFile("git", args, { cwd, env, timeout: 30_000 }, (error) =>
          resolve(error ? ((error as { code?: number }).code ?? 1) : 0),
        );
        child.stdin?.end();
      });
    const url = (path: string) => `https://127.0.0.1:${port}/${path}.git`;
    for (const path of ["alice/notes", "acme/tool"]) {
      const dir = join(home, path.replace("/", "-"));
      expect(await run(home, "clone", "--quiet", url(path), dir), `clone ${path}`).toBe(0);
      writeFileSync(join(dir, "change"), "x\n");
      expect(await run(dir, "add", "change")).toBe(0);
      expect(await run(dir, "commit", "--quiet", "-m", "change")).toBe(0);
      expect(await run(dir, "push", "--quiet", "origin", "main"), `push ${path}`).toBe(0);
      expect(await run(dir, "fetch", "--quiet", "origin"), `fetch ${path}`).toBe(0);
    }
    expect([...new Set(writers)]).toEqual(["alice", "pexelo-sk"]);
    expect(existsSync(join(home, "acme-tool", "change"))).toBe(true);
    // A clone made for the account that found the repository carries it in its own environment, with
    // no route naming the address, and never as the default; a number nobody holds is refused.
    store.setRoutes(name, new Map());
    const cloneAs = (account: string, path: string, into: string) =>
      new Promise<number>((resolve) => {
        const child = execFile(
          "git",
          ["clone", "--quiet", url(path), join(home, into)],
          { cwd: home, env: { ...env, INFINITARY_GIT_ACCOUNT: account }, timeout: 30_000 },
          (error) => resolve(error ? ((error as { code?: number }).code ?? 1) : 0),
        );
        child.stdin?.end();
      });
    expect(await run(home, "clone", "--quiet", url("acme/tool"), join(home, "unrouted"))).not.toBe(
      0,
    );
    expect(await cloneAs("200", "acme/tool", "found-by-pexelo")).toBe(0);
    expect(await cloneAs("100", "alice/notes", "found-by-alice")).toBe(0);
    expect(await cloneAs("300", "acme/tool", "found-by-nobody")).not.toBe(0);
    // `.` is the default chosen on purpose, for a default with no verified number.
    expect(await cloneAs(".", "alice/notes", "default-on-purpose")).toBe(0);
    // Another repository the pexelo-sk account does not own is refused, not retried as the default.
    expect(
      await run(home, "clone", "--quiet", url("other/thing"), join(home, "other-thing")),
    ).not.toBe(0);
  }, 10_000);

  // The promoted account is a GitHub CLI one: after Make default, clone, fetch and push still go out
  // as each repository's own person, never as the user GitHub CLI has active.
  it("clones, fetches and pushes as each repository's own GitHub CLI account after one is made the default", async () => {
    const { port, writers } = await servedRepos(
      { gho_cli_alice: "alice", "gho_cli_pexelo-sk": "pexelo-sk" },
      { alice: "alice", acme: "pexelo-sk" },
    );
    const { home, globalConfig } = setup(false, port);
    const name = "127.0.0.1";
    // A stand-in for GitHub CLI whose active user is nobody the host knows: only a named user answers.
    const program = join(home, "gh");
    writeFileSync(
      program,
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        '  "auth token") user=nobody; while [ $# -gt 0 ]; do [ "$1" = --user ] && user=$2; shift; done; echo "gho_cli_$user" ;;',
        '  "api user") case "$GH_TOKEN$GH_ENTERPRISE_TOKEN" in gho_cli_alice*) echo 100 ;; gho_cli_pexelo-sk*) echo 200 ;; esac ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(program, 0o755);
    const store = new ForgeSignInStore(join(home, "forges"));
    const cli = { token: "", way: "cli" as const, program, scopes: [], createdAt: 1 };
    store.write(name, { ...cli, login: "alice", userId: "100" });
    store.write(name, { ...cli, login: "pexelo-sk", userId: "200" }, "200");
    // Make default moves pexelo-sk to the default file and alice to her own number; the routes follow.
    store.makeDefault(name, "200");
    store.setRoutes(
      name,
      new Map([
        ["acme/tool", "200"],
        ["alice/notes", "100"],
      ]),
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${port}`],
      pathHosts: [`127.0.0.1:${port}`],
    });
    const env = hostEnv({
      HOME: home,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSL_NO_VERIFY: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    });
    const run = (cwd: string, ...args: string[]) =>
      new Promise<number>((resolve) => {
        const child = execFile("git", args, { cwd, env, timeout: 30_000 }, (error) =>
          resolve(error ? ((error as { code?: number }).code ?? 1) : 0),
        );
        child.stdin?.end();
      });
    for (const path of ["alice/notes", "acme/tool"]) {
      const dir = join(home, path.replace("/", "-"));
      expect(
        await run(home, "clone", "--quiet", `https://127.0.0.1:${port}/${path}.git`, dir),
        `clone ${path}`,
      ).toBe(0);
      writeFileSync(join(dir, "change"), "x\n");
      expect(await run(dir, "add", "change")).toBe(0);
      expect(await run(dir, "commit", "--quiet", "-m", "change")).toBe(0);
      expect(await run(dir, "push", "--quiet", "origin", "main"), `push ${path}`).toBe(0);
      expect(await run(dir, "fetch", "--quiet", "origin"), `fetch ${path}`).toBe(0);
    }
    expect([...new Set(writers)]).toEqual(["alice", "pexelo-sk"]);
  }, 20_000);

  // INA-3: the person's number an operation names is checked against the record the credential is
  // read from, so a default that is not that person never answers for them.
  it("answers an operation that names a person only from the record that holds that person", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    const store = new ForgeSignInStore(join(home, "forges"));
    const record = (token: string, login: string, userId: string) => ({
      token,
      scopes: [],
      login,
      userId,
      createdAt: 1,
    });
    store.write(name, record("gho_alice", "alice", "100"));
    store.write(name, record("gho_pexelo", "pexelo-sk", "200"), "200");
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordsAs = async (account: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, "acme/tool", home, {
        INFINITARY_GIT_ACCOUNT: account,
      });
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordsAs("100")).toEqual(["gho_alice"]);
    expect(await passwordsAs("200")).toEqual(["gho_pexelo"]);
    expect(await passwordsAs(".")).toEqual(["gho_alice"]);
    // A person no record here holds is answered by no one, never by the default.
    expect(await passwordsAs("300")).toEqual([]);
    // Nor is the default's record taken for a person whose number it does not carry.
    writeFileSync(
      join(store.root, name, "sign-in.json"),
      `${JSON.stringify(record("gho_other", "alice", "999"))}\n`,
    );
    expect(await passwordsAs("100")).toEqual([]);
  }, 20_000);

  // INA-3: Git follows the repository's account through default switching; one account stays as it was.
  it("keeps a working copy's account across the default moving, and refuses once its person left", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    const store = new ForgeSignInStore(join(home, "forges"));
    const record = (token: string, login: string, userId: string) => ({
      token,
      scopes: [],
      login,
      userId,
      createdAt: 1,
    });
    store.write(name, record("gho_alice", "alice", "100"));
    store.write(name, record("gho_pexelo", "pexelo-sk", "200"), "200");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.test",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.test",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: "pipe",
      });
    const copy = realpathSync(scratchDir("infinitary-git-copy-default-"));
    git(copy, "init", "--quiet", "-b", "main");
    git(copy, "commit", "--quiet", "--allow-empty", "-m", "first");
    const worktree = join(realpathSync(home), "task");
    git(copy, "worktree", "add", "--quiet", worktree, "-b", "task");
    // The copy and the address are written for the default as Alice's number, as the app publishes them.
    store.setCopies(name, new Map([[copy, { account: "100", addresses: ["acme/tool"] }]]));
    store.setRoutes(name, new Map([["pexelo-sk/other", "100"]]));
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordIn = async (path: string, cwd: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, path, cwd);
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordIn("acme/tool", copy)).toEqual(["gho_alice"]);
    expect(await passwordIn("acme/tool", worktree)).toEqual(["gho_alice"]);
    expect(await passwordIn("pexelo-sk/other", home)).toEqual(["gho_alice"]);

    // Bob becomes the default before the routes are written again: Alice is still who answers.
    store.makeDefault(name, "200");
    expect(await passwordIn("acme/tool", copy)).toEqual(["gho_alice"]);
    expect(await passwordIn("acme/tool", worktree)).toEqual(["gho_alice"]);
    expect(await passwordIn("pexelo-sk/other", home)).toEqual(["gho_alice"]);

    // Alice leaves while the default is Bob: the stale routes are refused, never answered as Bob.
    store.remove(name, "100");
    expect(await passwordIn("acme/tool", copy)).toEqual([]);
    expect(await passwordIn("acme/tool", worktree)).toEqual([]);
    expect(await passwordIn("pexelo-sk/other", home)).toEqual([]);
  }, 30_000);

  // INA-3: a route is followed only as the person it names, so none can be taken for another.
  it("refuses a route it cannot tie to the person who answers, and one whose record is another's", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    const store = new ForgeSignInStore(join(home, "forges"));
    const record = (token: string, login: string, userId: string) => ({
      token,
      scopes: [],
      login,
      userId,
      createdAt: 1,
    });
    store.write(name, record("gho_alice", "alice", "100"));
    store.write(name, record("gho_pexelo", "pexelo-sk", "200"), "200");
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const passwordFor = async (account: string) => {
      store.setRoutes(name, new Map([["acme/tool", account]]));
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, "acme/tool");
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordFor("200")).toEqual(["gho_pexelo"]);
    // A default the app could not yet tie to a person is nobody's route to follow.
    expect(await passwordFor(".")).toEqual([]);
    // A numbered folder whose record carries another number answers nobody.
    writeFileSync(
      join(store.root, name, "accounts", "200", "sign-in.json"),
      `${JSON.stringify(record("gho_other", "pexelo-sk", "999"))}\n`,
    );
    expect(await passwordFor("200")).toEqual([]);
  }, 20_000);

  // INA-3: a clone pinned to a verified person does not wait on another project's unverified route.
  it("answers a pinned person before any route, and refuses a pinned number its folder's record lacks", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    const store = new ForgeSignInStore(join(home, "forges"));
    store.write(name, { token: "gho_alice", scopes: [], login: "alice", createdAt: 1 });
    store.write(
      name,
      { token: "gho_pexelo", scopes: [], login: "pexelo-sk", userId: "200", createdAt: 1 },
      "200",
    );
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    // The default holds no number, so the app can only name it `.`, and that route refuses.
    store.setRoutes(name, new Map([["acme/tool", "."]]));
    const passwordsAs = async (account: string) => {
      host.auths.length = 0;
      await lsRemote(host.port, globalConfig, home, "acme/tool", home, {
        INFINITARY_GIT_ACCOUNT: account,
      });
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordsAs("200")).toEqual(["gho_pexelo"]);
    writeFileSync(
      join(store.root, name, "accounts", "200", "sign-in.json"),
      `${JSON.stringify({ token: "gho_pexelo", scopes: [], login: "pexelo-sk", createdAt: 1 })}\n`,
    );
    expect(await passwordsAs("200")).toEqual([]);
  }, 20_000);

  it("answers a host with one GitHub CLI account as GitHub CLI's own token, whatever its record now knows", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const name = "127.0.0.1";
    // `api user` answers another number than the record's, which only a verified account would check.
    const program = join(home, "gh");
    writeFileSync(
      program,
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        '  "auth token") user=active; while [ $# -gt 0 ]; do [ "$1" = --user ] && user=$2; shift; done; echo "gho_cli_$user" ;;',
        '  "api user") echo 999 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(program, 0o755);
    const store = new ForgeSignInStore(join(home, "forges"));
    store.write(name, {
      token: "",
      way: "cli",
      program,
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    await lsRemote(host.port, globalConfig, home, "alice/notes");
    expect(host.auths.map((auth) => auth.split(":")[1])).toEqual(["gho_cli_active"]);
  });

  // INA-3: a start that fetches an approved version is refused as the account its fetch ran as.
  it("refuses an approved-version fetch as the account it ran as, naming that account", async () => {
    const host = await challengingHost();
    const { home } = setup(false, host.port);
    const name = "127.0.0.1";
    const store = new ForgeSignInStore(join(home, "forges"));
    const record = (token: string, login: string, userId: string) => ({
      token,
      scopes: [],
      login,
      userId,
      createdAt: 1,
    });
    store.write(name, record("gho_alice", "alice", "100"));
    store.write(name, record("gho_pexelo", "pexelo-sk", "200"), "200");
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: [`127.0.0.1:${host.port}`],
      pathHosts: [`127.0.0.1:${host.port}`],
    });
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-git-ws-")), {
      namingRule: () => BUNDLED_NAMING,
      knownHosts: () => [{ host: name, kind: "github" }],
      gitAccountOf: () => ({ id: "200", login: "pexelo-sk" }),
    });
    const repo = await workspace.ensureDefaultRepo();
    await gitIn(repo, ["remote", "add", "origin", `https://127.0.0.1:${host.port}/acme/tool.git`]);
    await gitIn(repo, ["config", "http.sslVerify", "false"]);
    const refused = await workspace
      .approvedBaseAt(repo, "0".repeat(40), "feature", "origin")
      .catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(ForgeAuthRequiredError);
    expect((refused as ForgeAuthRequiredError).account).toEqual({ id: "200", login: "pexelo-sk" });
    // The credential Git was given is that account's own, not the default's.
    expect(host.auths.map((auth) => auth.split(":")[1])).toContain("gho_pexelo");
    expect(host.auths.map((auth) => auth.split(":")[1])).not.toContain("gho_alice");
  }, 20_000);

  it("keeps another helper from answering a configured server whose swap is unfinished, while a second server still authenticates", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const store = new ForgeSignInStore(join(home, "forges"));
    store.write("127.0.0.1", {
      token: "gho_alice",
      scopes: [],
      login: "alice",
      userId: "100",
      createdAt: 1,
    });
    store.write(
      "127.0.0.1",
      { token: "gho_bob", scopes: [], login: "bob", userId: "200", createdAt: 2 },
      "200",
    );
    store.write("localhost", { token: "gho_local", scopes: [], login: "dev", createdAt: 3 });
    // A computer that runs work: git answers only hosts with a sign-in on file, not every offered server.
    configureGitSignIn({
      askpass: ASKPASS,
      signInDir: store.root,
      hosts: () =>
        forgeGitHosts(
          {
            store,
            providers: [],
            servers: [{ kind: "github", hosts: ["127.0.0.1", "localhost"] }],
          },
          { servers: false },
        ).flatMap((name) => [name, `${name}:${host.port}`]),
    });
    const passwordsFor = async (name: string) => {
      host.auths.length = 0;
      const url = `https://${name}:${host.port}/o/r.git`;
      await new Promise<void>((resolve) => {
        const child = execFile(
          "git",
          ["ls-remote", url],
          {
            cwd: home,
            env: hostEnv({
              HOME: home,
              GIT_CONFIG_GLOBAL: globalConfig,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_SSL_NO_VERIFY: "1",
            }),
            timeout: 20_000,
          },
          () => resolve(),
        );
        child.stdin?.end();
      });
      return host.auths.map((auth) => auth.split(":")[1]);
    };
    expect(await passwordsFor("localhost")).toEqual(["gho_local"]);
    // A swap that began and could not finish: the outside helper must not answer in its place.
    writeFileSync(join(store.root, "127.0.0.1", "swap.journal"), "{}");
    const refused = await passwordsFor("127.0.0.1");
    expect(refused).toEqual([]);
    expect(host.auths.join("\n")).not.toContain("not-the-app");
    expect(await passwordsFor("localhost")).toEqual(["gho_local"]);
  }, 30_000);

  it("gives a host with no sign-in here nothing, and fails without waiting on a prompt", async () => {
    const host = await challengingHost();
    const { home, globalConfig } = setup(false, host.port);
    const result = await lsRemote(host.port, globalConfig, home);
    expect(result.code).not.toBe(0);
    expect(host.auths.join("\n")).not.toContain("not-the-app");
    expect(host.auths.join("\n")).not.toContain("gho_");
  });
});
