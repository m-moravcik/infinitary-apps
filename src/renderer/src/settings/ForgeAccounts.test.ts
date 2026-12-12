import { expect, it } from "vitest";
import { repairWayOf } from "./ForgeAccounts";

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
