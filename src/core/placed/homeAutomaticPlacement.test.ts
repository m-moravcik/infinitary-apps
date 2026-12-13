/**
 * The home's wiring of Automatic placement (`startHomeAutomaticPlacement`) to the sign-ins:
 * a credential the forge wiring announces reaches the placement it built (INA-6 review, #585).
 */

import { describe, expect, it, vi } from "vitest";
import { startHomeAutomaticPlacement } from "./homeAutomaticPlacement";

describe("the home's Automatic placement", () => {
  it("is told, through the forge wiring's announcement, which host and account's credential changed", () => {
    let announce: ((host: string, accountId?: string) => void) | undefined;
    const placement = startHomeAutomaticPlacement({
      homeDevices: {
        computerResourceFeed: { onSample: () => () => {} },
        work: { onWorkDevice: () => () => {} },
        pairing: { list: () => [] },
      },
      tasks: {},
      slots: {},
      homeRouting: {},
      onCredentialsChanged: (changed: (host: string, accountId?: string) => void) => {
        announce = changed;
      },
      decisions: {},
      knowledge: {},
    } as unknown as Parameters<typeof startHomeAutomaticPlacement>[0]);
    const changed = vi.spyOn(placement, "credentialsChanged");
    expect(announce).toBeDefined();
    announce?.("code.example.test", "2");
    expect(changed).toHaveBeenCalledWith("code.example.test", "2");
    placement.dispose();
  });
});
