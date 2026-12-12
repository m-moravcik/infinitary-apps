import { readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { initAttachmentsDir } from "../../src/core/attachments";
import { removeScratchDirs, scratchDir } from "./scratchDirs";

const watchedNames = () => {
  try {
    return readdirSync(tmpdir()).filter((name) => /^tmp\./.test(name));
  } catch {
    return [];
  }
};
const describeEntry = (name: string) => {
  const path = join(tmpdir(), name);
  try {
    const s = statSync(path);
    if (s.isDirectory()) {
      let inside: string[] = [];
      try {
        inside = readdirSync(path).slice(0, 20);
      } catch {}
      return `dir born ${s.birthtime.toISOString()} mtime ${s.mtime.toISOString()} holds [${inside.join(", ")}]`;
    }
    let head = "";
    try {
      head = readFileSync(path, "utf8").slice(0, 80).replace(/:.*/s, ": <cut>");
    } catch {}
    return `file born ${s.birthtime.toISOString()} mtime ${s.mtime.toISOString()} size ${s.size} head ${JSON.stringify(head)}`;
  } catch (error) {
    return `unreadable ${(error as Error).message}`;
  }
};
let before = new Set<string>();
let started = "";

beforeAll(() => {
  started = new Date().toISOString();
  before = new Set(watchedNames());
  initAttachmentsDir(scratchDir("infinitary-attachments-"));
});

afterAll(() => {
  removeScratchDirs();
  const file = expect.getState().testPath ?? "unknown";
  const now = watchedNames();
  const fresh = now.filter((name) => !before.has(name));
  console.log(`[tmp-leak-watch] ${file} from ${started} to ${new Date().toISOString()} new ${fresh.length} all ${now.length}`);
  for (const name of fresh) console.log(`[tmp-leak-watch]   ${name}: ${describeEntry(name)}`);
});
