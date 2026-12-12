import {
  accountOrderKey,
  FORGE_ACCOUNT_ITEM,
  FORGE_SECTION_WORDS,
  type ForgeSignInView,
} from "@shared/forges";
import * as m from "@shared/i18n/messages.generated";
import { useEffect, useRef, useState } from "react";
import { useShellStore } from "../app/store";
import { Badge, Button } from "../design";
import { focusWithRing } from "../design/focus";
import { CommitIdentity } from "./CommitIdentity";
import { forgeRowView, KeyAside } from "./ForgeSection";

/**
 * How an account signs in again, by the flow it was made with: a GitHub CLI account has no code or
 * key flow, github.com takes a code, and a server of one's own takes a key made there.
 * Undefined where this computer offers none.
 */
export function repairWayOf(
  row: Pick<ForgeSignInView, "way">,
  host: { addable: boolean; server: boolean; githubCli: boolean },
): "cli" | "code" | "key" | undefined {
  if (row.way === "cli") return host.githubCli ? "cli" : undefined;
  if (host.addable) return "code";
  return host.server ? "key" : undefined;
}

/** The order that repairs a GitHub CLI account: as that person by their number, never as whoever GitHub CLI has active. */
export function cliRepairOrder(
  host: string,
  row: Pick<ForgeSignInView, "login" | "id" | "account">,
) {
  return {
    kind: "add-cli" as const,
    host,
    ...(row.login ? { user: row.login } : {}),
    account: accountOrderKey(row),
  };
}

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
  onSignIn,
}: {
  host: string;
  /** Every row of the host, the default first. */
  accounts: ForgeSignInView[];
  githubCli: boolean;
  /** The host signs in with a code (github.com); other hosts add an account with a key made there. */
  addable: boolean;
  /** Told of each sign-in the row starts, so the flow's New code and Try again restart this one. */
  onSignIn?: (start: () => Promise<unknown>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [keying, setKeying] = useState(false);
  const [keyingAgain, setKeyingAgain] = useState<string | undefined>();
  const server = accounts[0]?.server;
  const repairWay = (row: ForgeSignInView) =>
    repairWayOf(row, { addable, server: !!server, githubCli });
  // A card for one account lands on that person's row, where signing in again is offered even
  // while the host's own answer is healthy: git can refuse a credential the host's API accepts.
  const landed = useShellStore((s) =>
    s.settingsItem?.section === "integrations" &&
    s.settingsItem.item.startsWith(`${FORGE_ACCOUNT_ITEM}${host}:`)
      ? s.settingsItem.item.slice(`${FORGE_ACCOUNT_ITEM}${host}:`.length)
      : null,
  );
  const [repair, setRepair] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (landed === null || !accounts.some((row) => row.id === landed)) return;
    useShellStore.getState().clearSettingsItem();
    setRepair(landed);
  }, [landed, accounts]);
  useEffect(() => {
    if (repair === null) return;
    const row = list.current?.querySelector<HTMLElement>(`li[data-forge-account-id="${repair}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
    const again = row?.querySelector<HTMLElement>("[data-forge-account-sign-in-again]");
    if (again) focusWithRing(again);
  }, [repair]);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(null);
    try {
      const answer = await action();
      if (typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === false)
        setProblem(FORGE_SECTION_WORDS.keyFailed);
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  const startSignIn = (start: () => Promise<unknown>) => {
    onSignIn?.(start);
    void run(start);
  };
  const addWithCli = () =>
    run(async () => {
      const found = await window.infinitary.forges.account({ kind: "cli-users", host });
      if ("users" in found && found.users.length > 1) setUsers(found.users);
      else await window.infinitary.forges.account({ kind: "add-cli", host });
    });
  return (
    <div className="fm-connect-aside fm-forges-aside" data-forge-accounts={host}>
      {(accounts.length > 1 || repair !== null) && (
        <ul
          ref={list}
          className="fm-forges-accounts"
          aria-label={m.settingsIntegrationsAddAccount()}
        >
          {accounts.map((row, index) => (
            <li
              key={row.account ?? "default"}
              data-forge-account={row.account ?? ""}
              data-forge-account-id={row.id ?? ""}
            >
              <span className="fm-forges-name">{row.login ?? row.account ?? row.name}</span>{" "}
              <span className="fm-forges-sub" data-forge-account-state={row.state}>
                {forgeRowView(row).label}
              </span>{" "}
              {(forgeRowView(row).reauth || (row.id !== undefined && row.id === repair)) &&
                repairWay(row) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-forge-account-sign-in-again=""
                    disabled={busy}
                    onClick={() => {
                      const way = repairWay(row);
                      if (way === "cli")
                        return startSignIn(() =>
                          window.infinitary.forges.account(cliRepairOrder(host, row)),
                        );
                      if (way === "key") return setKeyingAgain(accountOrderKey(row));
                      startSignIn(() =>
                        window.infinitary.forges.account({
                          kind: "add-code",
                          host,
                          account: accountOrderKey(row),
                        }),
                      );
                    }}
                  >
                    {m.settingsIntegrationsSignInAgain()}
                  </Button>
                )}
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
              startSignIn(() => window.infinitary.forges.account({ kind: "add-code", host }))
            }
          >
            {m.settingsIntegrationsAddAccount()}
          </Button>
        )}
        {!addable && server && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || keying}
            onClick={() => setKeying(true)}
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
      {keying && server && (
        <KeyAside
          form={{ host, server }}
          githubCli={false}
          addAccount
          onDone={() => setKeying(false)}
          onCancel={() => setKeying(false)}
        />
      )}
      {keyingAgain !== undefined && server && (
        <KeyAside
          form={{ host, server }}
          githubCli={false}
          again={keyingAgain}
          onDone={() => setKeyingAgain(undefined)}
          onCancel={() => setKeyingAgain(undefined)}
        />
      )}
      {problem && (
        <p role="alert" data-forge-account-problem="">
          {problem}
        </p>
      )}
      {users && (
        <div className="fm-forges-aside-actions" data-forge-cli-users={host}>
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
