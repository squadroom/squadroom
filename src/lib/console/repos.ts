import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync, statfsSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Clone, STORED_OBJECTS } from "./clone.ts";
import { CONSOLE_BRANCH, consoleBranch, GitError, MergeUncertainError } from "./git.ts";
import {
  checkGitHub,
  commentOnPullRequest,
  findPullRequest,
  mergePullRequest,
  noReplyEmail,
  openPullRequest,
  readBranches,
  readChecks,
  readJobLog,
  readPullRequest,
  readPullState,
  readReviewThreadComments,
  readRuns,
  replyToReviewThread,
  reviewThreadOwner,
  type GitHubApi,
} from "./github-api.ts";
import { CONSOLE_FILES_IN_BRANCH, Mirror } from "./mirror.ts";
import { CODEX_REVIEW, JOB_LOG_BYTES, checksSummary, checksText, jobLogText, outcome, pullRequestReviewText, pullRequestText, wantsReview } from "./pull-request.ts";
import { checksLine, checksRefusal, mergeCommitTitle, movedRefusal, notConsole, notFound, pullRefusal, reviewLine, unpushedRefusal, unstableRefusal, type MergeAsk, type PullState } from "./merge.ts";
import { agentModel } from "./agents.ts";
import { removeHomeFolder } from "./cleanup.ts";
import type { Launcher } from "./launcher.ts";
import { credentialValues, keyFor } from "./keys.ts";
import { inStep, type ConsolePaths } from "./permissions.ts";
import { Redactor, truncateBytes } from "./redact.ts";
import type { ConsoleStore } from "./store.ts";
import type { ConsoleAgent, ConsoleJob, ConsoleProject } from "./types.ts";
import { commitMessage } from "./team.ts";
import type { AgentOnGitHub } from "./team-project.ts";

// Projects, clones, per-turn commits, the changes view and Push branch.
// The worker calls these. Every Git command on an agent's repository runs
// as `agent` through the launcher, and the GitHub token is used only in the
// owner's mirror.

const TOKEN_KEY = "CONSOLE_GIT_TOKEN";
/** The flag that keeps a GitHub project's commit address. */
const COMMIT_EMAIL = "commit-email:";
/** Git's empty tree: the base of a folder that had no first commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const COMMIT_PATCH_BYTES = 256 * 1024;
/** What Redactor.text leaves in place of a credential. */
const REDACTION_MARK = /\[redacted …/;
const BRANCH_PATCH_BYTES = 512 * 1024;
/** How often, and how far apart, GitHub is asked again while it has not
 * yet worked out whether a pull request can be merged. */
const MERGEABLE_TRIES = 5;
const MERGEABLE_WAIT_MS = 1_500;
/** No new clone when free disk would fall below this. */
export const MIN_FREE_BYTES = 5 * 1024 ** 3;
/** Free bytes on the volume holding `path`, as an ordinary user sees them. */
export function freeBytes(path: string): number {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
/** The largest bundle the worker copies out of an agent's folder. */
const MAX_BUNDLE_BYTES = 4 * 1024 ** 3;

/**
 * Copy a file the agent user wrote (a bundle in its `.git`) to `to`, a new
 * file. The agent can swap the path for a link (to the owner's key file), a
 * FIFO (which would hang the worker) or a device, so the file is opened
 * without following a final link and without blocking, and must then be a
 * regular file owned by the agent user (`uid`), at most `max` bytes. It is
 * copied from that open file, never by name again.
 */
export function copyAgentFile(from: string, to: string, uid: number, max = MAX_BUNDLE_BYTES) {
  let src: number;
  try {
    src = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new GitError(`The agent's bundle could not be opened (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  let dest: number | null = null;
  try {
    const s = fstatSync(src);
    if (!s.isFile()) throw new GitError("The agent's bundle is not a regular file.");
    if (s.uid !== uid) throw new GitError("The agent's bundle does not belong to the agent user.");
    if (s.size > max) throw new GitError(`The agent's bundle is larger than ${gb(max)}.`);
    rmSync(to, { force: true });
    dest = openSync(to, "wx", 0o640);
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(src, buffer, 0, buffer.length, null);
      if (!n) break;
      total += n;
      if (total > max) throw new GitError(`The agent's bundle is larger than ${gb(max)}.`);
      writeSync(dest, buffer, 0, n);
    }
  } catch (error) {
    if (dest !== null) rmSync(to, { force: true });
    throw error;
  } finally {
    closeSync(src);
    if (dest !== null) closeSync(dest);
  }
  chmodSync(to, 0o640);
}

interface ReposOptions {
  store: ConsoleStore;
  launcher: Launcher;
  paths: ConsolePaths;
  keysFile: string;
  /** `~/.squadroom/console/mirrors`. */
  mirrorsDir: string;
  redactor: Redactor;
  /** GitHub's API (tests use a fake). */
  fetch?: typeof fetch;
  /** The URL the mirror clones and pushes (tests use a local repository). */
  remoteUrl?: (repo: string) => string;
  /** GitHub's API base (tests use a fake behind `fetch`). */
  githubApi?: string;
  /** Free disk floor and how free space is read (tests change both). */
  minFreeBytes?: number;
  freeBytes?: (path: string) => number;
  /** Comment `@codex review` on pull requests (CONSOLE_CODEX_REVIEW; default off). */
  codexReview?: boolean;
}

export class Repos {
  private o: ReposOptions;
  /** One mirror operation at a time per project (Git locks its files). */
  private locks = new Map<string, Promise<unknown>>();
  constructor(options: ReposOptions) {
    this.o = options;
  }
  private serial<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.locks.set(projectId, next);
    void next.finally(() => {
      if (this.locks.get(projectId) === next) this.locks.delete(projectId);
    }).catch(() => {});
    return next;
  }
  /** The GitHub client's calls with this token. */
  private github(token: string): GitHubApi {
    return { token, fetch: this.o.fetch, url: this.o.githubApi };
  }
  /** The Git token for a project: its own override, or the global one. */
  private token(projectId: string): string {
    const token = keyFor(this.o.keysFile, TOKEN_KEY, projectId).value;
    this.o.redactor.add(token);
    return token;
  }
  private mirror(project: ConsoleProject): Mirror {
    return new Mirror(join(this.o.mirrorsDir, `${project.id}.git`), project.repo!, this.o.remoteUrl?.(project.repo!));
  }
  /** The branch head the Console last recorded (Changes shows it): the
   * kept diff's, or the base commit before there is one. */
  private recordedHead(agent: ConsoleAgent): string | null {
    return this.o.store.diff(agent.id)?.head ?? this.o.store.agentBase(agent.id).baseCommit;
  }
  /** The agent user's id: what every file copied out of its folders must
   * belong to. */
  private agentUid(): number {
    return statSync(this.o.paths.agentHome).uid;
  }
  clone(agent: Pick<ConsoleAgent, "folder"> & { projectId?: string }): Clone {
    return new Clone(this.o.launcher, agent.folder, agent.projectId ? this.o.store.flag(COMMIT_EMAIL + agent.projectId) : null);
  }
  /** A GitHub project's commits carry the token's account's no-reply
   * address, asked of GitHub once and kept; until GitHub has
   * answered (asked again at most every ten minutes), the agent's own. */
  private async commitEmail(project: ConsoleProject, epoch: number) {
    if (project.source !== "github" || this.o.store.flag(COMMIT_EMAIL + project.id)) return;
    if (Date.now() - (this.emailAsked.get(project.id) ?? 0) < 600_000) return;
    this.emailAsked.set(project.id, Date.now());
    try {
      const email = await noReplyEmail(this.github(this.token(project.id)));
      if (email) this.o.store.setFlag(COMMIT_EMAIL + project.id, email, epoch);
    } catch {
      // No token, or the worker is no longer the one writing: asked again later.
    }
  }
  private emailAsked = new Map<string, number>();
  folderFor(agent: Pick<ConsoleAgent, "projectId" | "id">): string {
    return join(this.o.paths.agentHome, "work", agent.projectId, agent.id);
  }

  /** Refuse a clone that would leave less than the floor free. */
  private checkDisk(needed: number) {
    const floor = this.o.minFreeBytes ?? MIN_FREE_BYTES;
    const free = (this.o.freeBytes ?? freeBytes)(this.o.paths.agentHome);
    if (free - needed < floor)
      throw new GitError(`Not enough free disk for a new copy: ${gb(free)} free, and at least ${gb(floor)} must stay free.`);
  }
  /** Every value in the key file, so the push check knows each credential
   * the worker could hand out, even before an agent ran in this worker
   * (a key copied into a file in an earlier worker's life). */
  private knownCredentials() {
    try {
      for (const value of credentialValues(this.o.keysFile)) this.o.redactor.add(value);
    } catch {
      /* Not set up: nothing to look for (and no token to push with). */
    }
  }
  /** The commits a turn added to the agent's branch. The base branch's own
   * history is GitHub's, not the agent's; a merge of it (`ofBase`) is the
   * agent's only in what it changed while resolving it. */
  async commitsBetween(agent: ConsoleAgent, from: string | null, to: string): Promise<{ sha: string; parents: string[]; ofBase?: boolean }[]> {
    const clone = this.clone(agent);
    const base = this.o.store.agentBase(agent.id).baseCommit;
    const commits = await clone.commitsBetween(from, to, base);
    if (!base) return commits;
    const own: { sha: string; parents: string[]; ofBase?: boolean }[] = [];
    for (const c of commits) {
      let ofBase = false;
      for (const p of c.parents.slice(1)) ofBase ||= await clone.contains(p, base);
      own.push(ofBase ? { ...c, ofBase } : c);
    }
    return own;
  }
  /** Every path that differs between two commits, uncapped. */
  async diffPaths(agent: ConsoleAgent, from: string, to: string): Promise<string[]> {
    return from ? this.clone(agent).diffPaths(from, to) : this.clone(agent).changedPaths(to);
  }
  /** A teammate's changes under a pattern, read from its clone (team_diff).
   * Only reads; the patch is redacted like every kept diff. */
  async diffUnder(agent: ConsoleAgent, from: string, to: string, pattern: string, maxBytes: number): Promise<string> {
    return this.o.redactor.text(await this.clone(agent).diffUnder(from, to, pattern, maxBytes));
  }
  /** Every path a commit changed, uncapped (the claim check). */
  async changedPaths(agent: ConsoleAgent, sha: string): Promise<string[]> {
    return this.clone(agent).changedPaths(sha);
  }
  /** Whether the owner's mirror of a GitHub project has a commit. */
  async mirrorHas(projectId: string, sha: string): Promise<boolean> {
    const project = this.o.store.project(projectId);
    return !!project?.repo && this.mirror(project).hasCommit(sha);
  }
  /** A project's own repository on the Mac (new-folder projects). */
  private projectRepo(project: ConsoleProject): string {
    return join(this.o.paths.agentHome, "projects", `${project.id}.git`);
  }

  /** A GitHub project before any clone: the base branch exists and its
   * ruleset names it exactly, and the mirror is up to date. */
  async prepare(project: ConsoleProject) {
    const token = this.token(project.id);
    await checkGitHub(project.repo!, project.baseBranch, this.github(token));
    await this.serial(project.id, () => this.mirror(project).update(token));
  }

  /**
   * A new agent's folder, always its own clone. An editing agent works on
   * its own `console/` branch; a Code analysis agent on the base, detached.
   * Returns the folder, branch and the commit its changes are compared
   * with.
   * - GitHub: checked on GitHub again, then filled from a bundle of
   *   the owner's mirror.
   * - New folder: the project's own bare repository in `~agent/projects`
   *   (one empty first commit, made by the first agent) stands in for
   *   GitHub, so every agent of the project shares its history.
   * - No files: an empty repository of its own.
   * The project's bundle in /opt/console-shared is made and read in turn.
   */
  async createFolder(agent: ConsoleAgent, project: ConsoleProject, epoch: number): Promise<{ folder: string; branch: string | null; base: string }> {
    // What an earlier, failed setup left (Try again) is removed first, by
    // the worker that holds the lease, as the rest of the setup.
    await this.discardFolder(agent);
    const folder = this.folderFor(agent);
    const clone = new Clone(this.o.launcher, folder);
    const branch = agent.permission === "edit" && project.source !== "none" ? consoleBranch(agent.id, agent.name) : null;
    const bundle = join(this.o.paths.shared, `${project.id}.bundle`);
    if (project.source === "github") {
      const mirror = this.mirror(project);
      return this.serial(project.id, async () => {
        const token = this.token(project.id);
        await checkGitHub(project.repo!, project.baseBranch, this.github(token));
        await mirror.update(token);
        this.checkDisk(await mirror.size());
        await mirror.bundleBase(project.baseBranch, bundle);
        const base = await clone.createFromBundle(bundle, project.baseBranch, branch);
        // The new folder starts from GitHub's base as it is now.
        this.o.store.setBaseTip(epoch, project.id, base);
        await this.clone({ folder, projectId: project.id }).setAuthor(agent.name);
        return { folder, branch, base };
      });
    }
    this.checkDisk(0);
    if (project.source === "none") return { folder, branch: null, base: await clone.createEmpty(agent.name, agent.id) };
    return this.serial(project.id, async () => {
      const repo = this.projectRepo(project);
      const shared = new Clone(this.o.launcher, repo);
      if (!(await shared.head())) {
        // The first agent makes the first commit; the project's repository
        // takes it, so later agents start from the same history.
        const base = await clone.createEmpty(agent.name, agent.id);
        const seed = await clone.bundle("refs/heads/main", "console-seed.bundle");
        copyAgentFile(seed, bundle, this.agentUid());
        const init = await this.o.launcher.git(repo, ["init", "--quiet", "--bare", "-b", "main"], 4096);
        if (init.code !== 0 && !(await shared.head().catch(() => null)))
          throw new GitError(`Creating the project's repository failed: ${init.stderr || `exit ${init.code}`}`);
        const fetched = await this.o.launcher.git(repo, [...STORED_OBJECTS, "fetch", "--quiet", bundle, "refs/heads/main:refs/heads/main"], 4096);
        if (fetched.code !== 0) throw new GitError(`Filling the project's repository failed: ${fetched.stderr || `exit ${fetched.code}`}`);
        if (branch) await clone.checkoutNew(branch, "main");
        return { folder, branch, base };
      }
      const made = await this.o.launcher.git(repo, [...STORED_OBJECTS, "bundle", "create", "--quiet", join(repo, "console-base.bundle"), "refs/heads/main"], 4096);
      if (made.code !== 0) throw new GitError(`Bundling the project's repository failed: ${made.stderr || `exit ${made.code}`}`);
      copyAgentFile(join(repo, "console-base.bundle"), bundle, this.agentUid());
      return { folder, branch, base: await clone.createFromBundle(bundle, "main", branch) };
    });
  }

  /** A failed setup's partly made clone is removed, so Try again starts
   * from an empty folder, as the launcher's `init` requires. Only an agent
   * being set up comes here: it never had a folder, so nothing of its work
   * is in it. */
  async discardFolder(agent: Pick<ConsoleAgent, "projectId" | "id">): Promise<void> {
    await removeHomeFolder(this.o.launcher, this.o.paths.agentHome, `work/${agent.projectId}/${agent.id}`);
  }

  /** Where GitHub's base branch is now: one request with the
   * project's token, in turn with the project's other Git work so an older
   * answer never replaces a newer fetch's. Nothing is fetched or merged. */
  async checkBase(project: ConsoleProject, epoch: number) {
    await this.serial(project.id, async () => {
      const tip = await this.mirror(project).remoteTip(project.baseBranch, this.token(project.id));
      if (tip) this.o.store.setBaseTip(epoch, project.id, tip);
    });
  }

  /** The folder's commit before a turn. */
  async head(agent: ConsoleAgent): Promise<string | null> {
    return this.clone(agent).head();
  }

  /** After a turn: commit what it changed, and refresh the changes view.
   * In a tab with steps (`step`), what it changed outside the step's files
   * since the turn began is put back first and named in Needs you.
   * Returns the new commit, or null when nothing changed. */
  async afterTurn(
    agent: ConsoleAgent,
    project: ConsoleProject,
    turnId: number,
    prompt: string,
    epoch: number,
    summary: string | null = null,
    step: { files: string[]; since: string } | null = null,
  ): Promise<string | null> {
    if (step && project.source !== "none") await this.keepToStep(agent, epoch, step);
    return this.commit(agent, project, turnId, commitMessage({ request: prompt, summary, agentName: agent.name, agentId: agent.id, turnId }), epoch, "throw", step && project.source !== "none" ? step : null);
  }

  /**
   * A Code analysis reviewer sees a teammate's finished commit: the
   * commit crosses by bundle (the author's clone → the shared folder → the
   * reviewer's clone, as `agent`, hooks off) and is checked out detached.
   */
  async refreshReviewer(author: ConsoleAgent, reviewer: ConsoleAgent, sha: string, checkout = true) {
    const to = this.clone(reviewer);
    await this.fetchTeammate(author, reviewer, sha);
    if (checkout) await to.checkoutDetached(sha, true);
  }

  /** A teammate's commit into this agent's clone, by bundle (the author's
   * clone → the shared folder → this clone, as `agent`, hooks off), under
   * `refs/console/team/<author>`. */
  private async fetchTeammate(author: ConsoleAgent, into: ConsoleAgent, sha: string): Promise<string> {
    const to = this.clone(into);
    const ref = `refs/console/team/${author.id}`;
    if (!(await to.hasCommit(sha))) {
      const { branch, baseCommit } = this.o.store.agentBase(author.id);
      const source = branch ? `refs/heads/${branch}` : "HEAD";
      const since = baseCommit && (await to.hasCommit(baseCommit)) ? baseCommit : null;
      const made = await this.clone(author).bundleSince(source, since, `console-review-${into.id}.bundle`);
      const shared = join(this.o.paths.shared, `review-${into.id}-${randomBytes(6).toString("hex")}.bundle`);
      try {
        copyAgentFile(made, shared, this.agentUid());
        await to.fetchBundle(shared, source, ref);
      } finally {
        rmSync(shared, { force: true });
      }
    }
    // The ref names exactly this commit (the branch may have moved on).
    await to.setRef(ref, sha);
    return ref;
  }

  /** GitHub's base branch as it is now, into this agent's clone (its own
   * copy of the base branch): checked on GitHub again, fetched into
   * the owner's mirror, then carried by the project's bundle. */
  private fetchBase(into: ConsoleAgent, project: ConsoleProject, epoch: number): Promise<string> {
    const ref = `refs/heads/${project.baseBranch}`;
    const bundle = join(this.o.paths.shared, `${project.id}.bundle`);
    return this.serial(project.id, async () => {
      const token = this.token(project.id);
      await checkGitHub(project.repo!, project.baseBranch, this.github(token));
      const mirror = this.mirror(project);
      await mirror.update(token);
      await mirror.bundleBase(project.baseBranch, bundle);
      const to = this.clone(into);
      await to.fetchBundle(bundle, ref, ref);
      const tip = await to.resolveBranch(project.baseBranch);
      this.o.store.setBaseTip(epoch, project.id, tip);
      return tip;
    });
  }

  /**
   * team_pull: a teammate's latest committed work into this
   * agent's branch, or, with no teammate, the base branch as
   * GitHub has it now. The agent's own changes so far are committed first,
   * so the merge never mixes with uncommitted edits; the teammate's clone
   * is only read. A clean merge (or fast-forward) is committed here; with
   * conflicts the merge stays in progress for the agent to resolve. Once
   * the branch holds the new base, its changes are compared with that.
   */
  async pull(
    me: ConsoleAgent,
    from: ConsoleAgent | null,
    project: ConsoleProject,
    turnId: number,
    epoch: number,
  ): Promise<{ state: "merged" | "current" | "conflicts"; sha: string | null; files: string[]; committed: string | null; before: string; base: string | null }> {
    await this.commitEmail(project, epoch);
    const mine = this.clone(me);
    if (await mine.merging()) throw new GitError("A merge is already in progress here. Finish it (resolve the conflicts) or call team_pull_abort.");
    const theirs = from ? await this.clone(from).head() : null;
    if (from && !theirs) throw new GitError(`${from.name} has no commits yet.`);
    const source = from ? from.name : project.baseBranch;
    // Its sha goes back to the worker, which checks it like any turn's commit.
    const committed = await this.commit(me, project, turnId, `Console turn ${turnId}: work so far, before pulling from ${source}\n\nAgent: ${me.name} (${me.id})`, epoch);
    const before = (await mine.head()) ?? "";
    const base = from ? null : await this.fetchBase(me, project, epoch);
    const ref = from ? await this.fetchTeammate(from, me, theirs!) : `refs/heads/${project.baseBranch}`;
    const what = from ? `${from.name}'s work (${this.o.store.agentBase(from.id).branch ?? theirs!.slice(0, 8)})` : `${project.baseBranch} (${base!.slice(0, 8)})`;
    const message = `Merge ${what} into ${me.name}'s branch\n\nAgent: ${me.name} (${me.id})\nConsole-Turn: ${turnId}`;
    if (!(await mine.merge(ref, message, me.name, me.id))) return { state: "conflicts", sha: null, files: await mine.unmerged(), committed, before, base };
    if (base) this.o.store.setAgentBase(epoch, me.id, this.o.store.agentBase(me.id).branch, base);
    // Changes compares with the base commit: a new one shows a new diff,
    // also when the pull itself brought nothing.
    const rebased = !!base || (await this.tookBase(me, epoch));
    const head = await mine.head();
    if (!head || head === before) {
      if (rebased) await this.refreshDiff(me, epoch);
      return { state: "current", sha: head, files: [], committed, before, base };
    }
    await this.record(me, turnId, head, epoch);
    return { state: "merged", sha: head, files: [], committed, before, base };
  }
  /** A teammate's work may hold the base branch's latest commit: the branch
   * that took it in is compared with it from now, as after a pull of it. */
  private async tookBase(agent: ConsoleAgent, epoch: number) {
    const tip = this.o.store.baseMoved(agent);
    if (!tip || !(await this.clone(agent).contains(tip))) return false;
    this.o.store.setAgentBase(epoch, agent.id, this.o.store.agentBase(agent.id).branch, tip);
    return true;
  }
  /** team_pull_abort: the branch goes back to how it was before the pull. */
  async abortPull(me: ConsoleAgent) {
    const mine = this.clone(me);
    if (!(await mine.merging())) throw new GitError("No merge is in progress.");
    await mine.abortMerge();
  }
  /** Before a turn: changes still uncommitted (an earlier commit failed, or
   * the worker restarted mid-turn) are committed on their own, so they are
   * never counted as this turn's; in a tab with steps, only those in the
   * step's files (`stepFiles`). */
  async beforeTurn(agent: ConsoleAgent, project: ConsoleProject, turnId: number, epoch: number, stepFiles: string[] | null = null): Promise<{ head: string | null; committed: string | null }> {
    // In a tab with steps, leftovers are checked from where the last turn
    // that reached the folder ended, or began if it was cut off before its
    // commit (a stop or crash mid-turn), not from a HEAD it may have moved.
    const since = stepFiles && project.source !== "none" ? (this.o.store.stepBaseline(agent.id, turnId) ?? (await this.head(agent))) : null;
    if (stepFiles && since) await this.keepToStep(agent, epoch, { files: stepFiles, since });
    // An unfinished merge is left for the agent to resolve in this turn.
    const committed = await this.commit(agent, project, turnId, `Console: changes not committed before turn ${turnId}`, epoch, "skip", stepFiles && since ? { files: stepFiles, since } : null);
    // A tab with steps: the turn starts from the commit just checked (or
    // the step's start), never from a HEAD a program the agent left running
    // may have moved since; the turn's own check puts such a commit back.
    if (stepFiles && since) return { head: committed ?? since, committed };
    // Otherwise commits made between turns (by such a program) are recorded
    // now, so Changes shows them and Push branch may send them.
    const head = await this.head(agent);
    if (head && agent.permission === "edit" && project.source !== "none" && head !== this.recordedHead(agent)) await this.refreshDiff(agent, epoch);
    return { head, committed };
  }
  /** Changes since `since` outside the step's files are put back, and
   * named in Needs you. */
  private async keepToStep(agent: ConsoleAgent, epoch: number, step: { files: string[]; since: string }) {
    const back = await this.clone(agent).keepOnly(step.since, this.o.store.agentBase(agent.id).branch, (p) => inStep(agent.folder, join(agent.folder, p), step.files));
    if (!back.length) return;
    const named = back.slice(0, 5).map((f) => (this.o.redactor.holdsSecret(f) ? "[a file whose name holds a credential]" : this.o.redactor.text(f)));
    this.o.store.addNotice(
      epoch,
      agent.id,
      `${agent.name} changed ${named.join(", ")}${back.length > 5 ? ` and ${back.length - 5} more` : ""} outside this step; the Console put ${back.length === 1 ? "it" : "them"} back. This step may change only: ${step.files.join(", ")}.`,
    );
  }
  private async commit(
    agent: ConsoleAgent,
    project: ConsoleProject,
    turnId: number,
    message: string,
    epoch: number,
    unresolved: "skip" | "throw" = "throw",
    step: { files: string[]; since: string } | null = null,
  ): Promise<string | null> {
    if (project.source === "none") return null;
    await this.commitEmail(project, epoch);
    const clone = this.clone(agent);
    const only = step ? (p: string) => inStep(agent.folder, join(agent.folder, p), step.files) : undefined;
    await clone.setAuthor(agent.name);
    const sha = await clone.commitTurn(this.o.redactor.text(message), agent.name, agent.id, { unresolved, conflicts: this.o.store.merging(agent.id)?.files, only, since: step?.since });
    // A finished merge (team_pull) is no longer waiting.
    // A merge is finished whoever committed it (the agent may have, with
    // git), or it was abandoned with git.
    const merged = this.o.store.merging(agent.id);
    if (merged && !(await clone.merging())) {
      // A merge of the base branch that the branch now holds: the branch is
      // compared with it from now.
      if (merged.base && (await clone.contains(merged.base))) this.o.store.setAgentBase(epoch, agent.id, this.o.store.agentBase(agent.id).branch, merged.base);
      else if (!merged.base) await this.tookBase(agent, epoch);
      this.o.store.setMerging(epoch, agent.id, null);
    }
    // The agent's own commits and fetches pile up too.
    await clone.compact();
    if (!sha) return null;
    await this.record(agent, turnId, sha, epoch);
    return sha;
  }
  /** One commit in the changes view, and the branch's diff. */
  private async record(agent: ConsoleAgent, turnId: number, sha: string, epoch: number) {
    const clone = this.clone(agent);
    const shown = await clone.show(sha, COMMIT_PATCH_BYTES);
    this.o.store.addCommit(epoch, {
      turnId,
      agentId: agent.id,
      sha,
      stat: this.o.redactor.text(shown.stat),
      // A name holding a credential is left out (its content view too).
      files: shown.files.filter((f) => !this.o.redactor.holdsSecret(f)),
      patch: truncateBytes(this.o.redactor.text(shown.patch), COMMIT_PATCH_BYTES).text,
    });
    await this.refreshDiff(agent, epoch, sha);
  }

  /** The branch (or folder) against its base. */
  async refreshDiff(agent: ConsoleAgent, epoch: number, at: string | null = null) {
    const clone = this.clone(agent);
    // A commit the Console just made and checked is recorded by its id,
    // never by rereading HEAD, which a program the agent left running may
    // have moved meanwhile.
    const head = at ?? (await clone.head());
    if (!head) return;
    const base = this.o.store.agentBase(agent.id).baseCommit ?? EMPTY_TREE;
    const diff = await clone.diff(base, BRANCH_PATCH_BYTES, head);
    this.o.store.setDiff(epoch, agent.id, {
      base,
      head,
      stat: this.o.redactor.text(diff.stat),
      files: diff.files.filter((f) => !this.o.redactor.holdsSecret(f)),
      patch: truncateBytes(this.o.redactor.text(diff.patch), BRANCH_PATCH_BYTES).text,
    });
  }

  /** The agent's open pull request, or why there is none (team_pr). */
  private async agentPullRequest(agent: ConsoleAgent, project: ConsoleProject) {
    if (project.source !== "github") throw new GitError("Only a GitHub project's branches have pull requests.");
    const { branch } = this.o.store.agentBase(agent.id);
    if (!branch || agent.permission !== "edit") throw new GitError(`${agent.name} has no console/ branch of its own.`);
    const token = this.token(project.id);
    const pr = await findPullRequest(project.repo!, branch, project.baseBranch, this.github(token));
    if (!pr) throw new GitError(`${branch} has no open pull request yet. Push it with team_push (the owner approves), which opens one.`);
    return { pr, token, branch };
  }
  /** team_pr: an agent's pull request, its review threads and
   * conversation, read with the owner's token in the worker and redacted.
   * Nothing is written. */
  async readAgentPullRequest(agent: ConsoleAgent, project: ConsoleProject, focus: { comment?: number; thread?: string } = {}): Promise<string> {
    const { pr, token } = await this.agentPullRequest(agent, project);
    const review = await readPullRequest(project.repo!, pr.number, this.github(token));
    // One thread asked for: all of its replies, past the first 20.
    if (focus.thread) {
      const t = review.threads.find((x) => x.id === focus.thread);
      if (t?.moreComments) {
        const all = await readReviewThreadComments(t.id, this.github(token));
        t.comments = all.comments;
        t.moreComments = all.more ? 1 : 0;
      }
    }
    const head = await this.clone(agent).head().catch(() => null);
    return this.o.redactor.text(pullRequestReviewText(review, head, undefined, focus));
  }
  /** team_checks: the GitHub Actions jobs of the agent's pull request's
   * latest commit, or the end of one of those jobs' logs, read with the
   * owner's token in the worker and redacted. Nothing is written, and no
   * other commit's jobs are read. */
  async readAgentChecks(agent: ConsoleAgent, project: ConsoleProject, jobId?: number): Promise<string> {
    const { pr, token } = await this.agentPullRequest(agent, project);
    const gh = this.github(token);
    const { headSha } = await readPullRequest(project.repo!, pr.number, gh);
    const redact = (text: string) => this.o.redactor.text(text);
    const read = await readChecks(project.repo!, headSha, gh);
    // Names are masked whole here, before anything shortens them: a
    // credential cut by a length limit would no longer be recognised.
    const jobs = read.jobs.map((j) => ({ ...j, run: redact(j.run), name: redact(j.name) }));
    if (jobId === undefined) return redact(checksText(jobs, headSha, await this.clone(agent).head().catch(() => null), read.incomplete));
    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new GitError(`Job ${jobId} is not one of your pull request's checks for ${headSha.slice(0, 8)} (team_checks lists them).`);
    const log = await readJobLog(project.repo!, job.id, JOB_LOG_BYTES, gh);
    return redact(jobLogText(job, log, redact));
  }
  /** GitHub's checks on one pushed commit, for the Console's wait on them:
   * whether any ran, whether all finished, and the summary team_project
   * shows, redacted. Nothing is written. */
  async commitChecks(project: ConsoleProject, sha: string): Promise<{ started: boolean; finished: boolean; failed: boolean; summary: string }> {
    const r = await readRuns(project.repo!, sha, this.github(this.token(project.id)));
    const runs = r.runs.map((run) => ({ ...run, name: this.o.redactor.text(run.name) }));
    return {
      started: runs.length > 0,
      // A list GitHub cut short proves nothing about the runs it left out.
      finished: runs.length > 0 && !r.incomplete && runs.every((run) => outcome(run) !== "running"),
      failed: runs.some((run) => outcome(run) === "failed"),
      summary: checksSummary(runs, r.incomplete),
    };
  }
  /** team_project: where each of these agents' branches stands on GitHub,
   * by agent id, read with the owner's token in the worker and redacted.
   * One request for every branch and its pull request, then one for each
   * open pull request's checks; checks that cannot be read are null, and
   * nothing else fails for them. Nothing is written. */
  async readProjectBranches(project: ConsoleProject, agents: ConsoleAgent[]): Promise<Map<string, AgentOnGitHub>> {
    const gh = this.github(this.token(project.id));
    const branches = new Map(agents.map((a) => [a.id, this.o.store.agentBase(a.id).branch!]));
    const read = await readBranches(project.repo!, project.baseBranch, [...branches.values()], gh);
    const out = new Map<string, AgentOnGitHub>();
    await Promise.all(
      agents.map(async (agent) => {
        const got = read.get(branches.get(agent.id)!);
        if (!got) return; // GitHub reported an error for this branch only.
        const head = this.recordedHead(agent);
        // What the folder has that GitHub lacks, counted in the folder.
        const unpushed =
          got.head && head && got.head !== head
            ? await this.clone(agent).countBetween(got.head, head).catch(() => null)
            : null;
        const checks =
          got.pr?.state === "OPEN"
            ? await readRuns(project.repo!, got.pr.headSha, gh).then(
                (r) => checksSummary(r.runs.map((run) => ({ ...run, name: this.o.redactor.text(run.name) })), r.incomplete),
                () => null,
              )
            : null;
        out.set(agent.id, { head: got.head, unpushed, pr: got.pr, checks });
      }),
    );
    return out;
  }
  /** team_pr_reply, before the owner is asked: the agent's pull request
   * has every commit its folder has (a reply describes what is on GitHub),
   * and the thread belongs to that pull request. */
  async checkReplyOnAgentPullRequest(agent: ConsoleAgent, project: ConsoleProject, threadId: string): Promise<number> {
    const { pr, token } = await this.agentPullRequest(agent, project);
    const review = await readPullRequest(project.repo!, pr.number, this.github(token));
    const head = await this.clone(agent).head().catch(() => null);
    if (head && head !== review.headSha)
      throw new GitError(`Your folder has commits GitHub does not have yet (it is at ${head.slice(0, 8)}, the pull request at ${review.headSha.slice(0, 8)}). Push with team_push, then reply in your next turn once the push shows as done.`);
    const owner = await reviewThreadOwner(threadId, this.github(token));
    if (owner !== `${project.repo!.toLowerCase()}#${pr.number}`) throw new GitError(`That thread is not on your pull request #${pr.number}.`);
    return pr.number;
  }
  /** team_pr_reply, once approved: the reply (and the resolve). */
  async replyOnAgentPullRequest(agent: ConsoleAgent, project: ConsoleProject, threadId: string, message: string, resolve: boolean): Promise<string> {
    const number = await this.checkReplyOnAgentPullRequest(agent, project, threadId);
    const token = this.token(project.id);
    const body = `${message}\n\n_— ${agent.name}, via Squadroom_`;
    if (this.o.redactor.holdsSecret(body) || REDACTION_MARK.test(body)) throw new GitError("The reply contains a credential, so it was not sent.");
    const { resolveError } = await replyToReviewThread(threadId, body, resolve, this.github(token));
    if (resolveError) return `Replied on pull request #${number}, but the thread could not be resolved (${resolveError}). Do not reply again; the owner can resolve it on GitHub.`;
    return `Replied on pull request #${number}${resolve ? " and resolved the thread" : ""}.`;
  }

  // ── team_merge ──────────────────────────────────────────────────────────
  /** A pull request of this project that may be merged now, with the agent
   * whose branch it is and its checks; otherwise why not. Only a pull
   * request from an agent's own `console/` branch of this project, in the
   * project's repository, into its base branch, is ever read further. With
   * `pinned`, its head must still be that commit. Everything here is as
   * GitHub has it at this moment: asked once when the agent asks, and
   * again when the owner has approved. */
  private async mergeable(project: ConsoleProject, number: number, gh: GitHubApi, pinned: string | null = null) {
    const repo = project.repo!;
    let pr = await readPullState(repo, number, gh);
    if (!pr) throw new GitError(notFound(number, repo));
    const author = this.branchAgent(project, pr);
    if (!author) throw new GitError(notConsole(number));
    // GitHub works out whether a pull request can be merged only when
    // asked, and again after its base branch moved (another merge just
    // before this one): asked a few more times before giving up.
    for (let i = 0; i < MERGEABLE_TRIES && pr.state === "open" && !pr.draft && pr.mergeable === null; i++) {
      await new Promise((r) => setTimeout(r, MERGEABLE_WAIT_MS));
      pr = (await readPullState(repo, number, gh)) ?? pr;
    }
    // What was read last is what is merged: it must still be the same
    // agent's branch into this project's base (a pull request can be
    // retargeted while GitHub works out whether it merges).
    if (this.branchAgent(project, pr)?.id !== author.id) throw new GitError(notConsole(number));
    const refused = pullRefusal(pr);
    if (refused) throw new GitError(refused);
    if (pinned && pr.headSha !== pinned) throw new GitError(movedRefusal({ number, sha: pinned }, pr.headSha));
    const read = await readChecks(repo, pr.headSha, gh);
    // Names are masked whole before anything shortens them.
    const jobs = read.jobs.map((j) => ({ ...j, run: this.o.redactor.text(j.run), name: this.o.redactor.text(j.name) }));
    // A workflow with no job read (queued, or ended before it made one)
    // counts as well: its jobs alone would read as no checks at all.
    const runs = read.runs
      .filter((run) => !read.jobs.some((j) => j.runId === run.id))
      .map((run) => ({ id: run.id, run: this.o.redactor.text(run.name), name: "workflow", status: run.status, conclusion: run.conclusion }));
    const failing = checksRefusal(number, pr.headSha, [...jobs, ...runs], read.incomplete) ?? (pr.mergeableState === "unstable" ? unstableRefusal(number) : null);
    if (failing) throw new GitError(failing);
    return { pr, author, jobs };
  }
  /** The agent of this project whose `console/` branch a pull request is
   * from, or undefined: never a fork's branch, another base, or a branch
   * no agent of this project has. */
  private branchAgent(project: ConsoleProject, pr: PullState): ConsoleAgent | undefined {
    if (pr.headRepo?.toLowerCase() !== project.repo!.toLowerCase() || pr.baseRef !== project.baseBranch || !CONSOLE_BRANCH.test(pr.headRef)) return undefined;
    return this.o.store.agents(project.id).find((a) => a.permission === "edit" && this.o.store.agentBase(a.id).branch === pr.headRef);
  }
  /** team_merge, before the owner is asked: the pull request (the asking
   * agent's own, or the one numbered, of its project) can be merged as it
   * is, and its branch on GitHub is what its agent has committed. Returns
   * what the owner is shown and approves. Nothing is written. */
  async checkMerge(asker: ConsoleAgent, project: ConsoleProject, number: number | null): Promise<MergeAsk> {
    if (project.source !== "github") throw new GitError("Only a GitHub project's pull requests are merged.");
    const gh = this.github(this.token(project.id));
    const wanted = number ?? (await this.agentPullRequest(asker, project)).pr.number;
    const { pr, author, jobs } = await this.mergeable(project, wanted, gh);
    const head = author.folder && author.state !== "closed" ? await this.clone(author).head().catch(() => null) : null;
    if (head && head !== pr.headSha) throw new GitError(unpushedRefusal(author.id === asker.id ? null : author.name, pr.number, head, pr.headSha));
    // Codex's state and the open threads, when GitHub gives them: shown to
    // the owner, never a reason to refuse.
    const review = await readPullRequest(project.repo!, pr.number, gh).then(reviewLine, () => null);
    return {
      number: pr.number,
      url: pr.url,
      title: this.o.redactor.text(pr.title).slice(0, 300),
      branch: pr.headRef,
      base: pr.baseRef,
      sha: pr.headSha,
      authorId: author.id,
      authorName: author.name,
      checks: checksLine(jobs),
      review,
    };
  }
  /** team_merge, once the owner approved: everything is checked again as
   * GitHub has it now, then GitHub is asked to squash-merge the pull
   * request at the commit the owner saw (GitHub refuses if its head is
   * another by then). The worker pushes nothing to the base branch, and
   * the branch is not deleted. Returns the commit GitHub made. */
  async merge(ask: MergeAsk, project: ConsoleProject): Promise<string> {
    if (project.source !== "github") throw new GitError("Only a GitHub project's pull requests are merged.");
    const gh = this.github(this.token(project.id));
    const { author } = await this.mergeable(project, ask.number, gh, ask.sha);
    if (author.id !== ask.authorId) throw new GitError(notConsole(ask.number));
    try {
      return (await mergePullRequest(project.repo!, ask.number, { sha: ask.sha, title: mergeCommitTitle(ask.title, ask.number) }, gh)).sha;
    } catch (error) {
      // GitHub may have merged it even though its answer did not arrive:
      // the pull request as it is now says which.
      const now = await readPullState(project.repo!, ask.number, gh).catch(() => undefined);
      if (now?.merged && now.headSha === ask.sha && now.mergeCommit) return now.mergeCommit;
      if (now === undefined) throw new MergeUncertainError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Push branch: the agent's `console/` branch, from a bundle in its
   * own `.git`, through the mirror to GitHub. Returns the page where the
   * owner opens the pull request. */
  async push(job: ConsoleJob, agent: ConsoleAgent, project: ConsoleProject): Promise<{ message: string; url: string; head: string | null }> {
    if (project.source !== "github") throw new GitError("Only a GitHub project's agents push branches.");
    const { branch } = this.o.store.agentBase(agent.id);
    if (!branch || !CONSOLE_BRANCH.test(branch) || agent.permission !== "edit")
      throw new GitError("Only an editing agent's console/ branch is pushed.");
    const clone = this.clone(agent);
    if (await clone.dirty())
      throw new GitError("This agent's folder has changes that are not committed yet, so they would be missing from the push. Send it a message (its next turn commits them), then push.");
    // The commit pushed, resolved once (so archiving can tell later work
    // from pushed work). What is checked and what is pushed is exactly this
    // commit, whatever the agent's refs do meanwhile.
    const head = await clone.resolveBranch(branch);
    // Only the commit the Console recorded (and checked: steps, claims) at
    // the end of the agent's last turn is pushed. A commit made after it, by
    // a program the agent left running, waits for the next turn.
    if (head !== this.recordedHead(agent))
      throw new GitError(
        `${branch} has a commit the Console has not checked (made after the agent's last turn ended), so nothing was pushed. Send the agent a message: its next turn checks the branch. Then push again.`,
      );
    const token = this.token(project.id);
    // The base branch must still be protected by name before every push.
    await checkGitHub(project.repo!, project.baseBranch, this.github(token));
    // Nothing an agent was handed may leave the Mac: every object of the
    // branch that GitHub does not have yet (by the owner's mirror, never by
    // a ref the agent controls) is read raw, binary or not, for every known
    // credential. The key file's values are known even before an agent
    // ran in this worker.
    this.knownCredentials();
    // The bundle is the agent's file: copied safely into the owner's own
    // folder before the mirror reads it.
    mkdirSync(this.o.mirrorsDir, { recursive: true, mode: 0o700 });
    const bundle = join(this.o.mirrorsDir, `push-${project.id}-${randomBytes(6).toString("hex")}.bundle`);
    copyAgentFile(await clone.bundleBranch(branch), bundle, this.agentUid());
    await this.serial(project.id, async () => {
      const mirror = this.mirror(project);
      try {
        await mirror.stage(bundle, branch, head);
        // The owner's uploads never leave the Mac, even committed by the
        // agent itself.
        if (await mirror.addsConsoleFiles(head)) throw new GitError(CONSOLE_FILES_IN_BRANCH);
        await mirror.scanNew(head, (bytes) => this.o.redactor.holdsSecretBytes(bytes));
        await mirror.pushStaged(branch, head, token);
      } finally {
        await mirror.unstage(branch);
      }
    }).finally(() => rmSync(bundle, { force: true }));
    const compare = `https://github.com/${project.repo}/compare/${encodeURIComponent(project.baseBranch)}...${branch
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?expand=1`;
    // The pull request: opened by the worker with the owner's token and
    // described by the agent (or its latest report). Then, when Codex
    // reviews are switched on, Codex is asked to review. A failure here
    // never undoes the push.
    try {
      const text = pullRequestText({
        request: job.request,
        agentName: agent.name,
        model: agentModel(agent.kind, agent.model)?.label ?? agent.model,
        branch,
        report: this.o.store.lastReport(agent.id),
        commits: await clone.subjects(project.baseBranch, branch).catch(() => []),
      });
      // Nothing an agent was handed may leave the Mac, in a description
      // either: a credential (even one already replaced by a redaction
      // marker, which keeps its last characters) sends no text at all.
      if ([text.title, text.body].some((s) => this.o.redactor.holdsSecret(s) || REDACTION_MARK.test(s)))
        throw new GitError("The description contains a credential the Console handed to an agent, so the pull request was not opened or updated.");
      const title = this.o.redactor.text(text.title);
      const body = this.o.redactor.text(text.body);
      // An open pull request takes the agent's new title and description;
      // the latest report never overwrites one already on GitHub.
      const update = { ...(job.request?.title ? { title } : {}), ...(job.request?.body ? { body } : {}) };
      const pr = await openPullRequest(project.repo!, { branch, base: project.baseBranch, title, body }, this.github(token), update);
      let review = "";
      if (this.o.codexReview && wantsReview(job.request, pr.created))
        review = await commentOnPullRequest(project.repo!, pr.number, CODEX_REVIEW, this.github(token)).then(
          () => " Codex was asked to review it.",
          (error: unknown) => ` Codex could not be asked to review it: ${error instanceof Error ? error.message : String(error)}`,
        );
      const what = pr.created ? "Opened" : pr.updated ? "Updated the title and description of" : "Pushed to";
      return { message: `Pushed ${branch} (push ${job.id}). ${what} pull request #${pr.number}.${review}`, url: pr.url, head };
    } catch (error) {
      return {
        message: `Pushed ${branch} (push ${job.id}). The pull request was not opened: ${error instanceof Error ? error.message : String(error)} Open it from GitHub's page instead.`,
        url: compare,
        head,
      };
    }
  }
}
