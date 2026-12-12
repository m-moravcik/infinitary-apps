import { forgeOf } from "@shared/forge";
import type { RepoView } from "@shared/repos";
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
export type AccountChoice = {
  /** The account id serving `owner/name` on `host`; undefined is the default. */
  accountFor: (
    host: string,
    owner: string | undefined,
    name: string | undefined,
    /** The repository's own pick when the caller holds the repository; absent looks it up by address. */
    pick?: string | null,
  ) => string | undefined;
  /** The repository's account, for a repository the registry holds. */
  accountOfRepo: (repo: Pick<RepoView, "origin" | "host" | "forgeAccount">) => string | undefined;
  /** Reads each account's organizations again, where a host has several; resolves once each has answered. */
  refresh: (host?: string) => Promise<void>;
  /** The repositories on a host as the git helper's routes file keeps them: `owner/name` in lower case to the account (`.` the default). */
  routes: (host: string) => Map<string, string>;
};

/** How long an account's organizations are trusted before a read asks again. */
export const ORGANIZATIONS_KEPT_MS = 15 * 60_000;

export function createAccountChoice(options: {
  signIns: Pick<ForgeSignIns, "accountsOn">;
  repos: () => readonly Pick<RepoView, "origin" | "host" | "forgeAccount">[];
  /** The organizations an account belongs to, by login; throws where the host cannot say. */
  organizations: (host: string, account: string | undefined) => Promise<readonly string[]>;
  /** An account's organizations changed what some repository uses. */
  changed?: () => void;
  now?: () => number;
}): AccountChoice {
  // Keyed by host, account and the login the host verified for it, so an
  // account that now holds another sign-in never inherits the earlier answer.
  const kept = new Map<string, { logins: readonly string[]; at: number }>();
  let running: Promise<void> | undefined;
  const now = () => options.now?.() ?? Date.now();
  const key = (host: string, account: string | undefined, login: string | null) =>
    `${host}#${account ?? ""}#${login?.toLowerCase() ?? ""}`;

  /**
   * Organization membership counts only as a whole: every account of the
   * host has a complete answer no older than `ORGANIZATIONS_KEPT_MS`. With
   * any missing or stale, no account is chosen by organization and the host's
   * default serves.
   */
  const organizationsOf = (host: string): ReadonlyMap<string, readonly string[]> => {
    const map = new Map<string, readonly string[]>();
    for (const { account, login } of options.signIns.accountsOn(host)) {
      const id = account ?? login?.toLowerCase();
      const read = kept.get(key(host, account, login));
      if (!id || !read || now() - read.at >= ORGANIZATIONS_KEPT_MS) return new Map();
      map.set(id, read.logins);
    }
    return map;
  };

  const pickOf = (host: string, owner: string | undefined, name: string | undefined) => {
    if (!owner || !name) return null;
    const who = `${owner}/${name}`.toLowerCase();
    return (
      options.repos().find((repo) => {
        if (repo.host?.name !== host) return false;
        const at = forgeOf(repo.origin);
        return at.owner && at.name && `${at.owner}/${at.name}`.toLowerCase() === who;
      })?.forgeAccount ?? null
    );
  };

  const accountFor: AccountChoice["accountFor"] = (host, owner, name, pick) => {
    const accounts = options.signIns.accountsOn(host);
    if (accounts.length < 2) return undefined;
    const chosen = pick === undefined ? pickOf(host, owner, name) : pick;
    return chooseAccount(accounts, owner, chosen, organizationsOf(host));
  };

  return {
    accountFor,
    accountOfRepo: (repo) => {
      const at = forgeOf(repo.origin);
      const host = repo.host?.name;
      if (!host) return undefined;
      const accounts = options.signIns.accountsOn(host);
      if (accounts.length < 2) return undefined;
      return chooseAccount(accounts, at.owner, repo.forgeAccount ?? null, organizationsOf(host));
    },
    refresh: (only) => {
      // One read at a time: callers that ask while one runs share it.
      running ??= (async () => {
        const hosts = only
          ? [only]
          : [...new Set(options.repos().flatMap((r) => r.host?.name ?? []))];
        let changed = false;
        for (const host of hosts) {
          const accounts = options.signIns.accountsOn(host);
          if (accounts.length < 2) continue;
          for (const { account, login } of accounts) {
            const id = key(host, account, login);
            const earlier = kept.get(id);
            if (earlier && now() - earlier.at < ORGANIZATIONS_KEPT_MS) continue;
            try {
              const logins = (await options.organizations(host, account)).map((name) =>
                name.toLowerCase(),
              );
              kept.set(id, { logins, at: now() });
              if (JSON.stringify(logins) !== JSON.stringify(earlier?.logins)) changed = true;
            } catch {
              // A host that cannot say leaves no fresh answer, so the default serves.
              if (kept.delete(id)) changed = true;
            }
          }
        }
        if (changed) options.changed?.();
      })().finally(() => {
        running = undefined;
      });
      return running;
    },
    routes: (host) => {
      const routes = new Map<string, string>();
      for (const repo of options.repos()) {
        if (repo.host?.name !== host) continue;
        const at = forgeOf(repo.origin);
        if (!at.owner || !at.name || at.owner.includes("/")) continue;
        routes.set(
          `${at.owner}/${at.name}`.toLowerCase(),
          accountFor(host, at.owner, at.name, repo.forgeAccount ?? null) ?? ".",
        );
      }
      return routes;
    },
  };
}
