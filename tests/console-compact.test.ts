import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clone } from "../src/lib/console/clone.ts";
import { COMPACT_LOOSE, COMPACT_PACKS, needsCompacting } from "../src/lib/console/git.ts";
import { Mirror } from "../src/lib/console/mirror.ts";
import type { Launcher } from "../src/lib/console/launcher.ts";

// Every bundle fetch stores the bundle's whole pack, and Git's own gc never
// ran in the Console's repositories: a 24 MB history grew to 4 GB in a
// mirror and 1.5 GB in a clone (2026-12-20). Repeated syncs must stay
// bounded, and compacting must never lose an object.

const ENV = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } as Record<string, string> as NodeJS.ProcessEnv;
const launcher = {
  async git(repo: string, args: string[], max = 1 << 20) {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, env: { ...ENV, GIT_DIR: join(repo, ".git"), GIT_WORK_TREE: repo }, maxBuffer: 64 << 20 });
    const bytes = r.stdout ?? Buffer.alloc(0);
    return { code: r.status ?? -1, stdout: bytes.subarray(0, max).toString("utf8"), stderr: r.stderr?.toString() ?? "", truncated: bytes.length > max, bytes };
  },
} as unknown as Launcher;

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "console-compact-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd, env: ENV, encoding: "utf8" }).trim();
  const author = join(root, "author");
  mkdirSync(author);
  git(author, "init", "-q", "-b", "console/a1");
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(author, `f${i}.txt`), `${i}\n`.repeat(200));
    git(author, "add", ".");
    git(author, "commit", "-qm", `c${i}`);
  }
  const bundle = join(root, "branch.bundle");
  git(author, "bundle", "create", "-q", bundle, "refs/heads/console/a1");
  return { root, git, author, bundle, tip: git(author, "rev-parse", "HEAD") };
}
const packs = (gitDir: string) => Number(/^packs: (\d+)$/m.exec(execFileSync("git", ["count-objects", "-v"], { env: { ...ENV, GIT_DIR: gitDir }, encoding: "utf8" }))![1]);

test("needsCompacting reads count-objects", () => {
  assert.equal(needsCompacting("count: 3\nsize: 1\nin-pack: 9\npacks: 2\nsize-pack: 4\n"), false);
  assert.equal(needsCompacting(`count: 0\npacks: ${COMPACT_PACKS}\n`), true);
  assert.equal(needsCompacting(`count: ${COMPACT_LOOSE}\npacks: 1\n`), true);
  assert.equal(needsCompacting(""), false);
});

test("a clone fetching the same whole-branch bundle again and again stays at a few packs, losing nothing", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  const dir = join(s.root, "clone");
  mkdirSync(dir);
  s.git(dir, "init", "-q", "-b", "console-unborn");
  // An object nothing reaches: compacting keeps it.
  writeFileSync(join(s.root, "orphan.txt"), "reached by nothing\n");
  const loose = s.git(dir, "hash-object", "-w", join(s.root, "orphan.txt"));
  const clone = new Clone(launcher, dir);
  for (let i = 0; i < 3 * COMPACT_PACKS; i++) await clone.fetchBundle(s.bundle, "refs/heads/console/a1", `refs/console/r${i}`);
  assert.ok(packs(join(dir, ".git")) < COMPACT_PACKS, `packs: ${packs(join(dir, ".git"))}`);
  assert.equal(s.git(dir, "rev-parse", `refs/console/r${3 * COMPACT_PACKS - 1}`), s.tip);
  s.git(dir, "fsck", "--connectivity-only", "--no-dangling");
  assert.equal(s.git(dir, "cat-file", "-t", loose), "blob");
});

test("the mirror stays at a few packs however many branches are staged", { timeout: 60_000 }, async (t) => {
  const s = setup(t);
  const bare = join(s.root, "github.git");
  s.git(s.root, "clone", "-q", "--bare", s.author, bare);
  const dir = join(s.root, "mirror.git");
  const mirror = new Mirror(dir, "owner/repo", bare);
  await mirror.update("tok");
  for (let i = 0; i < 3 * COMPACT_PACKS; i++) {
    // A new commit each time, so each bundle is a new, whole-branch pack.
    writeFileSync(join(s.author, "turn.txt"), `${i}\n`);
    s.git(s.author, "add", "turn.txt");
    s.git(s.author, "commit", "-qm", `turn ${i}`);
    s.git(s.author, "bundle", "create", "-q", s.bundle, "refs/heads/console/a1");
    assert.equal(await mirror.stage(s.bundle, "console/a1", s.git(s.author, "rev-parse", "HEAD")), s.git(s.author, "rev-parse", "HEAD"));
  }
  assert.ok(packs(dir) < COMPACT_PACKS, `packs: ${packs(dir)}`);
  assert.equal(s.git(dir, "rev-parse", "refs/console/incoming/console/a1"), s.git(s.author, "rev-parse", "HEAD"));
  s.git(dir, "fsck", "--connectivity-only", "--no-dangling");
});
