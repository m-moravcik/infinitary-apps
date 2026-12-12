import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import type { ForgeKind } from "@shared/forge";
import { type CommitIdentity, commitIdentitySchema, isForgeHostName } from "@shared/forges";
import { isGitHubCliPath } from "./githubCli";

/**
 * The sign-in files of `userData/forges/<host>/` and the one writer of them
 * (`ForgeSignInStore`); `signIns.ts` has the layout and who reads it.
 */

export type ForgeSignInRecord = {
  generation?: string;
  attributionGeneration?: string;
  token: string;
  scopes: string[];
  login: string | null;
  createdAt: number;
  /** A short-lived sign-in's renewal: the refresh token, and when each runs out. */
  refreshToken?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  /** A host on the person's own server: the kind of host it is ("github"). */
  kind?: ForgeKind;
  /** The user name git gives the host; the git helper says `x-access-token` without one. */
  gitUser?: string;
  /** Public application identifier for renewing a browser sign-in on this host. */
  applicationId?: string;
  /** The sign-in is GitHub CLI's: `token` is empty and never on disk, `program` is asked for it. */
  way?: "cli";
  /** GitHub CLI's path on this computer, which the git helper runs too. */
  program?: string;
  /** The host's own number for the person who signed in: an account's id, which a renamed login keeps. */
  userId?: string;
  /**
   * Which integration connection this sign-in is (docs/forge.md, "Several accounts on one
   * host"): `.` is the host's original connection id, which stays with the person it was first
   * made for through every change of default; `account` is one made from the host's number.
   * Absent reads as `.` for the default and `account` for any other.
   */
  connection?: "." | "account";
  /** GitHub CLI's account for this sign-in, by login, when it was named or added; absent asks GitHub CLI's active one. */
  cliUser?: string;
};

export const SIGN_IN_FILE = "sign-in.json";
export const HEALTH_LOG = "health.log";
export const HEALTH_LOG_MAX_BYTES = 64 * 1024;
/** A short-lived sign-in renews this long before it runs out: ten of the tick's minutes. */
export const RENEW_LEAD_MS = 10 * 60_000;

function attributionGeneration(record: ForgeSignInRecord): string {
  return record.attributionGeneration ?? generation(record);
}

export function generation(record: ForgeSignInRecord): string {
  return record.generation ?? `legacy:${record.createdAt}`;
}

export function commitIdentityRevision(record: ForgeSignInRecord): string {
  return createHash("sha256")
    .update(JSON.stringify([generation(record), record.login]))
    .digest("hex");
}

/**
 * An account's id on a host: the host's own number for the person, else the
 * lower-case login where a host gives none. It is what a repository's pick
 * names, and it names the account's folder, never a path.
 */
export function accountIdOf(
  record: Pick<ForgeSignInRecord, "userId" | "login">,
): string | undefined {
  return record.userId ?? record.login?.toLowerCase();
}

/** Whether two sign-ins are one person: by the host's number where both have it, else by login. */
export function sameAccount(
  a: Pick<ForgeSignInRecord, "userId" | "login">,
  b: Pick<ForgeSignInRecord, "userId" | "login">,
): boolean {
  if (a.userId && b.userId) return a.userId === b.userId;
  return !!a.login && a.login.toLowerCase() === b.login?.toLowerCase();
}

const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export function isAccountId(account: string): boolean {
  return ACCOUNT_ID.test(account) && !account.includes("..");
}

/** The folder under a host's, where every account beyond the default is kept. */
export const ACCOUNTS_DIR = "accounts";
/** One `owner/name<TAB>account` line per repository on a host that uses an account other than the default; `.` is the default. */
export const ROUTES_FILE = "routes";
/** One `account<TAB>working copy path` line per registered repository on a host with several accounts; `.` is the default. */
export const COPIES_FILE = "copies";

/** One registered working copy's answer: its account (`.` the default) and the addresses (`owner/name`, lower case) it may answer for. */
export type CopyRoute = { account: string; addresses: readonly string[] };
const COMMIT_IDENTITY_FILE = "commit-identity.json";
/** Written once a swap's copies are all staged, and removed after its last step. */
const SWAP_JOURNAL = "swap.journal";
/** Where a swap stages the copies it will put in place. */
const SWAP_STAGING = "accounts.swap";
const SWAP_FILES = [SIGN_IN_FILE, COMMIT_IDENTITY_FILE];

function writeJournal(file: string, plan: object): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(plan), { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * A host’s private directory owns both its sign-in and optional attribution.
 * The default account lives in the host's directory itself, as it always
 * has, so an older build reads it untouched; every other account lives in
 * `accounts/<login>/` beneath it with the same two files, which an older
 * build never reads. This class is the one writer of all of it.
 */
export class ForgeSignInStore {
  constructor(readonly root: string) {}

  dirFor(host: string, account?: string): string {
    if (!isForgeHostName(host)) throw new Error(`not a host name: ${host}`);
    if (account === undefined) return join(this.root, host);
    if (!isAccountId(account)) throw new Error(`not an account: ${account}`);
    return join(this.root, host, ACCOUNTS_DIR, account);
  }

  /** The accounts beyond a host's default that have a sign-in file, oldest first. */
  accounts(host: string): string[] {
    if (this.unfinished(host)) return [];
    const dir = join(this.dirFor(host), ACCOUNTS_DIR);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isAccountId(entry.name))
      .map((entry) => entry.name)
      .filter((account) => this.present(host, account))
      .map((account) => {
        const record = this.read(host, account);
        // An unreadable record ranks last, so it is never the one a promotion picks.
        return { account, at: record && record !== "unreadable" ? record.createdAt : Infinity };
      })
      .sort((a, b) => (a.at === b.at ? a.account.localeCompare(b.account) : a.at < b.at ? -1 : 1))
      .map((entry) => entry.account);
  }

  /**
   * Make an account the host's default: its files and the default's swap
   * places, the old default keeping its own folder under its id. Throws
   * where either cannot be told apart.
   */
  makeDefault(host: string, account: string): void {
    this.recover(host);
    this.requireSettled(host);
    const incoming = this.read(host, account);
    const outgoing = this.read(host);
    if (!incoming || incoming === "unreadable")
      throw new Error(`No account ${account} on ${host}.`);
    let keepAs: string | undefined;
    if (outgoing && outgoing !== "unreadable") {
      keepAs = accountIdOf(outgoing);
      if (!keepAs || !isAccountId(keepAs))
        throw new Error(`The default account on ${host} has no id to keep it under.`);
    }
    // An unreadable default has no id to keep it under: the swap drops it.
    this.stamp(host, outgoing, undefined, ".");
    this.stamp(host, incoming, account, "account");
    this.swap(host, account, keepAs);
  }

  /**
   * Replace the default with another account, whose files take its place;
   * the old default's files are dropped (a sign-out of the default). The
   * sign-in and its commit identity move together, so a stop partway never
   * leaves one without the other.
   */
  promote(host: string, account: string): void {
    this.recover(host);
    this.requireSettled(host);
    const incoming = this.read(host, account);
    if (!incoming || incoming === "unreadable")
      throw new Error(`No readable account ${account} on ${host}.`);
    this.stamp(host, incoming, account, "account");
    this.swap(host, account, undefined);
  }

  /** Fixes which connection a sign-in is before a swap changes its place, so its grants never follow the place. */
  private stamp(
    host: string,
    record: ForgeSignInRecord | "unreadable" | undefined,
    account: string | undefined,
    connection: "." | "account",
  ): void {
    if (!record || record === "unreadable" || record.connection) return;
    this.write(host, { ...record, connection }, account);
  }

  /**
   * Puts `account`'s files where the default's are, and the default's where
   * `keepAs` is (nowhere when it is dropped). Copies are staged first and the
   * journal is written once they are all in: before it, a stop leaves both
   * sign-ins as they were and `recover` clears the staging; from it on, a stop
   * is finished forward, each step a rename of a staged file that is only made
   * while that file is still staged, so no step is ever made twice.
   */
  private swap(host: string, account: string, keepAs: string | undefined): void {
    const hostDir = this.dirFor(host);
    const staging = join(hostDir, SWAP_STAGING);
    const place: [string, string][] = [];
    const remove: string[] = [];
    const stage = (fromDir: string, role: string, toDir: string) => {
      for (const name of SWAP_FILES) {
        const source = join(fromDir, name);
        if (existsSync(source)) {
          const staged = join(staging, role, name);
          mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
          copyFileSync(source, staged);
          chmodSync(staged, 0o600);
          place.push([staged, join(toDir, name)]);
        } else remove.push(join(toDir, name));
      }
    };
    try {
      rmSync(staging, { recursive: true, force: true });
      if (keepAs !== undefined) stage(hostDir, "outgoing", this.dirFor(host, keepAs));
      stage(this.dirFor(host, account), "default", hostDir);
      // Every path the journal will touch is checked before it exists, so recovery never meets
      // a target it cannot place or remove after it has already moved another file.
      for (const target of [...place.map(([, to]) => to), ...remove])
        if (!this.reachable(hostDir, target)) throw new Error(`${target} cannot be replaced.`);
      const drop = [this.dirFor(host, account), staging];
      for (const dir of drop)
        if (!this.droppable(dir)) throw new Error(`${dir} cannot be removed.`);
      writeJournal(join(hostDir, SWAP_JOURNAL), { place, remove, drop });
    } catch (caught) {
      rmSync(staging, { recursive: true, force: true });
      throw caught;
    }
    this.recover(host);
  }

  /**
   * A swap whose journal is still on disk is not finished: the host serves no sign-in (here, and
   * to git, whose helper refuses while the journal stands) until `recover` completes it, so no
   * half-moved pair is ever read.
   */
  private unfinished(host: string): boolean {
    return existsSync(join(this.dirFor(host), SWAP_JOURNAL));
  }

  /**
   * Whether the host holds no unfinished swap, after one more try at finishing it. A host that does
   * serves no one, and nothing may be signed in, out or edited on it: its journal and staged copies
   * are all that recovers the two accounts a swap was moving.
   */
  settled(host: string): boolean {
    if (!this.unfinished(host)) return true;
    try {
      this.recover(host);
    } catch {
      // Still blocked: the host stays withheld.
    }
    return !this.unfinished(host);
  }

  /**
   * Refuses while a swap stands, even when this very call finishes it: an order made against the
   * withheld host (which showed no accounts) must not run against the recovered one, so the person
   * sees the recovered accounts and orders again.
   */
  requireSettled(host: string): void {
    if (!this.unfinished(host)) return;
    const finished = this.settled(host);
    throw new Error(
      finished
        ? `The switch of ${host}'s default account has now finished. Review its accounts and try again.`
        : `The switch of ${host}'s default account is unfinished.`,
    );
  }

  /** A file or nothing at `target`, under folders (or nothing) all the way up to the host's own. */
  private reachable(hostDir: string, target: string): boolean {
    if (existsSync(target) && !statSync(target).isFile()) return false;
    let nearest: string | undefined;
    for (let up = dirname(target); up.startsWith(`${hostDir}${sep}`); up = dirname(up)) {
      if (existsSync(up)) {
        if (!statSync(up).isDirectory()) return false;
        nearest ??= up;
      }
    }
    // Placing or removing a file changes the nearest folder that exists.
    return nearest === undefined || writable(nearest);
  }

  /** A folder the journal drops can be removed: it and the folder holding it take changes. */
  private droppable(dir: string): boolean {
    return !existsSync(dir) || (writable(dir) && writable(dirname(dir)));
  }

  /** Finishes a swap a stop interrupted: forward when its journal is written, else the staging is cleared. */
  recover(host: string): void {
    const hostDir = this.dirFor(host);
    const journal = join(hostDir, SWAP_JOURNAL);
    if (!existsSync(journal)) {
      rmSync(join(hostDir, SWAP_STAGING), { recursive: true, force: true });
      return;
    }
    let plan: { place?: unknown; remove?: unknown; drop?: unknown };
    try {
      plan = JSON.parse(readFileSync(journal, "utf8"));
    } catch {
      return;
    }
    const inside = (path: unknown): path is string =>
      typeof path === "string" && path.startsWith(`${hostDir}${sep}`);
    const strings = (list: unknown) => (Array.isArray(list) ? list : []).filter(inside);
    const pairs = (Array.isArray(plan.place) ? plan.place : []).filter(
      (pair): pair is [string, string] =>
        Array.isArray(pair) && pair.length === 2 && pair.every(inside),
    );
    // A journal naming a path outside the host's folder is not ours: it is left alone.
    if (
      pairs.length !== (Array.isArray(plan.place) ? plan.place.length : 0) ||
      strings(plan.remove).length !== (Array.isArray(plan.remove) ? plan.remove.length : 0)
    )
      return;
    for (const [staged, target] of pairs) {
      if (!existsSync(staged)) continue;
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(staged, target);
    }
    for (const target of strings(plan.remove)) rmSync(target, { force: true });
    for (const dir of strings(plan.drop)) rmSync(dir, { recursive: true, force: true });
    rmSync(journal, { force: true });
  }

  /**
   * Finishes every interrupted swap on every host; called when the sign-ins open. A host whose
   * swap cannot finish is left as it is and never stops the others from opening.
   */
  recoverAll(): void {
    for (const host of this.hosts()) {
      try {
        this.recover(host);
      } catch (caught) {
        console.warn(`[forge] a swap on ${host} could not be finished:`, caught);
      }
    }
  }

  /** The repositories a host's non-default accounts serve, `owner/name` in lower case to the account (`.` the default). */
  routes(host: string): Map<string, string> {
    const routes = new Map<string, string>();
    try {
      for (const line of readFileSync(join(this.dirFor(host), ROUTES_FILE), "utf8").split("\n")) {
        const [path, account] = line.split("\t");
        if (path && account) routes.set(path, account);
      }
    } catch {
      // No routes file: every repository answers by its owner, else the default.
    }
    return routes;
  }

  /** Replace a host's routes whole; none removes the file. */
  setRoutes(host: string, routes: ReadonlyMap<string, string>): void {
    const dir = this.dirFor(host);
    const file = join(dir, ROUTES_FILE);
    if (routes.size === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lines = [...routes]
      .filter(
        ([path, account]) => /^[^\s\t]+$/.test(path) && (account === "." || isAccountId(account)),
      )
      .map(([path, account]) => `${path}\t${account}\n`)
      .join("");
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, lines, { mode: 0o600 });
    renameSync(temp, file);
  }

  /**
   * Replace a host's working copies whole, `path` to the account serving that repository
   * (`.` the default): git answers a repository's own account by where it runs, so two
   * repositories sharing a remote address each keep their own pick. None removes the file.
   */
  setCopies(host: string, copies: ReadonlyMap<string, CopyRoute>): void {
    const dir = this.dirFor(host);
    const file = join(dir, COPIES_FILE);
    if (copies.size === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lines = [...copies]
      .filter(
        ([path, { account }]) =>
          !/[\t\n\r]/.test(path) && (account === "." || isAccountId(account)),
      )
      .map(
        ([path, { account, addresses }]) =>
          `${account}\t${path}\t${addresses.filter((at) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(at)).join(" ")}\n`,
      )
      .join("");
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, lines, { mode: 0o600 });
    renameSync(temp, file);
  }

  /** The hosts with a directory, whatever state their file is in. */
  hosts(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isForgeHostName(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  /** The sign-in, nothing when there is none, `unreadable` when the file is there but broken. */
  read(host: string, account?: string): ForgeSignInRecord | "unreadable" | undefined {
    if (this.unfinished(host)) return undefined;
    const file = join(this.dirFor(host, account), SIGN_IN_FILE);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ForgeSignInRecord>;
      const cli =
        parsed.way === "cli" &&
        typeof parsed.program === "string" &&
        isGitHubCliPath(parsed.program);
      if (cli) {
        if (parsed.token !== undefined) return "unreadable";
      } else if (typeof parsed.token !== "string" || !parsed.token) return "unreadable";
      return {
        ...(typeof parsed.generation === "string" ? { generation: parsed.generation } : {}),
        ...(typeof parsed.attributionGeneration === "string"
          ? { attributionGeneration: parsed.attributionGeneration }
          : {}),
        token: cli ? "" : (parsed.token as string),
        scopes: Array.isArray(parsed.scopes)
          ? parsed.scopes.filter((s) => typeof s === "string")
          : [],
        login: typeof parsed.login === "string" ? parsed.login : null,
        ...(typeof parsed.userId === "string" && parsed.userId ? { userId: parsed.userId } : {}),
        ...(parsed.connection === "." || parsed.connection === "account"
          ? { connection: parsed.connection }
          : {}),
        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
        ...(typeof parsed.refreshToken === "string" && parsed.refreshToken
          ? { refreshToken: parsed.refreshToken }
          : {}),
        ...(typeof parsed.expiresAt === "number" ? { expiresAt: parsed.expiresAt } : {}),
        ...(typeof parsed.refreshExpiresAt === "number"
          ? { refreshExpiresAt: parsed.refreshExpiresAt }
          : {}),
        ...(typeof parsed.kind === "string" && parsed.kind ? { kind: parsed.kind } : {}),
        ...(typeof parsed.applicationId === "string" && parsed.applicationId
          ? { applicationId: parsed.applicationId }
          : {}),
        ...(typeof parsed.gitUser === "string" && parsed.gitUser
          ? { gitUser: parsed.gitUser }
          : {}),
        ...(cli ? { way: "cli" as const, program: parsed.program } : {}),
        ...(cli && typeof parsed.cliUser === "string" && isAccountId(parsed.cliUser.toLowerCase())
          ? { cliUser: parsed.cliUser }
          : {}),
      };
    } catch {
      return "unreadable";
    }
  }

  commitIdentity(
    host: string,
    current?: ForgeSignInRecord,
    account?: string,
  ): CommitIdentity | null {
    try {
      const saved = JSON.parse(
        readFileSync(join(this.dirFor(host, account), COMMIT_IDENTITY_FILE), "utf8"),
      );
      const record = current ?? this.read(host, account);
      if (!record || record === "unreadable" || typeof saved.generation !== "string")
        throw new Error();
      if (attributionGeneration(record) !== saved.generation) return null;
      return commitIdentitySchema.parse(saved.identity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`Cannot read the commit identity for ${host}.`);
    }
  }

  setCommitIdentity(
    host: string,
    identity: CommitIdentity | null,
    expected: string,
    account?: string,
  ): void {
    this.requireSettled(host);
    const record = this.read(host, account);
    if (!record || record === "unreadable" || commitIdentityRevision(record) !== expected)
      throw new Error(
        `The connection to ${host} changed. Open its current settings before saving.`,
      );
    const file = join(this.dirFor(host, account), COMMIT_IDENTITY_FILE);
    if (identity === null) rmSync(file, { force: true });
    else {
      const value = {
        generation: attributionGeneration(record),
        identity: commitIdentitySchema.parse(identity),
      };
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
      renameSync(temp, file);
    }
  }

  replace(host: string, record: ForgeSignInRecord, account?: string): void {
    this.requireSettled(host);
    const previous = this.read(host, account);
    const sameOwner = previous && previous !== "unreadable" && sameAccount(previous, record);
    // A new sign-in invalidates outstanding editor and health reads, even when
    // its verified account still owns the identity. Both changes publish atomically.
    const { attributionGeneration: _oldOwner, ...fresh } = record;
    this.write(
      host,
      {
        ...fresh,
        generation: randomUUID(),
        ...(sameOwner ? { attributionGeneration: attributionGeneration(previous) } : {}),
        // The same person's renewal stays the connection it was, so its grants do not move.
        ...(sameOwner && previous.connection ? { connection: previous.connection } : {}),
      },
      account,
    );
  }

  /** Whether a sign-in file is here for a host, readable or not, without reading what it holds. */
  present(host: string, account?: string): boolean {
    return filePresent(join(this.dirFor(host, account), SIGN_IN_FILE));
  }

  /**
   * The hosts with a sign-in file here, readable or not, without reading any
   * file: null where the folder cannot be listed, so an unreadable store is
   * never read as none.
   */
  presentHosts(): string[] | null {
    try {
      if (statSync(this.root, { throwIfNoEntry: false }) === undefined) return [];
      return readdirSync(this.root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && isForgeHostName(entry.name))
        .map((entry) => entry.name)
        .filter((host) => this.present(host));
    } catch {
      return null;
    }
  }

  /** Write the one file, whole, never readable by anyone else even mid-write. */
  write(host: string, record: ForgeSignInRecord, account?: string): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const dir = this.dirFor(host, account);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, SIGN_IN_FILE);
    const temp = `${file}.${process.pid}.tmp`;
    // GitHub CLI's sign-in is asked for each time: its token is never written.
    const { token, ...rest } = record;
    const kept = record.way === "cli" ? rest : record;
    // One line: the git helper reads the token field with a line tool.
    writeFileSync(temp, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }

  /** Delete the default account's own files, keeping the host's accounts and routes. */
  removeDefaultFiles(host: string): void {
    this.requireSettled(host);
    const dir = this.dirFor(host);
    rmSync(join(dir, SIGN_IN_FILE), { force: true });
    rmSync(join(dir, COMMIT_IDENTITY_FILE), { force: true });
  }

  /**
   * Forget an account: its files go. A host's default takes the whole host
   * directory with it, accounts and routes included, so the ForgeSignIns
   * that signs a default out first promotes the next account (`signOut`).
   */
  remove(host: string, account?: string): void {
    this.requireSettled(host);
    rmSync(this.dirFor(host, account), { recursive: true, force: true });
  }

  /**
   * One line of the health log, at the store's root beside every host's
   * directory - never inside one, so signing out keeps the history. Past
   * its size the log keeps its newest half, whole lines only.
   */
  appendHealth(line: string): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = join(this.root, HEALTH_LOG);
    appendFileSync(file, `${line}\n`, { mode: 0o600 });
    if (statSync(file).size <= HEALTH_LOG_MAX_BYTES) return;
    const text = readFileSync(file);
    const tail = text.subarray(text.length - HEALTH_LOG_MAX_BYTES / 2);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, tail.subarray(tail.indexOf(10) + 1), { mode: 0o600 });
    renameSync(temp, file);
  }
}

/** Whether a file is there: true where it cannot be told, so an unreadable record is never read as none. */
function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function filePresent(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}
