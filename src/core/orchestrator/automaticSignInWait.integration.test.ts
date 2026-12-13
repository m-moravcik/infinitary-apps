import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { HERE } from "@shared/deviceNames";
import { deviceForgeGateRef } from "@shared/deviceSetup";
import type { DeviceView } from "@shared/devices";
import { forgeSignInCardId } from "@shared/forges";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { AUTOMATIC_COMPUTER, PLACEMENT_FACTS_ORDER } from "@shared/placement";
import {
  RESOURCE_ORDER,
  RESOURCE_READ_TIMEOUT_MS,
  type ResourceObservation,
} from "@shared/resources";
import type { ComputerSignIns } from "@shared/signIns";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import {
  type LoadClock,
  requestDeadlinesOnLoadClock,
  unitLoadClock,
} from "../../../tests/helpers/budgets";
import { fakeCrewmate, intentOf, setup } from "../../../tests/helpers/crewHarness";
import { tickedLoadClock } from "../../../tests/helpers/loadClock";
import {
  orderPolicyOnlyRoute,
  preparePolicyOnlyRoute,
} from "../../../tests/helpers/policyOnlyRouting";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ForgeSignInStore } from "../forge";
import { captureLoginPath, configureGitSignIn } from "../hostEnv";
import { AutomaticPlacement } from "../placed/automaticPlacement";
import { ComputerResourceFeed } from "../placed/computerResourceFeed";
import { ComputerResources } from "../placed/computerResources";
import type { CrewMachines } from "../placed/crewMachines";
import { readPlacementFacts } from "../placed/placementFacts";
import type { WorkDevices } from "../placed/workDevices";
import { thisDeviceSystem } from "../platform";
import type { RoutePreview, Router } from "../routing/router";
import type { ForgeAccountRef } from "../workspace/forgeAuth";

vi.setConfig({ testTimeout: 30_000 });
// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * INF-9012, from a user's report: on a fresh install with no GitHub sign-in,
 * a task for a private GitHub project on Automatic, a new project's default,
 * waited with "Waiting for a computer that can take this task. This
 * computer: project access could not be checked." and no card, until the
 * first mate was asked. Automatic reads project access with `git ls-remote`,
 * which GitHub refuses for want of a sign-in, and read that refusal as
 * unknown; only a start's own fetch, which Automatic never reached, held the
 * task on the sign-in and raised its card.
 *
 * Real git asks a local HTTPS host that refuses an anonymous read the way
 * GitHub does, a 401 with a Basic challenge, through the app's own helper
 * with no sign-in on file. The host is 127.0.0.1, known as a GitHub server
 * on the person's own network, standing where github.com stands.
 */

const ASKPASS = join(__dirname, "../../../resources/git-askpass");
const HOST = "127.0.0.1";

let tls: { key: string; cert: string };
let server: Server | undefined;
let nativeDeadlines: (() => void) | undefined;
/** The account each of this computer's own project-access reads ran as. */
const readAs: (ForgeAccountRef | undefined)[] = [];
/** The token each request to the stand-in host carried: who git said it was. */
const credentials: string[] = [];

beforeAll(async () => {
  const dir = scratchDir("infinitary-signin-wait-tls-");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-days",
      "1",
      "-subj",
      `/CN=${HOST}`,
    ],
    { stdio: "ignore" },
  );
  tls = {
    key: readFileSync(join(dir, "key.pem"), "utf8"),
    cert: readFileSync(join(dir, "cert.pem"), "utf8"),
  };
  // The app asks the login shell once at startup, never during a start.
  await captureLoginPath();
});

afterEach(async () => {
  readAs.length = 0;
  credentials.length = 0;
  nativeDeadlines?.();
  nativeDeadlines = undefined;
  configureGitSignIn(undefined);
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/**
 * A GitHub server that asks every reader to sign in, as GitHub asks of a
 * private repository, answering its first reader only after `firstAnswerMs`.
 */
async function signInHost(firstAnswerMs = 0): Promise<number> {
  let asked = 0;
  server = createServer(tls, (req, res) => {
    const auth = req.headers.authorization;
    if (auth)
      credentials.push(
        Buffer.from(auth.replace(/^Basic /, ""), "base64")
          .toString("utf8")
          .split(":")[1] ?? "",
      );
    const refuse = () => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
      res.end();
    };
    if (asked++ === 0 && firstAnswerMs > 0) setTimeout(refuse, firstAnswerMs);
    else refuse();
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, HOST, () => resolve()));
  return (listening.address() as AddressInfo).port;
}

function reading(sequence: number): ResourceObservation {
  return {
    epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
    sequence,
    status: "sampled",
    sampleMs: 250,
    cpu: { logicalCpus: 10, idleFraction: 0.77 },
    memory: {
      totalBytes: 24 * 1024 ** 3,
      freeBytes: 8 * 1024 ** 3,
      purgeableBytes: 0,
      fileBackedBytes: 0,
    },
  };
}

const opus: RoutePreview = {
  result: {
    choice: { provider: "anthropic-claude", id: "claude-opus-5-5" },
    bucket: "high",
    rule: "R1a",
  },
  reasons: [],
  preferenceRank: 0,
  requiresReasoningWait: false,
};

function ledgerDir(origin: string): string {
  const dir = scratchDir("infinitary-signin-wait-ledger-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Lab",
        GIT_AUTHOR_EMAIL: "lab@localhost",
        GIT_COMMITTER_NAME: "Lab",
        GIT_COMMITTER_EMAIL: "lab@localhost",
      },
    });
  git("init", "--initial-branch=main");
  git("commit", "--allow-empty", "-m", "start");
  git("remote", "add", "origin", origin);
  return dir;
}

/** The Mac mini, paired to run work. */
const macMini: DeviceView = {
  id: "mac-mini",
  kind: "work",
  name: "Mac mini",
  pairedAt: Date.parse("2026-10-01T09:00:00Z"),
};

/** The Mac mini's own sign-ins, as it lists them for its home: Claude, serving Opus there. */
const signedInThere: ComputerSignIns = {
  providers: [],
  accounts: [
    {
      id: "acct_claude_there",
      providerId: "anthropic-claude",
      kind: "subscription_oauth",
      label: "Claude",
      enabled: true,
      connected: true,
      pinned: false,
      createdAt: Date.parse("2026-10-01T09:05:00Z"),
    },
  ],
  quota: null,
  served: [
    {
      accountId: "acct_claude_there",
      models: [{ provider: "anthropic-claude", id: "claude-opus-5-5" }],
    },
  ],
};

/**
 * Commissions a task for a project on Automatic whose origin is the local
 * host asking for a sign-in, with no sign-in on file, and lets it settle.
 * With `paired`, the Mac mini runs work too: it runs the system the project
 * declares, which this computer does not, and answers that the host refused
 * its own read for want of its own sign-in.
 *
 * The placement read's own limits count on `clock`, this worker's load clock
 * unless a case gives its own, as a request to a stand-in server does
 * (docs/test-cohorts.md, "Budgets"); `firstAnswerMs` is how long the host
 * takes to answer the read.
 */
async function commission(
  paired: boolean,
  {
    clock = unitLoadClock(),
    firstAnswerMs = 0,
    account,
    duringFirstRead,
    duringPrepare,
    accepts,
  }: {
    clock?: LoadClock;
    firstAnswerMs?: number;
    /** The account the project's copy runs as, read each time the selection is asked. */
    account?: () => ForgeAccountRef;
    /** Runs while this computer's first read is in flight, after it took its account. */
    duringFirstRead?: (placement: AutomaticPlacement) => void;
    /** Runs once, while the start waits its turn in the routing order after its reads. */
    duringPrepare?: () => void;
    /** Whether the host takes the credential a read presents: the n-th read, as which account. */
    accepts?: (read: number, account: ForgeAccountRef | undefined) => boolean;
  } = {},
) {
  nativeDeadlines = requestDeadlinesOnLoadClock(clock);
  const port = await signInHost(firstAnswerMs);
  const origin = `https://${HOST}:${port}/acme/ledger.git`;
  const home = scratchDir("infinitary-signin-wait-home-");
  // git reads none of this computer's own settings, and trusts the stand-in host's certificate.
  vi.stubEnv("HOME", home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_SSL_NO_VERIFY", "1");
  // A fresh install: the app's helper, and no sign-in on file for the host.
  const signInDir = scratchDir("infinitary-signin-wait-forges-");
  if (account) {
    // Two people on the host; the owner "acme" is neither, so only the account the read is told it runs as can pick one.
    const store = new ForgeSignInStore(signInDir);
    store.write(HOST, {
      token: "gho_default",
      scopes: [],
      login: "michal",
      userId: "1",
      createdAt: 1,
    });
    store.write(
      HOST,
      { token: "gho_second", scopes: [], login: "acme-bot", userId: "2", createdAt: 2 },
      "2",
    );
  }
  configureGitSignIn({
    askpass: ASKPASS,
    signInDir,
    hosts: () => [`${HOST}:${port}`],
    ...(account ? { pathHosts: () => [`${HOST}:${port}`] } : {}),
  });
  const here = thisDeviceSystem().system;
  const there = here === "linux" ? "macos" : "linux";
  let placement: AutomaticPlacement | undefined;
  const ctx = setup(fakeCrewmate(), {
    realWorkspace: true,
    automatic: {
      choose: (...args: Parameters<AutomaticPlacement["choose"]>) =>
        (placement as AutomaticPlacement).choose(...args),
    },
    ...(paired
      ? {
          machines: {
            computers: () => [],
            nameOf: () => macMini.name,
            placeOf: () => ({ label: macMini.name, where: "on Mac mini", who: macMini.name }),
          } as unknown as CrewMachines,
        }
      : {}),
  });
  let sequence = 0;
  // The Mac mini's answer as its own read gives it: the host refused its
  // ls-remote for want of the Mac mini's own sign-in there.
  const answerThere = {
    system: there,
    chip: thisDeviceSystem().chip,
    physicalComputerId: "b".repeat(64),
    tools: { git: "available" },
    projectAccess: "unavailable",
    projectSignIn: HOST,
    signIns: signedInThere,
  };
  const work = {
    onWorkDevice: () => () => {},
    inReach: (id: string) => paired && id === macMini.id,
    version: () => (paired ? { contract: PROTOCOL_VERSION } : undefined),
    ask: async (id: string, order: string) => {
      if (!paired || id !== macMini.id) throw new Error(`${id} is not paired.`);
      if (order === RESOURCE_ORDER) return reading(++sequence);
      if (order === PLACEMENT_FACTS_ORDER) return answerThere;
      throw new Error(`The Mac mini takes no ${order} here.`);
    },
  } as unknown as WorkDevices;
  const resources = new ComputerResources({
    local: { read: async () => reading(++sequence) },
    work,
  });
  const feed = new ComputerResourceFeed({
    resources,
    computers: () => [
      { computerId: null, label: HERE.This },
      ...(paired ? [{ computerId: macMini.id, label: macMini.name }] : []),
    ],
    onComputers: () => () => {},
    onContact: () => () => {},
    emit: () => {},
  });
  placement = new AutomaticPlacement({
    selectors: () => computerSelectors(() => null),
    tasks: ctx.tasks,
    resources: feed,
    work,
    devices: () => (paired ? [macMini] : []),
    router: {
      prepare: (...args: Parameters<typeof preparePolicyOnlyRoute>) => {
        const once = duringPrepare;
        duringPrepare = undefined;
        once?.();
        return preparePolicyOnlyRoute(...args);
      },
      inOrder: orderPolicyOnlyRoute,
      preview: () => opus,
      commit: (_taskId: string, preview: RoutePreview) => preview.result,
    } as unknown as Router,
    repo: (id) => ctx.repos.get(id),
    catalog: () => [],
    running: () => false,
    home: () => thisDeviceSystem(),
    forgeSignIns: () => [],
    knownForgeHosts: () => [{ host: HOST, kind: "github" }],
    ...(account
      ? {
          gitAccountOf: () => account(),
          localFacts: async (request, cwd, options) => {
            readAs.push(options?.account);
            const read = readAs.length;
            if (read === 1) duringFirstRead?.(placement as AutomaticPlacement);
            const facts = await readPlacementFacts(request, cwd, options);
            // The stand-in host refuses every credential; an accepted read is that same answer with the project reachable.
            if (!accepts?.(read, options?.account)) return facts;
            const { projectSignIn: _refused, ...rest } = facts;
            return { ...rest, projectAccess: "available" };
          },
        }
      : {}),
  });
  try {
    const { repo } = await ctx.repos.setup({
      kind: "adopt",
      path: ledgerDir(origin),
      name: "ledger",
    });
    expect(ctx.repos.get(repo.id)?.runsOn).toBe(AUTOMATIC_COMPUTER);
    if (paired) ctx.repos.configure(repo.id, { placementRequirements: { systems: [there] } });
    const { taskId, started } = await ctx.supervisor.intake.commission({
      title: "Fix the ledger footer",
      intent: intentOf("fix the ledger footer"),
      repoId: repo.id,
    });
    await started;
    const dispose = () => {
      placement.dispose();
      feed.dispose();
    };
    return { ...ctx, taskId, dispose };
  } catch (caught) {
    placement.dispose();
    feed.dispose();
    throw caught;
  }
}

describe("an Automatic task for a project whose host asks for a sign-in this computer lacks", () => {
  it("waits on that sign-in and raises its card at once", async () => {
    const { tasks, cards, taskId, dispose } = await commission(false);
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: `forge-sign-in:${HOST}`,
        }),
      );
      expect(tasks.get(taskId)?.status).toBe("open");
      await vi.waitFor(() =>
        expect(cards().map((card) => card.id)).toContain(forgeSignInCardId(HOST)),
      );
      // Held on the sign-in, the ready sweep no longer compares it again.
      expect(tasks.graph.listReady().map((ready) => ready.id)).not.toContain(taskId);
    } finally {
      dispose();
    }
  });

  /**
   * INF-9188: on a Mac loaded by other runs, the case above failed 5 times
   * in 115. The read's git ran past Automatic's 5 s limit on the wall clock,
   * project access read unknown, and no sign-in wait came. Here other work
   * holds the run through the whole read: its clock counts none of it, and
   * the host answers only after that limit has passed on the wall clock.
   */
  it("waits on that sign-in when the run is held past the read's own limit", async () => {
    // Never ticked: a clock that counts at most two ticks of any wait.
    const held = tickedLoadClock(
      () => performance.now(),
      () => 1,
    );
    // Past the read's limit, and well inside the age its facts may have when
    // the start commits to a computer (`PLACEMENT_FACT_MAX_AGE_MS`), which
    // the wall clock still counts.
    const firstAnswerMs = RESOURCE_READ_TIMEOUT_MS + 500;
    const { tasks, cards, taskId, dispose } = await commission(false, {
      clock: held,
      firstAnswerMs,
    });
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: `forge-sign-in:${HOST}`,
        }),
      );
      await vi.waitFor(() =>
        expect(cards().map((card) => card.id)).toContain(forgeSignInCardId(HOST)),
      );
    } finally {
      dispose();
    }
  });

  /**
   * The project is picked onto the host's second account, which is not the owner's login and not the
   * default: this computer's own read runs git as that account, so the server hears that person, and
   * its refusal holds the task behind that account's gate and card, never the host's.
   */
  it("reads and holds a start refused for the picked one of several accounts as that account alone", async () => {
    const pick = { id: "2", login: "acme-bot" };
    const { tasks, cards, taskId, dispose } = await commission(false, { account: () => pick });
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: `forge-sign-in:${HOST}:2`,
        }),
      );
      expect(readAs).toContainEqual(pick);
      expect(credentials).toContain("gho_second");
      expect(credentials).not.toContain("gho_default");
      await vi.waitFor(() =>
        expect(cards().map((card) => card.id)).toContain(forgeSignInCardId(HOST, "account-2")),
      );
      expect(cards().map((card) => card.id)).not.toContain(forgeSignInCardId(HOST));
    } finally {
      dispose();
    }
  });

  /**
   * The pick moves from the first account to the second while the first account's read is still
   * in flight: its refusal speaks for the first account only, so it holds nothing; the task is read
   * again as the second account and waits behind that account's gate.
   */
  it("reads again under a pick changed during the read and never holds behind the superseded account", async () => {
    let current = { id: "1", login: "michal" };
    const { tasks, taskId, dispose } = await commission(false, {
      account: () => current,
      duringFirstRead: () => {
        current = { id: "2", login: "acme-bot" };
      },
    });
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: `forge-sign-in:${HOST}:2`,
        }),
      );
      expect(readAs.map((read) => read?.id)).toEqual(["1", "2"]);
      expect(tasks.get(taskId)?.gate?.ref).not.toBe(`forge-sign-in:${HOST}:1`);
    } finally {
      dispose();
    }
  });

  /**
   * The scheduler's half of a same-account repair, with the repair announced to it directly and
   * the host's acceptance simulated (the stand-in refuses every key; the wiring from the real
   * repair is `homeForges.test.ts`): a read in flight when its account's credential changes holds
   * nothing, and the task is read again and started.
   */
  it("reads again after the same account's credential change announced during the read and starts the task", async () => {
    const pick = { id: "2", login: "acme-bot" };
    const { tasks, taskId, dispose } = await commission(false, {
      account: () => pick,
      duringFirstRead: (placement) => placement.credentialsChanged(HOST, "2"),
      accepts: (read) => read >= 2,
    });
    try {
      await vi.waitFor(() => expect(readAs.map((read) => read?.id)).toEqual(["2", "2"]));
      await vi.waitFor(() => expect(tasks.get(taskId)?.status).toBe("active"));
      expect(tasks.get(taskId)?.gate).toBeNull();
    } finally {
      dispose();
    }
  });

  /** A renewal of another host's account, or another account here, leaves a current read and its refusal standing. */
  it("keeps a read and its hold when a credential changes on another host or for another account", async () => {
    const pick = { id: "2", login: "acme-bot" };
    const { tasks, taskId, dispose } = await commission(false, {
      account: () => pick,
      duringFirstRead: (placement) => {
        placement.credentialsChanged("other.example.test", "2");
        placement.credentialsChanged(HOST, "1");
      },
    });
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: `forge-sign-in:${HOST}:2`,
        }),
      );
      expect(readAs.map((read) => read?.id)).toEqual(["2"]);
    } finally {
      dispose();
    }
  });

  /**
   * The pick moves while the start waits in the routing order, after its reads: the home is read
   * again as the account now picked, never set aside as unknown for a computer that was not checked.
   */
  it("reads again under a pick changed while the start waits in the routing order", async () => {
    let current = { id: "1", login: "michal" };
    const { tasks, taskId, dispose } = await commission(false, {
      account: () => current,
      duringPrepare: () => {
        current = { id: "2", login: "acme-bot" };
      },
      accepts: (_read, account) => account?.id === "2",
    });
    try {
      await vi.waitFor(() => expect(readAs.map((read) => read?.id)).toEqual(["1", "2"]));
      await vi.waitFor(() => expect(tasks.get(taskId)?.status).toBe("active"));
      expect(tasks.get(taskId)?.gate).toBeNull();
    } finally {
      dispose();
    }
  });

  it("waits on the paired computer's own sign-in when only that computer runs the project's system", async () => {
    const { tasks, cards, taskId, dispose } = await commission(true);
    try {
      await vi.waitFor(() =>
        expect(tasks.get(taskId)?.gate).toMatchObject({
          kind: "captain",
          ref: deviceForgeGateRef(HOST, macMini.id),
        }),
      );
      expect(tasks.get(taskId)?.status).toBe("open");
      await vi.waitFor(() =>
        expect(cards().map((card) => card.id)).toContain(forgeSignInCardId(HOST, macMini.id)),
      );
      // Never this computer's own card: the Mac mini signs in for itself.
      expect(cards().map((card) => card.id)).not.toContain(forgeSignInCardId(HOST));
    } finally {
      dispose();
    }
  });
});
