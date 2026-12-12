import { createHash } from "node:crypto";
import type { SignInKind } from "@shared/forgeKinds";
import type { ForgeSignInState } from "@shared/forges";
import { INTEGRATION_KIND_NAMES, INTEGRATIONS_SIGN_IN_HOST } from "@shared/integrations";
import { z } from "zod";
import type { GithubReadInput, GithubWriteInput } from "../../forge";
import { type ApiDialect, apiDialectAt } from "../../forge/api";
import type { IntegrationActionSpec, IntegrationBinding } from "../binding";
import { forgeScope } from "../scopes";
import { GITHUB_RELEASE_EVENTS, lookForReleases, RELEASE_PUBLISHED } from "./githubReleases";
import { GITHUB_RUN_EVENTS, lookForRuns, type MovedRepositories } from "./githubRuns";

/**
 * GitHub as an integration (docs/integrations.md, "GitHub"): the app's own
 * github.com sign-in, made and kept by the forge (`ForgeSignIns`,
 * `docs/forge.md`), seen through the integrations seam. Its actions are
 * the gateway's two calls through that sign-in, behind the integration's
 * per-action approval owner. Project delivery keeps the forge's rules.
 */

const GITHUB_ID = "github";

/**
 * The id of a host's account beyond its default, as its own connection: made
 * from the account's id on the host, so it stays when the account's login or
 * its place in the host's order changes. The default keeps the host's own id,
 * so a grant kept for it stays.
 */
export function accountConnectionId(kind: SignInKind, id: string, accountId: string): string {
  return `${kind}-a-${createHash("sha256").update(`${id}/${accountId}`).digest("hex").slice(0, 16)}`;
}

/** The gateway's calls through the github.com sign-in, whoever asks. */
export type GithubIntegrationGateway = {
  /** A task's read or write, through the github.com sign-in whatever its project is. */
  read: (
    taskId: string,
    input: GithubReadInput,
    through: "account",
    account?: string,
  ) => Promise<string>;
  write: (
    taskId: string,
    input: GithubWriteInput,
    through: "account",
    account?: string,
  ) => Promise<string>;
  /** The first mate's read: it has no task, so its calls count as the seat's own. */
  readAsSeat: (input: GithubReadInput, account?: string) => Promise<string>;
  /**
   * The first mate's change, once the integration's approval let it run
   * (INF-1108): its calls count as the seat's own, under the same guards.
   */
  writeAsSeat: (input: GithubWriteInput, account?: string) => Promise<string>;
  /**
   * A panel's read and change (docs/integrations.md, "Panels"): a panel is
   * no task and no seat, so its calls spend no allowance. Without them a
   * panel's call is refused.
   */
  readAsPanel?: (panel: string, input: GithubReadInput, account?: string) => Promise<string>;
  writeAsPanel?: (panel: string, input: GithubWriteInput, account?: string) => Promise<string>;
  /**
   * An Automation rule's look at GitHub's events (`readForLook`), which
   * throws when it cannot read; without it the binding tells no events.
   */
  readForLook?: (input: GithubReadInput, account?: string) => Promise<string>;
};

export type GithubIntegrationOptions = {
  signIns: {
    stateOf: (host: string, account?: string) => ForgeSignInState | undefined;
    loginOf: (host: string, account?: string) => string | null;
    checkNow: (host: string, account?: string) => Promise<void>;
    signOut: (host: string, account?: string) => void;
    /** The accounts signed in on the host, the default first: each one's folder, login and id there. */
    accountsOn?: (host: string) => {
      account: string | undefined;
      login: string | null;
      id: string | null;
      connection?: "." | "account";
    }[];
    /** Whether the host's sign-in file is here, without reading its token. */
    present?: (host: string) => boolean;
  };
  gateway: GithubIntegrationGateway;
  now?: () => number;
};

const pathSchema = z.string().min(1).max(2048);

const ACTIONS: readonly IntegrationActionSpec[] = [
  {
    name: "read",
    label: "Read from GitHub",
    effect: "reads",
    description:
      "GET or HEAD one path of GitHub's REST API through the captain's GitHub sign-in, such as /user/repos?sort=updated&per_page=100 or /search/issues?q=...; it reaches whatever that sign-in may read. JSON only, no GraphQL; the answer's nextPath reads the next page.",
    input: z.strictObject({ path: pathSchema, method: z.enum(["GET", "HEAD"]).optional() }),
  },
  {
    name: "write",
    label: "Change something on GitHub",
    effect: "changes",
    description:
      "POST, PATCH, PUT or DELETE one path through the captain's GitHub sign-in; body is JSON text. The integration approval rule decides when it runs. Merges and default-branch moves are refused; they use the merge card.",
    input: z.strictObject({
      method: z.enum(["POST", "PATCH", "PUT", "DELETE"]),
      path: pathSchema,
      body: z
        .string()
        .max(256 * 1024)
        .optional(),
    }),
  },
];

/**
 * Each kind's own REST API in the actions' words, and whether its runs are
 * the events an Automation rule looks at: GitHub's runs API, which GitLab's
 * pipelines are not, nor Bitbucket's (`docs/integrations.md`, "Bitbucket").
 * A Bitbucket Data Center server speaks its own API, whose paths start with
 * `/rest/` after the server's address.
 */
const KIND_API: Record<
  ApiDialect,
  {
    description: (action: IntegrationActionSpec, label: string) => string;
    runEvents: boolean;
  } | null
> = {
  github: {
    description: (action, label) => action.description.replaceAll("GitHub", label),
    runEvents: true,
  },
  gitlab: {
    description: (action) =>
      restDescription(action, "GitLab", "/api/v4", "/projects?membership=true"),
    runEvents: false,
  },
  bitbucket: {
    description: (action) =>
      // i18n-exempt: the product's name
      restDescription(action, "Bitbucket Cloud", "/2.0", "/repositories/{workspace}?role=member"),
    runEvents: false,
  },
  "bitbucket-data-center": {
    description: (action) =>
      restDescription(
        action,
        // i18n-exempt: the product's name
        "Bitbucket Data Center",
        // i18n-exempt: served to the model in the action's description
        "the server's address, starting with /rest/",
        "/rest/api/latest/repos?permission=REPO_WRITE",
        "/rest/api/latest/dashboard/pull-requests",
      ),
    runEvents: false,
  },
};

function restDescription(
  action: IntegrationActionSpec,
  name: string,
  after: string,
  example: string,
  another = "/user",
): string {
  return action.name === "read"
    ? `GET or HEAD one relative ${name} REST API path (the part after ${after}), such as ${example} or ${another}. JSON only; nextPath reads the next page.`
    : `POST, PATCH, PUT or DELETE one relative ${name} REST API path, with body as JSON text. The integration approval rule decides when it runs. Merges and default-branch moves require the merge card.`;
}

export function githubIntegration(
  options: GithubIntegrationOptions,
  target: { host: string; id: string; name: string; label: string; kind: SignInKind } = {
    host: INTEGRATIONS_SIGN_IN_HOST,
    id: GITHUB_ID,
    name: INTEGRATION_KIND_NAMES.github,
    label: "GitHub",
    kind: "github",
  },
): IntegrationBinding {
  const { host, id, name, label, kind } = target;
  // A server running another product than the kind's public host (Bitbucket
  // Data Center) speaks its own REST API.
  const dialect = apiDialectAt(kind, host) ?? kind;
  const api = KIND_API[dialect];
  // Allow for this task covers adds and changes in one repository or project; removals and the project itself ask apart.
  const scope = api ? forgeScope(dialect) : undefined;
  const actions =
    api && scope
      ? ACTIONS.map((action) => ({
          ...action,
          scope,
          label: action.label.replaceAll("GitHub", label),
          description: api.description(action, label),
        }))
      : [];
  const readForLook = api?.runEvents ? options.gateway.readForLook : undefined;
  const moved: MovedRepositories = new Map();
  // Each account is its own connection (docs/forge.md, "Several accounts on one host"). The
  // host's original id stays with the person it was first made for, wherever they sit in the
  // host's order; any other account's id is made from the host's number.
  const entries = () =>
    (options.signIns.accountsOn?.(host) ?? []).flatMap((entry) => {
      const original =
        (entry.connection ?? (entry.account === undefined ? "." : "account")) === ".";
      if (original) return [{ ...entry, connectionId: id }];
      return entry.id ? [{ ...entry, connectionId: accountConnectionId(kind, id, entry.id) }] : [];
    });
  /** The folder and id of the account a connection id names. */
  const accountOf = (connectionId: string) => {
    const found = entries().find((entry) => entry.connectionId === connectionId);
    if (!found) {
      // A host with one sign-in not yet listed by account is the original connection.
      if (connectionId === id) return {};
      throw new Error("This account is no longer signed in.");
    }
    return { account: found.account, accountId: found.id ?? undefined };
  };
  return {
    kind: "github",
    identity: { id, name },
    connections: () => {
      const row = (
        connectionId: string,
        account: string | undefined,
        label?: string,
        accountId?: string | null,
      ) => {
        const health = options.signIns.stateOf(host, account);
        if (health === undefined) return [];
        return [
          {
            id: connectionId,
            account: options.signIns.loginOf(host, account),
            ...(accountId ? { identity: accountId } : {}),
            health,
            ...(label ? { name: label } : {}),
            actions,
            ...(readForLook ? { events: [...GITHUB_RUN_EVENTS, ...GITHUB_RELEASE_EVENTS] } : {}),
          },
        ];
      };
      const listed = entries();
      // Nobody listed (a host the accounts read does not know): the one sign-in is the original connection.
      if (listed.length === 0) return row(id, undefined);
      return listed.flatMap(({ connectionId, account, login, id: accountId }) =>
        row(
          connectionId,
          account,
          connectionId !== id && login ? `${name} (${login})` : undefined,
          accountId,
        ),
      );
    },
    ...(readForLook
      ? {
          look: (
            connectionId: string,
            event: string,
            cursor: string | null,
            filter?: Record<string, string>,
          ) => {
            const { accountId } = accountOf(connectionId);
            const read = (input: GithubReadInput) => readForLook(input, accountId);
            return event === RELEASE_PUBLISHED
              ? lookForReleases(read, cursor, filter, (options.now ?? Date.now)(), moved)
              : lookForRuns(read, event, cursor, filter, (options.now ?? Date.now)(), moved);
          },
        }
      : {}),
    ...(options.signIns.present ? { saved: () => options.signIns.present?.(host) ?? false } : {}),
    check: (connectionId) => options.signIns.checkNow(host, accountOf(connectionId).account),
    remove: async (connectionId) => options.signIns.signOut(host, accountOf(connectionId).account),
    call: async (connectionId, action, input, caller) => {
      const { accountId } = accountOf(connectionId);
      if (!api) throw new Error(`${label} offers no actions yet.`);
      if (caller.kind === "panel") {
        const { readAsPanel, writeAsPanel } = options.gateway;
        if (!readAsPanel || !writeAsPanel) throw new Error("panels cannot reach GitHub here.");
        return {
          text:
            action === "read"
              ? await readAsPanel(caller.panel.key, input as GithubReadInput, accountId)
              : await writeAsPanel(caller.panel.key, input as GithubWriteInput, accountId),
        };
      }
      if (action === "read") {
        const read = input as GithubReadInput;
        return {
          text:
            caller.kind === "task"
              ? await options.gateway.read(caller.taskId, read, "account", accountId)
              : await options.gateway.readAsSeat(read, accountId),
        };
      }
      return {
        text:
          caller.kind === "task"
            ? await options.gateway.write(
                caller.taskId,
                input as GithubWriteInput,
                "account",
                accountId,
              )
            : await options.gateway.writeAsSeat(input as GithubWriteInput, accountId),
      };
    },
  };
}
