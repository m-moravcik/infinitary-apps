import { join } from "node:path";
import type { FmEvent } from "@shared/events";
import { forgeOf, GITHUB_COM, kindOfHost } from "@shared/forge";
import { type ChangeRequestKind, changeRequestHostAt, changeRequestKind } from "@shared/forgeKinds";
import {
  type ForgeChangeRow,
  type ForgeChangesView,
  type ForgeProject,
  type ForgeProjectListing,
  forgeSignInCardId,
} from "@shared/forges";
import type { NamingRule } from "@shared/runbooks";
import type { HostCapabilities } from "../host";
import { configureGitSignIn } from "../hostEnv";
import type { CrewSupervisor } from "../orchestrator/crewSupervisor";
import type { FirstmateAgentOptions } from "../orchestrator/firstmateAgent";
import type { AppPaths } from "../paths";
import type { TrackingStore } from "../releaseTracking";
import type { TaskService } from "../tasks/taskService";
import type { GitAccountOf } from "../workspace/gitAccount";
import type { RepoRegistry } from "../workspace/repoRegistry";
import { createAccountChoice, ORGANIZATIONS_REFRESH_MS } from "./accountChoice";
import { type Forge, ForgeError, type ForgeLocation } from "./forge";
import { githubCliFor } from "./githubCli";
import { forgeHealthNoteLine } from "./healthNote";
import {
  conditionalGets,
  createForgeResolver,
  type ForgeBindings,
  forgeSignInProviders,
  forgeSignInServers,
  isSignInForgeFailure,
  remoteProjectsText,
} from "./index";
import { BitbucketForge } from "./providers/bitbucket/bitbucketForge";
import { readBitbucketOpenChanges } from "./providers/bitbucket/changes";
import { bitbucketApiBaseFor } from "./providers/bitbucket/client";
import { readDataCenterOpenChanges } from "./providers/bitbucket/dataCenterChanges";
import { bitbucketDataCenterBaseFor } from "./providers/bitbucket/dataCenterClient";
import { DataCenterForge } from "./providers/bitbucket/dataCenterForge";
import { readOpenChanges } from "./providers/github/changes";
import { GitHubForge, githubApiBaseFor } from "./providers/github/githubForge";
import { readGitLabOpenChanges } from "./providers/gitlab/changes";
import { gitlabApiBaseFor } from "./providers/gitlab/client";
import { GitLabForge } from "./providers/gitlab/gitlabForge";
import { type ForgeHealthChange, ForgeSignInStore, ForgeSignIns } from "./signIns";
import { StarRead } from "./starRead";

/**
 * The home's wiring where projects live (git integration PRs 1.1-1.3,
 * docs/forge.md): the app's own sign-ins, GitHub's device flow into
 * userData/forges/<host>/, the only GitHub sign-in the app ever reads, and a
 * key the person makes on each host on their own server (GitHub Enterprise;
 * "Hosts on your own server"). Optional by the captain's standing
 * constraint - nothing asks for one until a listing, a private clone or a
 * proposed change needs it. The dev/e2e endpoint overrides are read only by
 * an unpackaged app. The provider files are fenced to this folder, so this
 * is where the app's GitHub and GitLab forges are built.
 */
export type HomeForges = {
  /** The app's own sign-ins where projects live (PR 1.2): optional, one per host. */
  signIns: ForgeSignIns;
  /** Each project's forge, by its host's kind; a kind with none here is a plain Git host. */
  forgeFor: ReturnType<typeof createForgeResolver>;
  /** The account a git operation on `owner/name` from a working copy runs as; undefined where its host has one account. */
  gitAccountOf: GitAccountOf;
  /** A host's own GitHub or GitLab, with no project: what the gateway reads and writes as the account. */
  accountForge: (host?: string, account?: string) => Forge;
  /**
   * What the first mate's own tools ask of where projects live (PR 1.2):
   * locate_project's listing, and the refusal a clone gets from a host
   * whose sign-in the app lacks.
   */
  access: NonNullable<FirstmateAgentOptions["forges"]>;
  /** The person's open proposed changes where their projects live: the `forge.changes` read. */
  changes: () => Promise<ForgeChangesView>;
  /** The projects on a host the app knows, as its sign-in lists them. */
  projects: (host: string) => Promise<ForgeProject[]>;
  /** The same, and whether the listing read every project or stopped at its page budget. */
  projectsListed: (host: string) => Promise<ForgeProjectListing>;
  /** The integrations read the github.com sign-in: each change to the sign-ins is one of theirs. */
  attachIntegrations: (changed: () => void) => void;
  /** Called whenever a sign-in's credential becomes usable again or is replaced, before the work it held is woken. */
  onCredentialsChanged: (changed: (forgeHost: string, accountId?: string) => void) => void;
  /**
   * A sign-in where projects live, as the captain meets it (PR 1.2), once
   * the crew holds the stack; then the first read of every sign-in.
   */
  attachCrew: (crew: {
    supervisor: Pick<CrewSupervisor, "cards" | "resumeForgeSignInTasks" | "finishCardForgeSignIn">;
    tasks: Pick<TaskService, "listLive">;
    broadcastEvent: (event: FmEvent) => void;
    /** The version tracking record, where the star ask keeps the github.com sign-in's answer. */
    settings: TrackingStore;
    /** Retries failed project-setup clones waiting on `host`; returns how many resumed. */
    resumeProjectSetups?: (host: string) => Promise<number>;
  }) => void;
};

export function startHomeForges(options: {
  host: Pick<HostCapabilities, "app">;
  paths: Pick<AppPaths, "forgesDir">;
  repos: RepoRegistry;
  /** The active naming runbook's rule, read at each request; null when none is on. */
  namingRule: () => NamingRule | null;
  /** The sign-ins' view, pushed to the window on each change. */
  push: (view: ReturnType<ForgeSignIns["view"]>) => void;
  /**
   * Waited on before a merge or an opened change, which cannot be taken back
   * (`SettledBeforeAct`, docs/devices.md "Before an act that cannot be undone").
   */
  beforeAct?: () => Promise<void>;
}): HomeForges {
  const { host, paths, repos, namingRule } = options;
  const forgeEndpoints = { packaged: host.app.packaged };
  // Every GitHub read the app makes, through one store of answers GitHub
  // tagged: an unchanged answer is a 304 that spends no allowance (INF-2149).
  const githubReads = conditionalGets();
  let onForgeHealth: (change: ForgeHealthChange) => void = () => {};
  let onForgeRenewed: (forgeHost: string, account?: string) => void = () => {};
  let integrationsChanged: () => void = () => {};
  // Told before a sign-in's wake, so reads of the project's access taken under its old credential are dropped first.
  let credentialsChanged: (forgeHost: string, accountId?: string) => void = () => {};
  // A sign-in, sign-out or default change: the routes follow and the memberships are asked again.
  let onAccountsChanged: () => void = () => {};
  const projectsOnForge = (forgeHost: string) =>
    repos.list().filter((repo) => repo.host?.name === forgeHost).length;
  // Settings names the login each project's host sees, from the same choice the requests use.
  let repoAccountLogins: () => Record<string, string> = () => ({});
  const forgeSignIns = new ForgeSignIns({
    store: new ForgeSignInStore(paths.forgesDir),
    providers: forgeSignInProviders({ ...forgeEndpoints, githubFetch: githubReads }),
    servers: forgeSignInServers({ ...forgeEndpoints, githubFetch: githubReads }),
    projectHosts: () =>
      repos
        .list()
        .flatMap((repo) =>
          repo.host?.name && repo.host.kind !== "git"
            ? [{ host: repo.host.name, kind: repo.host.kind }]
            : [],
        ),
    // A host now known: its projects stamped plain Git hosts are its kind's.
    onSignedIn: (known) => repos.stampKnownHosts([known]),
    projectsOn: (forgeHost) => projectsOnForge(forgeHost),
    repoAccounts: () => repoAccountLogins(),
    push: (view) => {
      options.push(view);
      integrationsChanged();
      onAccountsChanged();
    },
    // An account's health is its own: its card, its hold and the work it wakes name it.
    onHealthChange: (change) => onForgeHealth(change),
    onRenewed: (forgeHost, account) => onForgeRenewed(forgeHost, account),
    // A GitHub host may sign in through the person's own GitHub CLI instead (docs/forge.md).
    cli: githubCliFor(forgeEndpoints),
    log: (message) => console.info(message),
  });
  // A host known by a sign-in on file, or a `.ghe.com` host by its name,
  // whose projects an earlier run stamped plain Git hosts.
  repos.stampKnownHosts(forgeSignIns.knownHosts());
  // Which signed-in account serves each repository of a host with several
  // (docs/forge.md, "Several accounts on one host"); a host with one is the default's.
  const accountChoice = createAccountChoice({
    signIns: forgeSignIns,
    repos: () => repos.list(),
    organizations: async (forgeHost, account, expect) => {
      if (changeRequestKind(kindOfHost(forgeHost, forgeSignIns.knownHosts())) !== "github")
        return [];
      const token = await forgeSignIns.token(forgeHost, account, expect);
      // No token says nothing about membership: unknown, never an empty list.
      if (!token) throw new Error("organizations: no sign-in token");
      // Every page: an incomplete list would name a membership the account lacks.
      const logins: string[] = [];
      for (let page = 1; ; page++) {
        const answer = await githubReads(
          `${githubApiBaseFor(forgeHost, forgeEndpoints)}/user/orgs?per_page=100&page=${page}`,
          // i18n-exempt: an HTTP header
          { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } },
        );
        if (!answer.ok) throw new Error(`organizations: ${answer.status}`);
        const orgs = (await answer.json()) as { login?: unknown }[];
        logins.push(...orgs.flatMap((org) => (typeof org.login === "string" ? [org.login] : [])));
        if (orgs.length < 100) return logins;
        if (page >= 20) throw new Error("organizations: too many pages");
      }
    },
    changed: () => {
      publishRoutes();
      integrationsChanged();
      // Settings reads the same effective choice (Automatic's account), so it hears the change too.
      options.push(forgeSignIns.view());
    },
  });
  forgeSignIns.setAccountChoice(accountChoice.accountFor);
  repos.accounts.setCheck((host, id) =>
    host === null ? false : forgeSignIns.accountsOn(host).some((entry) => entry.id === id),
  );
  repos.accounts.setAutomatic(accountChoice.accountForClone);
  repoAccountLogins = () =>
    Object.fromEntries(
      repos.list().flatMap((repo) => {
        const at = forgeOf(repo.origin);
        const forgeHost = repo.host?.name;
        if (!forgeHost) return [];
        const accounts = forgeSignIns.accountsOn(forgeHost);
        if (accounts.length < 2) return [];
        // What Automatic would choose, whatever the repository's own pick is: Settings shows it beside the pick.
        const account = accountChoice.accountFor(forgeHost, at.owner, at.name, null);
        const login = accounts.find((row) => row.account === account)?.login;
        return login ? [[repo.id, login]] : [];
      }),
    );
  // The routes file the git helper answers by, made from the repositories as
  // they are now; written on the events that change one (a repository added,
  // removed or given an account, an account signed in or out, an
  // organization answer), never while a child's environment is built.
  const publishRoutes = () => {
    const several = new Set(forgeSignIns.multiAccountHosts());
    // A host back to one account (or none) has both files removed, so git answers by its one
    // sign-in again instead of looking for an account that is gone.
    for (const forgeHost of new Set([...forgeSignIns.gitHosts(), ...several]))
      forgeSignIns.setRoutes(
        forgeHost,
        several.has(forgeHost) ? accountChoice.routes(forgeHost) : new Map(),
        several.has(forgeHost) ? accountChoice.copies(forgeHost) : new Map(),
      );
  };
  onAccountsChanged = () => {
    publishRoutes();
    void accountChoice.refresh().then(publishRoutes);
  };
  repos.onRepos(() => onAccountsChanged());
  /**
   * The account that signs one forge's requests. The repository's own pick
   * rides its location, so the repository the registry holds is the one asked
   * about; the token and a refusal of it name the same account, and a held
   * write is sent only as the account that asked (`Forge.actor`).
   */
  const accountSigning = (location: ForgeLocation, forgeHost: string) => {
    let used: string | undefined;
    let usedId: string | undefined;
    let bound: string | undefined;
    const now = () => {
      if (!location.accountOnly)
        return accountChoice.accountFor(
          forgeHost,
          location.owner,
          location.name,
          location.account ?? null,
        );
      const entry = forgeSignIns.accountsOn(forgeHost).find((row) => row.id === location.account);
      if (!entry)
        throw new ForgeError(
          "refused",
          // i18n-exempt: served to the crewmate as a tool answer
          "that account is no longer signed in, so nothing was read as it",
          true,
        );
      return entry.account;
    };
    // The host's own number for an account (its login where the host gave none): what a held
    // write is approved under, so a rename or a changed default never carries it to another person.
    const identity = (account: string | undefined) =>
      forgeSignIns.accountsOn(forgeHost).find((row) => row.account === account)?.id ?? ".";
    return {
      token: () => {
        const resolved = now();
        const who = identity(resolved);
        if (bound !== undefined && who !== bound)
          throw new ForgeError(
            "refused",
            // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
            "the account that signs it changed since it was asked, so it was not sent",
            true,
          );
        used = resolved;
        usedId = who === "." ? undefined : who;
        // An approved actor and a named discovery account are matched by number, so a person who
        // becomes the lone remaining sign-in is still checked; an ordinary read keeps a lone GitHub
        // CLI account's legacy lookup.
        return forgeSignIns.token(
          forgeHost,
          resolved,
          bound === undefined && !location.accountOnly ? undefined : usedId,
        );
      },
      rejected: () => forgeSignIns.rejected(forgeHost, used, usedId),
      actor: () => identity(now()),
      bindActor: (actor: string) => {
        bound = actor;
      },
    };
  };
  const githubForge = (location: ForgeLocation) => {
    const forgeHost = location.host ?? GITHUB_COM;
    const signing = accountSigning(location, forgeHost);
    const forge = new GitHubForge(location, {
      fetch: githubReads,
      namingRule,
      token: signing.token,
      apiBaseUrl: githubApiBaseFor(forgeHost, forgeEndpoints),
      onSignInRejected: signing.rejected,
    });
    return Object.assign(forge, { actor: signing.actor, bindActor: signing.bindActor });
  };
  const gitlabForge = (location: ForgeLocation) => {
    const forgeHost = location.host ?? "gitlab.com";
    const signing = accountSigning(location, forgeHost);
    const forge = new GitLabForge(location, {
      namingRule,
      token: signing.token,
      apiBaseUrl: gitlabApiBaseFor(forgeHost, forgeEndpoints),
      onSignInRejected: signing.rejected,
    });
    return Object.assign(forge, { actor: signing.actor, bindActor: signing.bindActor });
  };
  const bitbucketForge = (location: ForgeLocation): Forge => {
    const forgeHost = location.host ?? "bitbucket.org";
    // Any address but bitbucket.org is a Bitbucket Data Center server.
    if (forgeHost !== "bitbucket.org")
      return new DataCenterForge(location, {
        namingRule,
        token: () => forgeSignIns.token(forgeHost),
        serverUrl: bitbucketDataCenterBaseFor(forgeHost, forgeEndpoints),
        onSignInRejected: () => forgeSignIns.rejected(forgeHost),
      });
    return new BitbucketForge(location, {
      namingRule,
      token: () => forgeSignIns.token(forgeHost),
      apiBaseUrl: bitbucketApiBaseFor(forgeHost, forgeEndpoints),
      onSignInRejected: () => forgeSignIns.rejected(forgeHost),
    });
  };
  // Which forge serves each kind of host: GitHub's and GitLab's, each on its
  // public host and on the person's own server, and Bitbucket's, Cloud's at
  // bitbucket.org and Data Center's on a server. A kind with none here is a
  // plain Git host.
  const kindForges: Record<ChangeRequestKind, (location: ForgeLocation) => Forge> = {
    github: githubForge,
    gitlab: gitlabForge,
    bitbucket: bitbucketForge,
  };
  const forgeBindings: ForgeBindings = kindForges;
  const resolve = createForgeResolver(forgeBindings);
  const beforeAct = options.beforeAct;
  const forgeFor: ReturnType<typeof createForgeResolver> = beforeAct
    ? (repo, fallbackDir) => settledFirst(resolve(repo, fallbackDir), beforeAct)
    : resolve;
  const forgeOnHost = (
    forgeHost: string,
    /** An account's id on the host; absent reads as the host's default. */
    account?: string,
  ):
    | (Pick<Forge, "listProjects" | "listProjectsPaged" | "findProject"> & {
        nestedNamespace?: boolean;
      })
    | undefined => {
    const kind = kindOfHost(forgeHost, forgeSignIns.knownHosts());
    return forgeBindings[kind]?.({
      kind,
      host: forgeHost,
      dir: "",
      ...(account ? { account, accountOnly: true } : {}),
    });
  };
  /** A host's signed-in accounts that can be asked, each by its own id; one row (the default's) where it has one. */
  const askable = (forgeHost: string) => {
    const accounts = forgeSignIns.accountsOn(forgeHost);
    return accounts.length > 1
      ? accounts.flatMap((entry) => (entry.id ? [{ id: entry.id, login: entry.login }] : []))
      : [{ id: undefined, login: forgeSignIns.loginOf(forgeHost) }];
  };
  const projectsListed = async (forgeHost: string): Promise<ForgeProjectListing> => {
    const known = forgeSignIns.view().hosts.some((entry) => entry.host === forgeHost);
    const askers = askable(forgeHost);
    const forges = known
      ? askers.flatMap((asker) => {
          const forge = forgeOnHost(forgeHost, asker.id);
          return forge ? [{ forge, login: asker.login, id: asker.id }] : [];
        })
      : [];
    if (forges.length === 0)
      throw new Error(
        "This app does not know that project host yet. Ask your first mate to add it.",
      );
    const settled = await Promise.allSettled(
      forges.map(({ forge }) =>
        forge.listProjectsPaged
          ? forge.listProjectsPaged()
          : forge.listProjects().then((projects) => ({ projects, complete: true })),
      ),
    );
    const failed = settled.find((result) => result.status === "rejected");
    const listed = settled.flatMap((result, index) =>
      result.status === "fulfilled"
        ? [{ ...result.value, login: forges[index]?.login, id: forges[index]?.id }]
        : [],
    );
    // Every account failed: the first failure is the answer.
    if (listed.length === 0 && failed?.status === "rejected") throw failed.reason;
    const seen = new Set<string>();
    const projects: ForgeProject[] = [];
    for (const entry of listed)
      for (const project of entry.projects) {
        const key = project.fullName.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        projects.push({
          ...project,
          ...(forges.length > 1 && entry.login ? { account: entry.login } : {}),
          ...(forges.length > 1 && entry.id ? { accountId: entry.id } : {}),
        });
      }
    return { projects, complete: !failed && listed.every((entry) => entry.complete) };
  };
  const access: HomeForges["access"] = {
    remoteProjects: (name: string, foundLocally: boolean) =>
      remoteProjectsText({
        name,
        foundLocally,
        // Each signed-in account is read in its own right and named, so a private
        // project only a second account sees is found, with the account that found it.
        hosts: forgeSignIns.view().hosts.flatMap((entry) =>
          askable(entry.host).flatMap((asker) => {
            const forge = forgeOnHost(entry.host, asker.id);
            if (!forge) return [];
            return [
              {
                host: entry.host,
                name: entry.name,
                signedIn: forgeSignIns.isSignedIn(entry.host),
                login: asker.login,
                list: async () =>
                  forge.listProjectsPaged
                    ? forge.listProjectsPaged()
                    : { projects: await forge.listProjects(), complete: true },
                ...(forge.findProject ? { find: forge.findProject.bind(forge) } : {}),
                ...(forge.nestedNamespace ? { nestedNamespace: true } : {}),
              },
            ];
          }),
        ),
      }),
    signInOn: (forgeHost: string, repo) => {
      const at = repo?.origin ? forgeOf(repo.origin) : undefined;
      const account = repo
        ? accountChoice.accountFor(forgeHost, at?.owner, at?.name, repo.forgeAccount ?? null)
        : undefined;
      return forgeSignIns.signInOn(forgeHost, account);
    },
  };
  // The `forge.changes` panel read: every host with a sign-in, read with it
  // - github.com, each GitHub Enterprise host, gitlab.com, each GitLab
  // server and Bitbucket Cloud (a Bitbucket Data Center server is not read
  // here yet) - newest first across them. A host
  // that cannot be read this time answers nothing, never a guess.
  const changes = async (): Promise<ForgeChangesView> => {
    const hosts = forgeSignIns.view().signIns.flatMap((row) => {
      const kind = changeRequestKind(kindOfHost(row.host, forgeSignIns.knownHosts()));
      return kind ? [{ host: row.host, kind, account: row.account }] : [];
    });
    const openChanges: Record<
      ChangeRequestKind,
      (forgeHost: string, token: string, account?: string) => Promise<ForgeChangeRow[]>
    > = {
      github: async (forgeHost, token, account) => {
        try {
          return await readOpenChanges({
            host: forgeHost,
            token,
            apiBaseUrl: githubApiBaseFor(forgeHost, forgeEndpoints),
          });
        } catch (caught) {
          if (isSignInForgeFailure(caught)) forgeSignIns.rejected(forgeHost, account);
          throw caught;
        }
      },
      gitlab: (forgeHost, token, account) =>
        readGitLabOpenChanges({
          host: forgeHost,
          token: async () => token,
          apiBaseUrl: gitlabApiBaseFor(forgeHost, forgeEndpoints),
          onSignInRejected: () => forgeSignIns.rejected(forgeHost, account),
        }),
      // Any address but bitbucket.org is a Bitbucket Data Center server.
      bitbucket: async (forgeHost, token) =>
        forgeHost !== "bitbucket.org"
          ? readDataCenterOpenChanges({
              host: forgeHost,
              token: async () => token,
              serverUrl: bitbucketDataCenterBaseFor(forgeHost, forgeEndpoints),
              onSignInRejected: () => forgeSignIns.rejected(forgeHost),
            })
          : readBitbucketOpenChanges({
              host: forgeHost,
              token: async () => token,
              apiBaseUrl: bitbucketApiBaseFor(forgeHost, forgeEndpoints),
              onSignInRejected: () => forgeSignIns.rejected(forgeHost),
            }),
    };
    if (hosts.length === 0) return { signedIn: false, reachable: true, changes: [] };
    let reachable = true;
    const rows: ForgeChangeRow[] = [];
    for (const { host: forgeHost, kind, account } of hosts) {
      const read = openChanges[kind];
      const token = await forgeSignIns.token(forgeHost, account);
      if (!token) continue;
      try {
        rows.push(...(await read(forgeHost, token, account)));
      } catch {
        reachable = false;
      }
    }
    // A change both accounts of a host can see is one row.
    const seen = new Set<string>();
    const unique = rows.filter((row) => {
      const key = `${row.host}\n${row.project.toLowerCase()}\n${row.number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    unique.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    return { signedIn: true, reachable, changes: unique };
  };
  // Git that never prompts, and answers GitHub only with that sign-in:
  // every child the core starts carries the app's helper (hostEnv.ts). The
  // hosts are read at each spawn, so a GitHub Enterprise sign-in made since
  // is answered by the app's alone too.
  configureGitSignIn({
    askpass: host.app.packaged
      ? join(host.app.resourcesDir, "git-askpass")
      : join(host.app.appDir, "resources", "git-askpass"),
    signInDir: paths.forgesDir,
    hosts: () => forgeSignIns.gitHosts(),
    // Only the hosts with several accounts are read here: building a child's
    // environment writes no file and asks no host (`publishRoutes` does, on
    // the events that change a route).
    pathHosts: () => forgeSignIns.multiAccountHosts(),
  });
  return {
    signIns: forgeSignIns,
    forgeFor,
    gitAccountOf: (repoDir, address) => {
      const rows = forgeSignIns.accountsOn(address.host);
      if (rows.length < 2) return undefined;
      const slot = accountChoice.accountForCopy(address.host, repoDir, address.owner, address.name);
      const row = rows.find((entry) => entry.account === slot);
      return row?.id ? { id: row.id, ...(row.login ? { login: row.login } : {}) } : undefined;
    },
    accountForge: (forgeHost = GITHUB_COM, account) => {
      const kind =
        changeRequestHostAt(forgeHost)?.kind ??
        changeRequestKind(
          forgeSignIns.knownHosts().find((entry) => entry.host === forgeHost)?.kind,
        ) ??
        "github";
      // An integration connection names one account: where that account is no longer here no
      // other serves it, and its own token is the only one this forge will send.
      if (account && !forgeSignIns.accountsOn(forgeHost).some((row) => row.id === account))
        throw new Error("This account is no longer signed in.");
      const forge = kindForges[kind]({
        kind,
        host: forgeHost,
        dir: "",
        ...(account ? { account } : {}),
      });
      if (account) forge.bindActor?.(account);
      return forge;
    },
    access,
    changes,
    projects: async (forgeHost) => (await projectsListed(forgeHost)).projects,
    projectsListed,
    attachIntegrations: (changed) => {
      integrationsChanged = changed;
    },
    onCredentialsChanged: (changed) => {
      credentialsChanged = changed;
    },
    attachCrew: ({ supervisor, tasks, broadcastEvent, settings, resumeProjectSetups }) => {
      // The release note's star ask (docs/release-notes.md "The star ask"):
      // read whenever the github.com sign-in reads ok, so the next note,
      // built offline at startup, knows the answer.
      const starRead = new StarRead({
        store: settings,
        signedIn: () => forgeSignIns.stateOf(GITHUB_COM) === "ok",
        get: (path) => {
          const api = githubForge({ kind: "github", host: GITHUB_COM, dir: "" }).api;
          if (!api) return Promise.reject(new Error("GitHub's API is not reachable here"));
          return api.call("GET", path);
        },
        now: Date.now,
      });
      /** Whether the account (`undefined`: the default) is the one that serves a repository of the host. */
      const servedBy = (
        repo: { origin: string | null; forgeAccount?: string | undefined },
        forgeHost: string,
        account: string | undefined,
      ) => {
        if (forgeSignIns.accountsOn(forgeHost).length < 2) return account === undefined;
        if (!repo.origin) return account === undefined;
        const at = forgeOf(repo.origin);
        return (
          accountChoice.accountFor(forgeHost, at.owner, at.name, repo.forgeAccount ?? null) ===
          account
        );
      };
      const waitingChangesOn = (forgeHost: string, account?: string): number => {
        const onHost = new Set(
          repos
            .list()
            .filter((repo) => repo.host?.name === forgeHost && servedBy(repo, forgeHost, account))
            .map((repo) => repo.id),
        );
        return tasks
          .listLive()
          .filter(
            (task) =>
              task.status === "active" &&
              task.repoId !== null &&
              onHost.has(task.repoId) &&
              (task.delivery?.changeLabel !== undefined || task.delivery?.prNumber !== undefined),
          ).length;
      };
      // An account's card is named by the host's number for the person, not by the folder that
      // holds it, so a default swapped while the card is up never points it at someone else.
      const idOf = (forgeHost: string, account?: string) =>
        forgeSignIns.accountsOn(forgeHost).find((row) => row.account === account)?.id;
      // Every card of a host with several accounts is the person's own, the default's included, so a
      // default swapped while one is up never lets another person's recovery clear it.
      const cardIdOf = (forgeHost: string, account?: string) => {
        const id = idOf(forgeHost, account);
        const many = forgeSignIns.accountsOn(forgeHost).length > 1;
        return forgeSignInCardId(
          forgeHost,
          account ? `account-${id ?? account}` : many && id ? `account-${id}` : undefined,
        );
      };
      const onSignInReady = (forgeHost: string, forgeName?: string, account?: string) => {
        credentialsChanged(forgeHost, idOf(forgeHost, account) ?? undefined);
        supervisor.cards.hostCards.clearAuthDecisionCard(cardIdOf(forgeHost, account));
        // A task held behind this account's sign-in (even the default's) has its own card.
        const readyId = idOf(forgeHost, account);
        if (readyId)
          supervisor.cards.hostCards.clearAuthDecisionCard(
            forgeSignInCardId(forgeHost, `account-${readyId}`),
          );
        const many = forgeSignIns.accountsOn(forgeHost).length > 1;
        // Where a host has several accounts, only the work this account serves goes again.
        void supervisor.resumeForgeSignInTasks(
          forgeHost,
          many
            ? (record) => {
                const repo = record.repoId ? repos.get(record.repoId) : undefined;
                return !!repo && servedBy(repo, forgeHost, account);
              }
            : undefined,
          forgeSignIns.accountsOn(forgeHost).find((row) => row.account === account)?.id ??
            undefined,
        );
        // A card's own open-effect sign-in and the project setups belong to the host's default.
        if (account) return;
        void (async () => {
          const resumedSetups = (await resumeProjectSetups?.(forgeHost)) ?? 0;
          supervisor.finishCardForgeSignIn(forgeHost, forgeName, {
            suppressWake: resumedSetups > 0,
          });
        })().catch((caught: unknown) => {
          console.warn("[forge] sign-in resume failed:", caught);
        });
      };
      // The one host card when the host refused it - "sign in again", gone
      // the moment the host answers again - and a feed line when the host
      // cannot be reached, when a project lives there, or when a sign-in
      // succeeds. Nothing at all while nothing is signed in.
      onForgeHealth = (change) => {
        const cardId = cardIdOf(change.host, change.account);
        // An account beyond the default is named on its own card, by who it signs in as.
        const several = forgeSignIns.accountsOn(change.host).length > 1;
        const login =
          change.account || several ? forgeSignIns.loginOf(change.host, change.account) : null;
        const place = login ? `${change.name} (${login})` : change.name;
        if (change.to === "needs_reauth") {
          supervisor.cards.hostCards.addForgeSignInCard(
            cardId,
            change.host,
            place,
            waitingChangesOn(change.host, change.account),
            {
              cli: forgeSignIns.wayOf(change.host, change.account) === "cli",
              // Where a host has several accounts, signing in again is done on the account's own row, so it can never replace another person's.
              ...(several && idOf(change.host, change.account)
                ? { account: idOf(change.host, change.account) as string }
                : {}),
            },
          );
        } else if (change.to === "ok") {
          onSignInReady(change.host, change.name, change.account);
        } else if (change.to === "none") {
          if (change.person)
            for (const id of cardsAfterSignOut(
              change.host,
              change.person,
              forgeSignIns.accountsOn(change.host).length,
            ))
              supervisor.cards.hostCards.clearAuthDecisionCard(id);
          else supervisor.cards.hostCards.clearAuthDecisionCard(cardId);
        }
        if (change.account) return;
        if (change.host === GITHUB_COM && change.to === "ok") void starRead.read();
        const note = forgeHealthNoteLine(change, projectsOnForge(change.host));
        if (note) broadcastEvent({ type: "firstmate_note", ...note });
      };
      // A short-lived sign-in renewed itself (health stays ok, so no change
      // above fires): a card a git refusal raised for the ended one comes
      // down, and the work it held goes again.
      onForgeRenewed = (forgeHost, account) => {
        onSignInReady(forgeHost, forgeSignIns.nameOf(forgeHost), account);
      };
      // The first read of every sign-in, at boot, below the UI - after the
      // health log dates this start and the sign-in on file.
      forgeSignIns.recordApp("start");
      void forgeSignIns.checkHealth();
      publishRoutes();
      void accountChoice.refresh();
      // Organization answers are read again before they lapse, and the routes
      // the git helper keeps follow the same answers the API uses.
      setInterval(() => onAccountsChanged(), ORGANIZATIONS_REFRESH_MS).unref();
    },
  };
}

/**
 * The cards a sign-out takes down. The accounts have already moved, so the slot no longer names who
 * left: the card that goes is the leaving person's own, and the host's own card only once no one remains.
 */
export function cardsAfterSignOut(host: string, person: string, remaining: number): string[] {
  return [
    forgeSignInCardId(host, `account-${person}`),
    ...(remaining === 0 ? [forgeSignInCardId(host)] : []),
  ];
}

/**
 * The forge with its acts that cannot be taken back - opening a change,
 * merging one, and merging past the rules - each waiting on `beforeAct`
 * first. Every read stays as it was.
 */
function settledFirst(forge: Forge, beforeAct: () => Promise<void>): Forge {
  const openChange = forge.openChange.bind(forge);
  const putIn = forge.putIn.bind(forge);
  forge.openChange = async (...args) => {
    await beforeAct();
    return openChange(...args);
  };
  forge.putIn = async (...args) => {
    await beforeAct();
    return putIn(...args);
  };
  const skipping = forge.putInSkippingRules?.bind(forge);
  if (skipping)
    forge.putInSkippingRules = async (...args) => {
      await beforeAct();
      return skipping(...args);
    };
  return forge;
}
