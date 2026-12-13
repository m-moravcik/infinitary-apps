import { realpathSync } from "node:fs";
import { forgeOf } from "@shared/forge";
import type { RepoView } from "@shared/repos";
import type { CopyRoute } from "./signInStore";
import { chooseAccount, type ForgeSignIns } from "./signIns";

/**
 * Which of a host's signed-in accounts serves a repository, as one live
 * derivation like `deliveryFor` (docs/forge.md, "Several accounts on one
 * host"): the repository's own pick, else the account whose login is the
 * repository's owner, else the one account that belongs to the owning
 * organization, else the host's default. Organization membership is read
 * from the host once per account and kept, so the answer is synchronous
 * for the git helper's routes and for commit identity.
 */
type ChoiceRepo = Pick<RepoView, "origin" | "host" | "forgeAccount" | "path"> & {
  contribution?: { upstream: { origin: string }; fork: { origin: string } | null };
};

/** Every address a repository answers to: its origin and, when it contributes through a fork, the upstream and the fork. */
function addressesOf(repo: ChoiceRepo): { owner: string; name: string }[] {
  const origins = [
    repo.origin,
    repo.contribution?.upstream.origin,
    repo.contribution?.fork?.origin,
  ];
  return origins.flatMap((origin) => {
    const at = forgeOf(origin);
    return at.owner && at.name ? [{ owner: at.owner, name: at.name }] : [];
  });
}

export type AccountChoice = {
  /** The account id serving `owner/name` on `host`; undefined is the default. */
  accountFor: (
    host: string,
    owner: string | undefined,
    name: string | undefined,
    /** The repository's own pick when the caller holds the repository; absent looks it up by address. */
    pick?: string | null,
  ) => string | undefined;
  /**
   * The account a clone of an address no project holds is made as: the owner rule alone (never another
   * project's pick), after the host's organizations are read; the default's own id when the default
   * serves, so the helper never falls back to its own guess. Undefined where one account or none is signed in.
   */
  accountForClone: (host: string, owner: string, name: string) => Promise<string | undefined>;
  /**
   * The account a git operation on `owner/name` runs as from the working copy at `path`: the registered
   * repository's own choice (its pick, else its origin's owner) when the address is one of its own, the
   * address's route otherwise, as the git helper answers by the same copy. Undefined is the default.
   */
  accountForCopy: (host: string, path: string, owner: string, name: string) => string | undefined;
  /** Reads each account's organizations again, where a host has several; resolves once each has answered. */
  refresh: (host?: string) => Promise<void>;
  /** The repositories on a host as the git helper's routes file keeps them: `owner/name` in lower case to the account (`.` the default). */
  routes: (host: string) => Map<string, string>;
  /**
   * Each registered repository's working copy on a host to its account (`.` the default): what git
   * answers by where it runs, so two repositories sharing a remote address keep their own picks.
   */
  copies: (host: string) => Map<string, CopyRoute>;
};

/** How long an account's organizations are trusted; past it the default serves until a read answers. */
export const ORGANIZATIONS_KEPT_MS = 15 * 60_000;
/** An answer is read again at half its life, and the home asks every third of it, so a kept answer never lapses unread. */
export const ORGANIZATIONS_REFRESH_MS = ORGANIZATIONS_KEPT_MS / 3;

export function createAccountChoice(options: {
  signIns: Pick<ForgeSignIns, "accountsOn">;
  repos: () => readonly ChoiceRepo[];
  /** The organizations an account belongs to, by login; throws where the host cannot say. */
  organizations: (
    host: string,
    account: string | undefined,
    /** The account's id on the host: the read is made as that person or not at all. */
    expect: string,
  ) => Promise<readonly string[]>;
  /** An account's organizations changed what some repository uses. */
  changed?: () => void;
  now?: () => number;
  /** Runs `run` once after `ms`; a timer that never keeps the app alive by default. */
  after?: (ms: number, run: () => void) => void;
}): AccountChoice {
  // Keyed by host and the account's id (the host's number for the person), so
  // an account that now holds another sign-in never inherits the earlier answer.
  const kept = new Map<string, { logins: readonly string[]; at: number }>();
  // Reads in flight by host, so a host never waits on another's.
  const running = new Map<string, Promise<void>>();
  const now = () => options.now?.() ?? Date.now();
  const key = (host: string, id: string) => `${host}#${id}`;
  let expiryAt = 0;

  /**
   * An answer past its life stops counting for every consumer at once: the routes and Settings
   * hear of it through `changed`, at the moment the API stops using it, not at the next refresh.
   */
  const expire = (): void => {
    let dropped = false;
    for (const [id, read] of kept)
      if (now() - read.at >= ORGANIZATIONS_KEPT_MS) {
        kept.delete(id);
        dropped = true;
      }
    if (dropped) options.changed?.();
    const next = Math.min(...[...kept.values()].map((read) => read.at + ORGANIZATIONS_KEPT_MS));
    if (kept.size === 0 || next === expiryAt) return;
    expiryAt = next;
    const run = () => {
      if (expiryAt === next) expire();
    };
    if (options.after) options.after(Math.max(0, next - now()), run);
    else setTimeout(run, Math.max(0, next - now())).unref();
  };

  /**
   * Organization membership counts only as a whole: every account of the
   * host has a complete answer no older than `ORGANIZATIONS_KEPT_MS`. With
   * any missing or stale, no account is chosen by organization and the host's
   * default serves.
   */
  const organizationsOf = (host: string): ReadonlyMap<string, readonly string[]> => {
    const map = new Map<string, readonly string[]>();
    for (const { id } of options.signIns.accountsOn(host)) {
      const read = id ? kept.get(key(host, id)) : undefined;
      if (!id || !read || now() - read.at >= ORGANIZATIONS_KEPT_MS) return new Map();
      map.set(id, read.logins);
    }
    return map;
  };

  /** The first registered repository answering to an address; every path asks here, so they never disagree. */
  const repoAt = (host: string, owner: string | undefined, name: string | undefined) => {
    if (!owner || !name) return undefined;
    const who = `${owner}/${name}`.toLowerCase();
    return options
      .repos()
      .find(
        (repo) =>
          repo.host?.name === host &&
          addressesOf(repo).some((at) => `${at.owner}/${at.name}`.toLowerCase() === who),
      );
  };

  const accountFor: AccountChoice["accountFor"] = (host, owner, name, pick) => {
    const accounts = options.signIns.accountsOn(host);
    if (accounts.length < 2) return undefined;
    // A repository is signed as one account whichever of its addresses asks: the owner that
    // counts is its origin's, never its fork's or upstream's.
    const repo = pick === undefined ? repoAt(host, owner, name) : undefined;
    const chosen = pick === undefined ? (repo?.forgeAccount ?? null) : pick;
    const originOwner = repo ? forgeOf(repo.origin).owner : undefined;
    return chooseAccount(accounts, originOwner ?? owner, chosen, organizationsOf(host));
  };

  // One read per host at a time, whoever asks (the sweep of every host or a pasted clone), so two
  // reads of a host never race and an older answer never replaces a newer one.
  const readHost = (host: string): Promise<void> => {
    const joined = running.get(host);
    if (joined) return joined;
    const started = (async () => {
      const accounts = options.signIns.accountsOn(host);
      if (accounts.length < 2) return;
      // Every answer of the host is read first and kept together, so the API, the Git routes and
      // Settings never see a mixture of old and new ones.
      const staged = new Map<string, { logins: readonly string[]; at: number } | null>();
      for (const { account, id: who } of accounts) {
        if (!who) continue;
        const id = key(host, who);
        const earlier = kept.get(id);
        if (earlier && now() - earlier.at < ORGANIZATIONS_KEPT_MS / 2) continue;
        try {
          const logins = (await options.organizations(host, account, who)).map((name) =>
            name.toLowerCase(),
          );
          // The slot may hold another person by now (the default was swapped meanwhile):
          // an answer read as one account is never kept for the other.
          const still = options.signIns.accountsOn(host).find((a) => a.account === account);
          if (still?.id !== who) continue;
          staged.set(id, { logins, at: now() });
        } catch {
          // A host that cannot say leaves no fresh answer, so the default serves.
          staged.set(id, null);
        }
      }
      let changed = false;
      for (const [id, answer] of staged) {
        const earlier = kept.get(id);
        if (answer) kept.set(id, answer);
        else kept.delete(id);
        if (JSON.stringify(answer?.logins) !== JSON.stringify(earlier?.logins)) changed = true;
      }
      // Each host publishes and arms its own expiry as it commits, so no host waits on another's slow answer.
      if (changed) options.changed?.();
      expire();
    })().finally(() => {
      running.delete(host);
    });
    running.set(host, started);
    return started;
  };

  const refresh: AccountChoice["refresh"] = async (only) => {
    const hosts = only ? [only] : [...new Set(options.repos().flatMap((r) => r.host?.name ?? []))];
    await Promise.all(hosts.map(readHost));
  };

  const accountForClone: AccountChoice["accountForClone"] = async (host, owner, name) => {
    if (options.signIns.accountsOn(host).length < 2) return undefined;
    await readHost(host);
    const accounts = options.signIns.accountsOn(host);
    // `null` is Automatic: a project that holds this address never lends its pick to a pasted link.
    const chosen = accountFor(host, owner, name, null);
    const entry = accounts.find((a) => a.account === chosen);
    if (!entry) return undefined;
    // A default with no verified number cannot be told from whoever holds its slot after a swap, so
    // among several accounts no clone is pinned to it.
    if (entry.account === undefined && !entry.id)
      // i18n-exempt: surfaced as the clone's failure text, from a developer-facing refusal
      throw new Error(
        `${host} has several accounts and its default has no verified number yet, so a clone cannot be tied to one person; check its health in Settings and try again.`,
      );
    return entry.account ?? entry.id ?? undefined;
  };

  // What the helper's files name for an account: its folder, or for the default the host's number for
  // its person, so a route bound to the default follows that person if the default slot moves.
  const slotOf = (host: string, account: string | undefined): string =>
    account ??
    options.signIns.accountsOn(host).find((entry) => entry.account === undefined)?.id ??
    ".";

  const pathKey = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };

  const accountForCopy: AccountChoice["accountForCopy"] = (host, path, owner, name) => {
    const who = `${owner}/${name}`.toLowerCase();
    const repo = options
      .repos()
      .find(
        (entry) => entry.host?.name === host && entry.path && pathKey(entry.path) === pathKey(path),
      );
    if (!repo || !addressesOf(repo).some((at) => `${at.owner}/${at.name}`.toLowerCase() === who))
      return accountFor(host, owner, name);
    const origin = forgeOf(repo.origin);
    return accountFor(host, origin.owner, origin.name, repo.forgeAccount ?? null);
  };

  return {
    accountFor,
    accountForCopy,
    accountForClone,
    refresh,
    copies: (host) => {
      const copies = new Map<string, CopyRoute>();
      for (const repo of options.repos()) {
        if (repo.host?.name !== host || !repo.path) continue;
        const at = forgeOf(repo.origin);
        const account = accountFor(host, at.owner, at.name, repo.forgeAccount ?? null);
        let where = repo.path;
        try {
          where = realpathSync(repo.path);
        } catch {
          // A working copy not on disk yet is keyed as registered.
        }
        // The helper compares forward-slash paths, whatever the computer writes them with.
        copies.set(where.replaceAll("\\", "/"), {
          account: slotOf(host, account),
          addresses: addressesOf(repo)
            .filter((address) => !address.owner.includes("/"))
            .map((address) => `${address.owner}/${address.name}`.toLowerCase()),
        });
      }
      return copies;
    },
    routes: (host) => {
      const routes = new Map<string, string>();
      for (const repo of options.repos()) {
        if (repo.host?.name !== host) continue;
        for (const at of addressesOf(repo)) {
          if (at.owner.includes("/")) continue;
          const key = `${at.owner}/${at.name}`.toLowerCase();
          // The first repository holding an address wins, as `repoAt` has it.
          if (!routes.has(key)) routes.set(key, slotOf(host, accountFor(host, at.owner, at.name)));
        }
      }
      return routes;
    },
  };
}
