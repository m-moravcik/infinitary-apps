import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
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
const COMMIT_IDENTITY_FILE = "commit-identity.json";
/** A swap of the default and another account is written here before the first file moves, and removed after the last. */
const SWAP_JOURNAL = "swap.journal";
/** Where a swap holds the files that are between two folders. */
const SWAP_HOLDING = "accounts.swap";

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
   * places, the old default keeping its own folder under its login. Throws
   * where either cannot be told apart.
   */
  makeDefault(host: string, account: string): void {
    this.recover(host);
    const incoming = this.read(host, account);
    const outgoing = this.read(host);
    if (!incoming || incoming === "unreadable")
      throw new Error(`No account ${account} on ${host}.`);
    if (outgoing && outgoing !== "unreadable") {
      const kept = accountIdOf(outgoing);
      if (!kept || !isAccountId(kept))
        throw new Error(`The default account on ${host} has no id to keep it under.`);
    }
    this.stamp(host, outgoing, undefined, ".");
    this.stamp(host, incoming, account, "account");
    const hostDir = this.dirFor(host);
    const there = this.dirFor(host, account);
    const holding = join(hostDir, SWAP_HOLDING);
    const incomingFiles = this.filesIn(there);
    const steps: [string, string][] = incomingFiles.map((name) => [
      join(there, name),
      join(holding, name),
    ]);
    // An unreadable default has no login to keep it under: it waits in the holding folder and is dropped at the end.
    const outgoingTo =
      outgoing && outgoing !== "unreadable"
        ? this.dirFor(host, accountIdOf(outgoing) as string)
        : join(holding, "unreadable");
    for (const name of this.filesIn(hostDir))
      steps.push([join(hostDir, name), join(outgoingTo, name)]);
    for (const name of incomingFiles) steps.push([join(holding, name), join(hostDir, name)]);
    this.swap(host, steps, [holding, join(holding, "unreadable")], [there]);
  }

  /**
   * Replace the default with another account, whose files take its place;
   * the old default's files are dropped only once the replacement is in
   * (a sign-out of the default). The sign-in and its commit identity move
   * as one recoverable swap, so a stop partway never leaves one without the other.
   */
  promote(host: string, account: string): void {
    this.recover(host);
    const incoming = this.read(host, account);
    if (!incoming || incoming === "unreadable")
      throw new Error(`No readable account ${account} on ${host}.`);
    this.stamp(host, incoming, account, "account");
    const hostDir = this.dirFor(host);
    const there = this.dirFor(host, account);
    const holding = join(hostDir, SWAP_HOLDING);
    const steps: [string, string][] = [
      ...this.filesIn(hostDir).map((name): [string, string] => [
        join(hostDir, name),
        join(holding, name),
      ]),
      ...this.filesIn(there).map((name): [string, string] => [
        join(there, name),
        join(hostDir, name),
      ]),
    ];
    this.swap(host, steps, [holding], [there]);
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

  /** The sign-in and identity files a folder holds now. */
  private filesIn(dir: string): string[] {
    return [SIGN_IN_FILE, COMMIT_IDENTITY_FILE].filter((name) => existsSync(join(dir, name)));
  }

  /**
   * Run file moves under a journal on disk. A live failure moves what moved
   * back; a stop partway leaves the journal, which `recover` finishes at
   * the next start, so the pair of sign-ins and their identities is never
   * left half swapped or deleted.
   */
  private swap(host: string, steps: [string, string][], drop: string[], cleanup: string[]): void {
    const hostDir = this.dirFor(host);
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(hostDir, SWAP_HOLDING), { recursive: true, mode: 0o700 });
    const journal = join(hostDir, SWAP_JOURNAL);
    // `done` counts the steps whose move is on disk, so a restart never replays one that already ran.
    const write = (done: number, back = false) => {
      const temp = `${journal}.${process.pid}.tmp`;
      writeFileSync(
        temp,
        JSON.stringify({ steps, drop, cleanup, done, ...(back ? { back } : {}) }),
        {
          mode: 0o600,
        },
      );
      renameSync(temp, journal);
    };
    write(0);
    let completed = 0;
    try {
      steps.forEach(([from, to], index) => {
        if (existsSync(from)) {
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          renameSync(from, to);
        }
        completed = index + 1;
        write(completed);
      });
    } catch (caught) {
      try {
        // The undo is its own journaled phase: a stop during it is finished backwards, never forwards
        // over a step that is blocked.
        // The step after the last counted one may be half done, so it is undone too.
        const remaining = Math.min(steps.length, completed + 1);
        write(remaining, true);
        this.undoSteps(hostDir, steps, remaining, (count) => write(count, true));
        rmSync(journal, { force: true });
      } catch {
        // Something could not move back: the journal stays, and the next start finishes the undo.
      }
      throw caught;
    }
    this.finishSwap(hostDir, drop, cleanup);
    rmSync(journal, { force: true });
  }

  /**
   * Moves back, last first, each of the first `remaining` steps whose target holds the file and whose
   * source is empty, and lowers the count after each. A restart then never looks again at a step whose
   * target an earlier undo has since refilled: undoing a move out of the default path puts the old default
   * where the step that moved a file into it had its target.
   */
  private undoSteps(
    hostDir: string,
    steps: [string, string][],
    remaining: number,
    progress: (count: number) => void,
  ): void {
    for (let index = Math.min(steps.length, remaining) - 1; index >= 0; index--) {
      const [from, to] = steps[index] as [string, string];
      if (existsSync(to) && !existsSync(from)) {
        mkdirSync(dirname(from), { recursive: true, mode: 0o700 });
        renameSync(to, from);
      }
      progress(index);
    }
    rmSync(join(hostDir, SWAP_HOLDING), { recursive: true, force: true });
  }

  private finishSwap(hostDir: string, drop: string[], cleanup: string[]): void {
    for (const dir of drop) rmSync(dir, { recursive: true, force: true });
    for (const dir of cleanup)
      if (dir !== hostDir && !existsSync(join(dir, SIGN_IN_FILE)))
        rmSync(dir, { recursive: true, force: true });
  }

  /** Finishes a swap a stop interrupted, where it left a journal; every move it lists that has not happened is made now. */
  recover(host: string): void {
    const hostDir = this.dirFor(host);
    const journal = join(hostDir, SWAP_JOURNAL);
    if (!existsSync(journal)) return;
    let plan: {
      steps?: unknown;
      drop?: unknown;
      cleanup?: unknown;
      done?: unknown;
      back?: unknown;
    };
    try {
      plan = JSON.parse(readFileSync(journal, "utf8"));
    } catch {
      return;
    }
    const pairs = (Array.isArray(plan.steps) ? plan.steps : []).filter(
      (pair): pair is [string, string] =>
        Array.isArray(pair) && pair.length === 2 && pair.every((p) => typeof p === "string"),
    );
    const inside = (path: string) => path.startsWith(`${hostDir}${sep}`);
    const strings = (list: unknown) =>
      (Array.isArray(list) ? list : []).filter(
        (p): p is string => typeof p === "string" && inside(p),
      );
    // A journal naming a path outside the host's folder is not ours: it is left alone.
    if (!pairs.every(([from, to]) => inside(from) && inside(to))) return;
    if (plan.back === true) {
      const remaining = Math.min(pairs.length, Math.floor(Number(plan.done)) || 0);
      this.undoSteps(hostDir, pairs, remaining, (count) => {
        const temp = `${journal}.${process.pid}.tmp`;
        writeFileSync(
          temp,
          JSON.stringify({ steps: pairs, drop: [], cleanup: [], done: count, back: true }),
          { mode: 0o600 },
        );
        renameSync(temp, journal);
      });
      rmSync(journal, { force: true });
      return;
    }
    // Only the step after the last one counted can be half done; an earlier one is never replayed,
    // whatever its source holds now (a promoted file may sit where an earlier step took one from).
    const done = typeof plan.done === "number" && plan.done >= 0 ? Math.floor(plan.done) : 0;
    const record = (count: number) => {
      const temp = `${journal}.${process.pid}.tmp`;
      writeFileSync(
        temp,
        JSON.stringify({
          steps: pairs,
          drop: strings(plan.drop),
          cleanup: strings(plan.cleanup),
          done: count,
        }),
        { mode: 0o600 },
      );
      renameSync(temp, journal);
    };
    // The count moves with each step the finish makes, so a second stop never replays one either.
    for (const [offset, [from, to]] of pairs.slice(done).entries()) {
      if (existsSync(from)) {
        // A target already holding a file means the move happened some other way: never overwrite it.
        if (existsSync(to)) return;
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        renameSync(from, to);
      }
      record(done + offset + 1);
    }
    this.finishSwap(hostDir, strings(plan.drop), strings(plan.cleanup));
    rmSync(journal, { force: true });
  }

  /** Finishes every interrupted swap on every host; called when the sign-ins open. */
  recoverAll(): void {
    for (const host of this.hosts()) this.recover(host);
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
function filePresent(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}
