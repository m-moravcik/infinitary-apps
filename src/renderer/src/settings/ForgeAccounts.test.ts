import { expect, it } from "vitest";
import { cliRepairOrder, repairWayOf } from "./ForgeAccounts";

// INA-3: Sign in again on an account repairs it by the flow it was made with, never by a flow its
// host has no answer to (a GitHub CLI account sent to a code flow on a server of one's own).
it("repairs a GitHub CLI account through GitHub CLI wherever its host is", () => {
  const server = { addable: false, server: true, githubCli: true };
  expect(repairWayOf({ way: "cli" }, server)).toBe("cli");
  expect(repairWayOf({ way: "cli" }, { ...server, githubCli: false })).toBeUndefined();
  expect(repairWayOf({ way: "cli" }, { addable: true, server: true, githubCli: true })).toBe("cli");
});

it("repairs a keyed account by the host's code or by a key made there", () => {
  expect(repairWayOf({}, { addable: true, server: true, githubCli: false })).toBe("code");
  expect(repairWayOf({}, { addable: false, server: true, githubCli: false })).toBe("key");
  expect(repairWayOf({}, { addable: false, server: false, githubCli: true })).toBeUndefined();
});

// INA-3: the repair order names the person by number, so a default switched or a login reassigned
// since the row was drawn cannot make it add or replace someone else.
it("orders a GitHub CLI repair for the row's person by number", () => {
  expect(cliRepairOrder("github.com", { login: "alice", id: "100", account: undefined })).toEqual({
    kind: "add-cli",
    host: "github.com",
    user: "alice",
    account: "#100",
  });
  expect(cliRepairOrder("github.com", { login: null, account: "legacy" })).toEqual({
    kind: "add-cli",
    host: "github.com",
    account: "legacy",
  });
});
