import { expect, it } from "vitest";
import { z } from "zod";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { IntegrationActionSpec, IntegrationConnection } from "./binding";
import { reconcileRows, replaceCommand } from "./connectionRows";
import { IntegrationSettingsStore } from "./store";
import { actionSignature } from "./yeses";

it("keeps the original grant off a replacement across recovery, as required for an in-place MCP edit", () => {
  const key = "NOTES_KEY={secret:studio-notes-key}";
  const program = "./notes-mcp";
  const args = 'stdio "Studio notes.json"';
  const runs = `${key} ${program} ${args}`;
  const read: IntegrationActionSpec = {
    name: "list_notes",
    label: "List notes",
    description: "List saved notes.",
    effect: "reads",
    input: z.strictObject({}),
  };
  const connection: IntegrationConnection = {
    id: "mcp-studio-notes",
    name: "Studio notes",
    account: null,
    health: "ok",
    runs,
    canEditRuns: true,
    actions: [read],
  };
  let seed = 8100;
  for (let round = 0; round < 4; round++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const copy = seed.toString(36);
    for (const replacement of [
      `${key} ./archive/notes-mcp-${copy} ${args}`,
      `${key} ${program} stdio "Archive ${copy}/Studio notes.json"`,
      `${key} ${program} ${args} --collection ${copy}`,
      `NOTES_KEY={secret:studio-notes-${copy}} ${program} ${args}`,
      `${key} ARCHIVE_KEY={secret:archive-${copy}} ${program} ${args}`,
    ]) {
      const root = scratchDir("mcp-command-grant-");
      const store = new IntegrationSettingsStore(root);
      const original = { connection, ref: "" };
      reconcileRows(store, [original]);
      store.writeApprovals({ [original.ref]: { [read.name]: actionSignature(read) } });
      const rotated = replaceCommand(store, original, () => {});

      const restarted = new IntegrationSettingsStore(root);
      const row = { connection: { ...connection, runs: replacement }, ref: "" };
      reconcileRows(restarted, [row]);
      expect(restarted.approvals()[row.ref]?.[read.name], replacement).toBeUndefined();
      expect(row.ref, replacement).toBe(rotated);
    }
  }
});

// The review's finding on per-account connections (#585): a renamed login is the same person, so
// the connection and its reference stay; another person on the same id is another connection.
it("keeps a connection's reference when its account's login is renamed, and not for another person", () => {
  const store = new IntegrationSettingsStore(scratchDir("connection-identity-"));
  const row = (account: string, identity: string) => ({
    connection: { id: "github", account, identity, health: "ok" as const, actions: [] },
    ref: "",
  });
  const first = row("alice", "100");
  reconcileRows(store, [first]);
  const renamed = row("alice-works", "100");
  reconcileRows(store, [renamed]);
  expect(renamed.ref).toBe(first.ref);
  const other = row("alice-works", "200");
  reconcileRows(store, [other]);
  expect(other.ref).not.toBe(first.ref);
});
