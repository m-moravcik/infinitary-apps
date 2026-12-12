import { forgeOf, type KnownForgeHost } from "@shared/forge";
import type { ForgeAccountRef } from "./forgeAuth";
import { git } from "./git";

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
export async function accountOfRemote(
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
