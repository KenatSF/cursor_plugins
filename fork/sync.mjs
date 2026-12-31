#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MANIFESTS, isNewer, nextPatch } from "./version.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = "origin/main";
const BRANCH = "sync/upstream";
const PUSHED = `origin/${BRANCH}`;
const HARNESS = "harness/pstack/";
const GENERATOR = "scripts/generate-pstack-harness-trees.mjs";
const CHECKS = [
  { script: "fork/check.mjs", args: ["--base", MAIN], state: "rule-broken" },
  { script: "scripts/validate-plugins.mjs", args: [], state: "check-failed" },
  { script: GENERATOR, args: ["--check"], state: "check-failed" },
];
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const MARKER = "^(<{7}|[|]{7}|={7}|>{7})( |$)";

class Stop extends Error {
  constructor(state, facts) {
    super(state);
    this.result = { state, ...facts };
  }
}

function run(command, args) {
  const { status, stdout, stderr, error } = spawnSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 28 });
  if (error) throw error;
  return { status, stdout, output: `${stdout}${stderr}`.trim().slice(-4000) };
}

function git(...args) {
  const { status, stdout, output } = run("git", args);
  if (status !== 0) throw new Stop("check-failed", { check: `git ${args[0]}`, output });
  return stdout;
}

// For Git commands that answer yes with exit code 0 and no with 1.
function ask(...args) {
  const { status, output } = run("git", args);
  if (status > 1) throw new Stop("check-failed", { check: `git ${args[0]}`, output });
  return status === 0;
}

const exists = (ref) => ask("rev-parse", "--quiet", "--verify", `${ref}^{commit}`);
const contains = (ref, commit) => ask("merge-base", "--is-ancestor", commit, ref);
const count = (range) => Number(git("rev-list", "--count", range));
const mergeHead = () => run("git", ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).stdout.trim();
const versionIn = (text) => JSON.parse(text).version;
const withVersion = (text, version) => text.replace(/^(\s*"version"\s*:\s*")[^"]*/m, (_, key) => key + version);

function worktree() {
  const entries = git("status", "--porcelain", "--no-renames", "--untracked-files=all", "-z").split("\0").filter(Boolean);
  return entries.map((entry) => ({ code: entry.slice(0, 2), path: entry.slice(3) }));
}

function refuseUncommitted(entries, action) {
  if (entries.length === 0) return;
  throw new Stop("check-failed", { check: "git status", output: `${action}: ${entries.map(({ path }) => path).join(", ")}` });
}

function upstreamFacts(tip) {
  const pstack = git("log", "--no-merges", "--format=%h %s", `${MAIN}..${tip}`, "--", "pstack");
  return { upstream: tip, commits: count(`${MAIN}..${tip}`), pstackCommits: pstack.split("\n").filter(Boolean) };
}

// Git conflicts on the version line in every release, so merge the manifest as if all three sides had the fork's version.
function mergeManifest(path) {
  const stages = [2, 1, 3].map((stage) => run("git", ["show", `:${stage}:${path}`]));
  if (stages.some(({ status }) => status !== 0)) return;
  const ours = versionIn(stages[0].stdout);
  const dir = mkdtempSync(join(tmpdir(), "fork-sync-"));
  try {
    const files = stages.map(({ stdout }, index) => {
      const file = join(dir, `${index}`);
      writeFileSync(file, withVersion(stdout, ours));
      return file;
    });
    const { status, stdout } = run("git", ["merge-file", "-p", ...files]);
    if (status !== 0) return;
    writeFileSync(join(ROOT, path), stdout);
    git("add", "--", path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A marker line that either side already had is content, such as a Markdown heading underline.
function filesWithMarkers(incoming) {
  const markers = (blob) => run("git", ["show", blob]).stdout.split(/\r?\n/).filter((line) => new RegExp(MARKER).test(line));
  const only = ["--name-only", "--no-renames", "--diff-filter=AM", `-G${MARKER}`];
  const staged = git("diff", "--cached", "-z", ...only, "HEAD", "--", ".", `:!${HARNESS}`);
  return staged.split("\0").filter(Boolean).filter((path) => {
    const known = new Set([`HEAD:${path}`, `${incoming}:${path}`].flatMap(markers));
    return markers(`:0:${path}`).some((line) => !known.has(line));
  });
}

function writeVersion(version) {
  for (const path of MANIFESTS) {
    const file = join(ROOT, path);
    writeFileSync(file, withVersion(readFileSync(file, "utf8"), version));
  }
  git("add", "--", ...MANIFESTS);
}

function settle(message) {
  const [ours, main] = ["HEAD", MAIN].map((ref) => versionIn(git("show", `${ref}:${MANIFESTS[0]}`)));
  writeVersion(main);
  const changed = !ask("diff", "--quiet", MAIN, "--", "pstack");
  if (isNewer(ours, main)) writeVersion(ours);
  else if (changed) writeVersion(nextPatch(main));

  const { status, output } = run(process.execPath, [join(ROOT, GENERATOR)]);
  if (status !== 0) throw new Stop("check-failed", { check: GENERATOR, output });
  git("add", "--all", "--", HARNESS);
  if (mergeHead() || !ask("diff", "--cached", "--quiet", "HEAD")) git("commit", "--message", message);
}

function finishMerge() {
  const incoming = mergeHead();
  const source = [MAIN, PUSHED].find((ref) => exists(ref) && contains(ref, incoming));
  const isUnmerged = ({ code }) => UNMERGED.has(code);

  for (const { path } of worktree().filter(isUnmerged)) if (MANIFESTS.includes(path)) mergeManifest(path);
  const entries = worktree().filter(({ path }) => !path.startsWith(HARNESS));
  const files = [...entries.filter(isUnmerged).map(({ path }) => path), ...filesWithMarkers(incoming)];
  if (files.length > 0) throw new Stop("conflict", { merging: source ?? "upstream", files, ...(source ? {} : upstreamFacts(incoming)) });
  refuseUncommitted(entries.filter(({ code }) => code[1] !== " "), "Stage or remove these before the merge can finish");

  settle(source ? `chore(sync): merge ${source}` : `chore(sync): merge ${count(`HEAD..${incoming}`)} commits from cursor/plugins`);
}

function merge(ref) {
  if (contains("HEAD", ref)) return;
  const { output } = run("git", ["merge", "--no-ff", "--no-commit", ref]);
  if (!mergeHead()) throw new Stop("check-failed", { check: "git merge", output });
  finishMerge();
}

// Returns the sync branches that main does not contain yet.
function switchToSyncBranch() {
  const local = `refs/heads/${BRANCH}`;
  const open = [PUSHED, local].filter((ref) => exists(ref) && !contains(MAIN, ref));
  const start = open.find((ref) => open.every((other) => contains(ref, other))) ?? open.at(-1) ?? MAIN;
  // Before Git 2.44, -C also moves a branch that another worktree has checked out. A plain switch refuses.
  if (exists(local)) git("switch", BRANCH);
  git("switch", "--no-track", "-C", BRANCH, start);
  return open;
}

function sync() {
  const options = {
    upstream: { type: "string", default: "https://github.com/cursor/plugins.git" },
    "upstream-branch": { type: "string", default: "main" },
  };
  const { values } = parseArgs({ options });

  if (mergeHead()) {
    const branch = git("branch", "--show-current").trim();
    if (branch !== BRANCH) throw new Stop("check-failed", { check: "git status", output: `Another merge is in progress on ${branch || "a detached HEAD"}` });
    finishMerge();
  }
  refuseUncommitted(worktree(), "Commit, stash, or remove these first");

  git("fetch", "--no-tags", "--prune", "origin", `+refs/heads/main:refs/remotes/${MAIN}`, `+refs/heads/${BRANCH}*:refs/remotes/${PUSHED}*`);
  git("fetch", "--no-tags", values.upstream, values["upstream-branch"]);
  const tip = git("rev-parse", "FETCH_HEAD").trim();
  if (contains(MAIN, tip)) return { state: "up-to-date", upstream: tip };

  for (const ref of [...switchToSyncBranch(), MAIN, tip]) merge(ref);
  settle("chore(sync): update the version and the harness tree");

  const facts = {
    ...upstreamFacts(tip),
    branch: BRANCH,
    head: git("rev-parse", "HEAD").trim(),
    version: versionIn(git("show", `HEAD:${MANIFESTS[0]}`)),
  };
  for (const { script, args, state } of CHECKS) {
    const { status, output } = run(process.execPath, [join(ROOT, script), ...args]);
    if (status !== 0) throw new Stop(state, { ...facts, check: script, output });
  }
  return { state: "ready", ...facts };
}

let result;
try {
  result = sync();
} catch (error) {
  result = error.result ?? { state: "check-failed", check: "fork/sync.mjs", output: error.stack };
}
console.log(JSON.stringify(result));
if (result.state !== "up-to-date" && result.state !== "ready") process.exitCode = 1;
