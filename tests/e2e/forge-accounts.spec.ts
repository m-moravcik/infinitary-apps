/**
 * Several accounts on one host (docs/forge.md, "Several accounts on one host"):
 * the person's own pick for a repository, and the account the app signs as.
 * @journey-area src/core/forge/
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openDatabase } from "../../src/core/storage/db";
import { scratchDir } from "../helpers/scratchDirs";
import { startGitHubStub } from "./githubStub";
import { type LaunchedApp, launchApp } from "./launch";
import { heroShot } from "./pictures";
import { seedProject } from "./projectSeed";
import { openProject } from "./projects";

const FIRST = { key: "ghp_first_disposable_key", login: "michal", id: 1 };
const SECOND = { key: "ghp_second_disposable_key", login: "acme-bot", id: 2 };

let launched: LaunchedApp | undefined;
let close: (() => Promise<void>) | undefined;

test.afterEach(async () => {
  await close?.();
  close = undefined;
  launched = undefined;
});

/** Two accounts kept on the host, the first as the default, exactly where the app keeps them. */
function seedAccounts(userDataDir: string): void {
  const host = join(userDataDir, "forges", "github.com");
  // e2e-fixture: input -- the second account's folder, as the app's own sign-in store lays it out
  mkdirSync(join(host, "accounts", String(SECOND.id)), { recursive: true, mode: 0o700 });
  // e2e-fixture: input -- the store refuses a forges folder others can read
  chmodSync(join(userDataDir, "forges"), 0o700);
  const record = (who: typeof FIRST) =>
    `${JSON.stringify({ token: who.key, scopes: ["repo"], login: who.login, userId: String(who.id), createdAt: 1 })}\n`;
  // e2e-fixture: input -- the two signed-in accounts the journey starts from
  writeFileSync(join(host, "sign-in.json"), record(FIRST), { mode: 0o600 });
  // e2e-fixture: input -- the second signed-in account
  writeFileSync(join(host, "accounts", String(SECOND.id), "sign-in.json"), record(SECOND), {
    mode: 0o600,
  });
}

test("a repository is signed as the account its owner names, and a saved pick overrides it", async () => {
  const userDataDir = scratchDir("infinitary-forge-accounts-");
  const stub = await startGitHubStub({
    host: "github.com",
    accounts: {
      [FIRST.key]: { login: FIRST.login, id: FIRST.id },
      [SECOND.key]: { login: SECOND.login, id: SECOND.id },
    },
  });
  seedAccounts(userDataDir);
  const db = openDatabase(userDataDir);
  for (const [id, owner, name] of [
    ["repo-dotfiles", "michal", "dotfiles"],
    ["repo-widgets", "acme-bot", "widgets"],
  ] as const) {
    const path = join(userDataDir, name);
    execFileSync("git", ["init", "--initial-branch=main", path], { stdio: "pipe" });
    seedProject(db, {
      id,
      path,
      name,
      setupKind: "clone",
      origin: `https://github.com/${owner}/${name}.git`,
      runsOn: null,
      delivery: "direct-pr",
      rigor: "quick",
      addedAt: 1,
    });
  }
  db.close();
  launched = await launchApp({ withMockProvider: true, userDataDir, env: stub.env });
  close = async () => {
    await launched?.close();
    await stub.close();
  };
  const { page } = launched;

  const view = () => page.evaluate(() => window.infinitary.forges.list());
  await expect
    .poll(async () => (await view()).signIns.map((row) => [row.id, row.login, row.state]))
    .toEqual([
      ["1", "michal", "ok"],
      ["2", "acme-bot", "ok"],
    ]);
  // Without a pick, each repository follows the account named like its owner.
  await expect
    .poll(async () => (await view()).repoAccounts)
    .toEqual({ "repo-dotfiles": "michal", "repo-widgets": "acme-bot" });

  // The person's own pick wins over the owner, and keeps its account by number.
  const settings = await (async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Projects", exact: true }).click();
    return openProject(page, "repo-dotfiles");
  })();
  const pick = settings.locator("[data-forge-account-pick]");
  await expect(pick).toBeVisible();
  await pick.selectOption({ label: SECOND.login });
  const saved = () =>
    page.evaluate(
      async () =>
        (await window.infinitary.repos.list()).find((r) => r.id === "repo-dotfiles")?.forgeAccount,
    );
  await expect.poll(saved).toBe(String(SECOND.id));
  await expect(pick).toHaveValue(String(SECOND.id));
  // Automatic names the account the owner gives, whatever pick is saved.
  expect((await view()).repoAccounts?.["repo-dotfiles"]).toBe(FIRST.login);
  // The release note's hero picture is taken at build time, never on an ordinary run.
  if (process.env.INFINITARY_TASK_EVIDENCE_DIR)
    await heroShot(launched.app, page, {
      region: settings.locator("[data-forge-account-pick]").locator("xpath=ancestor::*[1]"),
      name: "several-accounts-per-host",
    });

  // Back to the automatic choice: the owner's own account serves it again.
  await pick.selectOption({ value: "" });
  await expect.poll(saved).toBeFalsy();
  expect((await view()).repoAccounts?.["repo-dotfiles"]).toBe(FIRST.login);
});
