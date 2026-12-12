import type { ForgeSignInView } from "@shared/forges";
import * as m from "@shared/i18n/messages.generated";
import { useState } from "react";
import { Badge, Button } from "../design";
import { CommitIdentity } from "./CommitIdentity";

/**
 * The accounts on a host beside its first (default) one, as rows under the
 * host's row: who each is, a way to make it the default or sign it out, and
 * a way to add another (docs/forge.md, "Several accounts on one host").
 */
export function ForgeAccounts({
  host,
  accounts,
  githubCli,
  addable,
}: {
  host: string;
  /** Every row of the host, the default first. */
  accounts: ForgeSignInView[];
  githubCli: boolean;
  /** The host signs in with a code (github.com); other hosts add an account with a key. */
  addable: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState<string[] | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch {
      // The host's own row says what the sign-in could not do.
    } finally {
      setBusy(false);
    }
  };
  const addWithCli = () =>
    run(async () => {
      const found = await window.infinitary.forges.account({ kind: "cli-users", host });
      if ("users" in found && found.users.length > 1) setUsers(found.users);
      else await window.infinitary.forges.account({ kind: "add-cli", host });
    });
  return (
    <div className="fm-connect-aside fm-forges-aside" data-forge-accounts={host}>
      {accounts.length > 1 && (
        <ul className="fm-forges-accounts" aria-label={m.settingsIntegrationsAddAccount()}>
          {accounts.map((row, index) => (
            <li key={row.account ?? "default"} data-forge-account={row.account ?? ""}>
              <span className="fm-forges-name">{row.login ?? row.account ?? row.name}</span>{" "}
              {index === 0 ? (
                <Badge tone="outline">{m.settingsIntegrationsDefaultAccount()}</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      window.infinitary.forges.account({
                        kind: "make-default",
                        host,
                        account: row.account ?? "",
                      }),
                    )
                  }
                >
                  {m.settingsIntegrationsMakeDefault()}
                </Button>
              )}
              {index > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      window.infinitary.forges.account({
                        kind: "sign-out",
                        host,
                        ...(row.account ? { account: row.account } : {}),
                      }),
                    )
                  }
                >
                  {m.settingsForgeSignOut()}
                </Button>
              )}
              {row.account && (
                <CommitIdentity
                  key={`${row.account}:${row.identityRevision}:${JSON.stringify(row.commitIdentity)}`}
                  connection={row}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="fm-forges-aside-actions">
        {addable && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void run(() => window.infinitary.forges.account({ kind: "add-code", host }))
            }
          >
            {m.settingsIntegrationsAddAccount()}
          </Button>
        )}
        {githubCli && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void addWithCli()}>
            {m.settingsIntegrationsAddAccount()} {m.settingsIntegrationsThroughCli()}
          </Button>
        )}
      </div>
      {users && (
        <div role="group" className="fm-forges-aside-actions" data-forge-cli-users={host}>
          {users.map((user) => (
            <Button
              key={user}
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setUsers(null);
                  await window.infinitary.forges.account({ kind: "add-cli", host, user });
                })
              }
            >
              {user}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
