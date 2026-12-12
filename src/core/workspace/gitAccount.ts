import { forgeOf, type KnownForgeHost } from "@shared/forge";
import {
  type ForgeAccountRef,
  ForgeAuthRequiredError,
  forgeAuthRequired,
  taggedWithAccount,
} from "./forgeAuth";
import { git, REMOTE_TIMEOUT_MS } from "./git";

/**
 * The account a git operation on a project's remote runs as, when its host holds several.
 * Absent where the host has one account or none is known.
 */
export type GitAccountOf = (
  repoDir: string,
  address: { host: string; owner: string; name: string },
) => ForgeAccountRef | undefined;

/** What hands the credential helper the account an operation runs as. */
export function accountEnv(account: ForgeAccountRef | undefined): Record<string, string> {
  return account ? { INFINITARY_GIT_ACCOUNT: account.id } : {};
}

/**
 * The account one git operation on `remoteName` runs as, read once before it starts: the
 * credential helper is told it and a refusal names it, so a default swapped or a pick changed
 * while git runs moves neither.
 */
export async function accountForGit(
  repo: string,
  remoteName: string,
  options: GitAccountOptions & { knownHosts?: () => readonly KnownForgeHost[] },
): Promise<ForgeAccountRef | undefined> {
  if (!options.gitAccountOf) return undefined;
  const url = await git(repo, ["ls-remote", "--get-url", "--", remoteName]).catch(() => "");
  const at = forgeOf(url, options.knownHosts?.() ?? []);
  if (!at.host || !at.owner || !at.name) return undefined;
  return options.gitAccountOf(repo, { host: at.host, owner: at.owner, name: at.name });
}

/** The option a service takes to know which account its git operations run as. */
export type GitAccountOptions = { gitAccountOf?: GitAccountOf };

/**
 * Runs a git operation against `remoteName` as the account read for it, never prompting. A refusal
 * the app's own sign-in can recover is thrown as `ForgeAuthRequiredError` naming that account.
 */
async function gitAsAccount(
  repo: string,
  remoteName: string,
  args: string[],
  options: GitAccountOptions & {
    knownHosts?: () => readonly KnownForgeHost[];
    fetchTimeoutMs?: number;
  },
): Promise<string> {
  const account = await accountForGit(repo, remoteName, options);
  try {
    return await git(repo, args, {
      timeoutMs: options.fetchTimeoutMs ?? REMOTE_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0", ...accountEnv(account) },
    });
  } catch (caught) {
    const url = await git(repo, ["ls-remote", "--get-url", "--", remoteName]).catch(() => "");
    throw (
      forgeAuthRequired(url, taggedWithAccount(caught, account), options.knownHosts?.() ?? []) ??
      caught
    );
  }
}

/** Fetches one branch as the account read for the remote; only a refusal the sign-in can recover is thrown. */
export async function fetchBranchAsAccount(
  repo: string,
  remoteName: string,
  branch: string,
  options: Parameters<typeof gitAsAccount>[3],
): Promise<void> {
  const args = ["fetch", "--quiet", "--no-tags", remoteName, `refs/heads/${branch}`];
  await gitAsAccount(repo, remoteName, args, options).catch((caught) => {
    if (caught instanceof ForgeAuthRequiredError) throw caught;
  });
}
