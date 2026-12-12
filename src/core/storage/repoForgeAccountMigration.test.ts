import { describe, expect, it } from "vitest";
import { columnNames, tmpUserData } from "../../../tests/helpers/migrations";
import { RepoRegistry } from "../workspace/repoRegistry";
import { DATABASE_VERSION, openDatabase } from "./db";

/**
 * INA-3's approved plan (#585): a profile saved by the release before
 * several accounts per host gains `repos.forge_account` on upgrade. Shipped
 * migration numbers never move, so a profile that already ran every one
 * of them still gets the column from the one appended after them.
 */
describe("repos.forge_account on an upgraded profile", () => {
  it("adds the column to a profile that ran every earlier migration, and the registry reads it", () => {
    const dir = tmpUserData();
    const before = openDatabase(dir, DATABASE_VERSION - 1);
    expect(columnNames(before, "repos")).not.toContain("forge_account");
    before.close();

    const after = openDatabase(dir);
    expect(columnNames(after, "repos")).toContain("forge_account");
    expect(new RepoRegistry(after, dir).list()).toEqual([]);
    after.close();
  });
});
