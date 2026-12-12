import { type ForgesView, forgeSignInViewSchema, forgesViewSchema } from "@shared/forges";
import { expect, it } from "vitest";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// Several accounts on one host (docs/forge.md, "Several accounts on one host";
// `forge-accounts`): a view from before reads a sign-in strictly, so it is never answered or
// pushed another account's row, a row's `id` or the repositories' accounts.
it("leaves the extra accounts, each row's id and the repositories' accounts out for a view without the change", async () => {
  const view: ForgesView = {
    signIns: [
      {
        host: "github.com",
        name: "GitHub",
        login: "octo-home",
        id: "4821",
        state: "ok",
        projects: 2,
        since: 1_000,
      },
      {
        host: "github.com",
        name: "GitHub",
        login: "octo-work",
        id: "9034",
        account: "9034",
        state: "ok",
        projects: 0,
        since: 2_000,
      },
    ],
    repoAccounts: { "repo-a": "octo-work" },
    hosts: [{ host: "github.com", name: "GitHub" }],
    flow: null,
    ended: null,
  };
  const at = await home({
    dispatch: (async (channel) => {
      if (channel === "inf:forges:list") return view;
      throw new Error("Unexpected request");
    }) as CoreDispatch,
  });
  const grant = await at.join();
  const older = await connectClient(grant, { changes: [] });
  const current = await connectClient(grant, { changes: ["forge-accounts"] });
  const olderView = forgesViewSchema.strict().extend({
    signIns: forgeSignInViewSchema.omit({ id: true, account: true }).strict().array(),
  });
  const { id: _id, ...defaultRow } = view.signIns[0] as ForgesView["signIns"][number];
  const { repoAccounts: _accounts, ...rest } = view;

  expect(olderView.parse(await older.invoke("inf:forges:list", []))).toEqual({
    ...rest,
    signIns: [defaultRow],
  });
  at.events.emit("inf:forges", view);
  const pushed = await older.push((push) => push.channel === "inf:forges");
  expect(olderView.parse(pushed.payload)).toEqual({ ...rest, signIns: [defaultRow] });
  expect(await current.invoke("inf:forges:list", [])).toEqual(view);
  await older.close();
  await current.close();
});
