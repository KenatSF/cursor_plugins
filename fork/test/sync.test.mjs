import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const FORK = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "pstack/skills/one/SKILL.md";
const MIRROR = "harness/pstack/skills/one/SKILL.md";
const MANIFESTS = ["pstack/plugin.json", "pstack/.cursor-plugin/plugin.json"];

const GENERATOR = `
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
const [from, to] = ["pstack/skills/one/SKILL.md", "harness/pstack/skills/one/SKILL.md"];
if (readFileSync(from, "utf8").includes("ungeneratable")) { console.log("FAIL cannot generate"); process.exit(1); }
if (process.argv.includes("--check")) {
  if (!existsSync(to) || readFileSync(from, "utf8") !== readFileSync(to, "utf8")) { console.log("harness is out of date"); process.exit(1); }
} else {
  rmSync("harness/pstack", { recursive: true, force: true });
  cpSync("pstack/skills", "harness/pstack/skills", { recursive: true });
}
`;
const VALIDATOR = `
import { existsSync } from "node:fs";
if (existsSync("invalid.txt")) { console.error("invalid.txt exists"); process.exit(1); }
`;
const RULES = { rules: [{ id: "no-forbidden", why: "It is forbidden.", files: ["pstack/**"], noFileMatches: "forbidden" }] };

const manifest = (version, description = "old") => `${JSON.stringify({ name: "pstack", version, description, license: "MIT" }, null, 2)}\n`;
const manifests = (...args) => Object.fromEntries(MANIFESTS.map((path) => [path, manifest(...args)]));
const skill = (first, last = "last") => `${first}\n\nmiddle\n\nstill middle\n\n${last}\n`;
const skillAndHarness = (...args) => ({ [SKILL]: skill(...args), [MIRROR]: skill(...args) });

function repository(dir, env) {
  const git = (...args) => {
    const { status, stdout, stderr } = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
    assert.equal(status, 0, `git ${args.join(" ")}\n${stdout}${stderr}`);
    return stdout.trim();
  };
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  const commit = (files, message = "change") => {
    write(files);
    git("add", "--all");
    git("commit", "--quiet", "--message", message);
    return git("rev-parse", "HEAD");
  };
  const identify = () => {
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
  };
  return { dir, git, write, commit, identify, read: (path) => readFileSync(join(dir, path), "utf8") };
}

// `upstream` and `teammate` are clones that push to the two bare repositories. `fork` is the clone that runs the script.
function setUp(t) {
  const root = mkdtempSync(join(tmpdir(), "fork-sync-test-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(root, "gitconfig"), "");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_ALLOW_PROTOCOL: "file",
  };
  const [upstreamUrl, originUrl] = ["upstream.git", "origin.git"].map((name) => join(root, name));
  const top = repository(root, env);
  for (const url of [upstreamUrl, originUrl]) top.git("init", "--quiet", "--bare", "--initial-branch=main", url);

  const clone = (url, name) => {
    top.git("clone", "--quiet", url, join(root, name));
    const repo = repository(join(root, name), env);
    repo.identify();
    const publish = (files, message) => {
      const sha = repo.commit(files, message);
      repo.git("push", "--quiet", "origin", "HEAD");
      return sha;
    };
    return { ...repo, publish };
  };

  const upstream = clone(upstreamUrl, "upstream");
  upstream.git("switch", "--quiet", "-C", "main");
  upstream.publish({
    ".gitattributes": "* text=auto eol=lf\n",
    "README.md": "readme\n",
    "scripts/generate-pstack-harness-trees.mjs": GENERATOR,
    "scripts/validate-plugins.mjs": VALIDATOR,
    ...manifests("0.1.0"),
    ...skillAndHarness("first"),
  });

  const fork = clone(upstreamUrl, "fork");
  fork.git("remote", "set-url", "origin", originUrl);
  for (const file of ["check.mjs", "sync.mjs", "version.mjs"]) cpSync(join(FORK, file), join(fork.dir, "fork", file));
  fork.publish({ "fork/rules.json": JSON.stringify(RULES), ...manifests("1.0.0") });

  const remoteRefs = () => [upstreamUrl, originUrl].map((url) => top.git("ls-remote", url));
  const sync = (url = upstreamUrl) => {
    const before = remoteRefs();
    const args = [join(fork.dir, "fork/sync.mjs"), "--upstream", url];
    const { status, stdout } = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    const result = JSON.parse(stdout.trimEnd().split("\n").at(-1));
    assert.equal(status, ["ready", "up-to-date"].includes(result.state) ? 0 : 1, stdout);
    assert.deepEqual(remoteRefs(), before, "the script must never push");
    return result;
  };
  const head = () => fork.git("rev-parse", "HEAD");
  const versions = () => MANIFESTS.map((path) => JSON.parse(fork.read(path)).version);
  const assertSettled = () => {
    assert.equal(fork.git("status", "--porcelain"), "");
    assert.equal(fork.read(MIRROR), fork.read(SKILL));
  };
  return { upstream, fork, sync, head, versions, assertSettled, teammate: () => clone(originUrl, "teammate") };
}

test("up to date changes nothing", (t) => {
  const { fork, sync, head } = setUp(t);
  const before = head();
  assert.equal(sync().state, "up-to-date");
  assert.equal(head(), before);
  assert.equal(fork.git("branch", "--format=%(refname:short)"), "main");
});

test("a clean merge outside pstack is ready with the same version", (t) => {
  const { upstream, fork, sync, head, versions, assertSettled } = setUp(t);
  const main = head();
  upstream.publish({ "third_party/a.txt": "a\n" });
  const tip = upstream.publish({ "third_party/b.txt": "b\n" });

  const result = sync();
  assert.deepEqual(
    { ...result, head: undefined },
    { state: "ready", upstream: tip, commits: 2, pstackCommits: [], branch: "sync/upstream", version: "1.0.0", head: undefined },
  );
  assert.equal(result.head, head());
  assert.equal(fork.git("branch", "--show-current"), "sync/upstream");
  assert.equal(fork.git("log", "-1", "--format=%P%n%s"), `${main} ${tip}\nchore(sync): merge 2 commits from cursor/plugins`);
  assert.deepEqual(versions(), ["1.0.0", "1.0.0"]);
  assertSettled();
});

test("a version conflict keeps the fork's number, bumps it, and merges the rest of the manifest", (t) => {
  const { upstream, fork, sync, versions, assertSettled } = setUp(t);
  const tip = upstream.publish({ ...manifests("0.2.0", "new"), ...skillAndHarness("upstream first") }, "release 0.2.0");

  const result = sync();
  assert.equal(result.state, "ready");
  assert.deepEqual(result.pstackCommits, [`${upstream.git("rev-parse", "--short", tip)} release 0.2.0`]);
  assert.deepEqual(versions(), ["1.0.1", "1.0.1"]);
  assert.deepEqual(MANIFESTS.map(fork.read), [manifest("1.0.1", "new"), manifest("1.0.1", "new")]);
  assertSettled();
});

test("an upstream release with no other pstack change leaves the version alone", (t) => {
  const { upstream, sync, versions } = setUp(t);
  upstream.publish(manifests("9.0.0"));
  assert.equal(sync().state, "ready");
  assert.deepEqual(versions(), ["1.0.0", "1.0.0"]);
});

test("an upstream version that merges without a conflict does not replace the fork's", (t) => {
  const { upstream, sync, versions } = setUp(t);
  upstream.publish(manifests("1.0.0"));
  assert.equal(sync().state, "ready");
  upstream.publish(manifests("2.0.0"));
  assert.equal(sync().state, "ready");
  assert.deepEqual(versions(), ["1.0.0", "1.0.0"]);
});

test("a manifest conflict outside the version is reported", (t) => {
  const { upstream, fork, sync, versions } = setUp(t);
  fork.publish(manifests("1.0.0", "ours"));
  upstream.publish(manifests("0.2.0", "theirs"));
  const conflict = sync();
  assert.equal(conflict.state, "conflict");
  assert.deepEqual(conflict.files.toSorted(), MANIFESTS.toSorted());

  fork.write(manifests("0.2.0", "both"));
  fork.git("add", "--all");
  assert.equal(sync().state, "ready");
  assert.deepEqual(versions(), ["1.0.1", "1.0.1"]);
});

test("a harness conflict is regenerated", (t) => {
  const { upstream, fork, sync, assertSettled } = setUp(t);
  fork.publish({ [SKILL]: skill("first", "fork last"), [MIRROR]: `generated by the fork\n` });
  upstream.publish({ [SKILL]: skill("upstream first"), [MIRROR]: `generated by upstream\n` });
  assert.equal(sync().state, "ready");
  assert.equal(fork.read(SKILL), skill("upstream first", "fork last"));
  assertSettled();
});

test("a harness that merged cleanly but wrongly is regenerated", (t) => {
  const { upstream, sync, assertSettled } = setUp(t);
  upstream.publish({ [SKILL]: skill("upstream first") });
  assert.equal(sync().state, "ready");
  assertSettled();
});

test("a real conflict is reported until the operator resolves and stages it", (t) => {
  const { upstream, fork, sync, head, versions, assertSettled } = setUp(t);
  fork.publish(skillAndHarness("fork first"));
  const main = head();
  const tip = upstream.publish({ ...manifests("0.2.0"), ...skillAndHarness("upstream first") });

  const conflict = { state: "conflict", merging: "upstream", files: [SKILL], upstream: tip, commits: 1 };
  const reported = () => {
    const { pstackCommits, ...result } = sync();
    assert.equal(pstackCommits.length, 1);
    return result;
  };
  assert.deepEqual(reported(), conflict);
  assert.deepEqual(reported(), conflict);

  fork.git("add", SKILL);
  assert.deepEqual(reported(), conflict, "a staged file still has conflict markers");

  fork.write({ [SKILL]: skill("both first") });
  fork.git("add", SKILL);
  fork.write({ [SKILL]: skill("both first, not staged") });
  assert.equal(sync().check, "git status");
  assert.equal(head(), main, "nothing is committed before the resolution is complete");

  fork.git("add", SKILL);
  assert.equal(sync().state, "ready");
  assert.equal(fork.read(SKILL), skill("both first, not staged"));
  assert.deepEqual(versions(), ["1.0.1", "1.0.1"]);
  assert.equal(fork.git("log", "-1", "--format=%P"), `${main} ${tip}`);
  assertSettled();
});

test("text that looks like a conflict marker is allowed when upstream wrote it", (t) => {
  const { upstream, fork, sync } = setUp(t);
  fork.publish({ "README.md": "fork readme\n" });
  upstream.publish({ "README.md": "Heading\n=======\n", "docs.md": "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n" });
  assert.deepEqual(sync().files, ["README.md"]);
  fork.write({ "README.md": "Fork heading\n=======\n" });
  fork.git("add", "README.md");
  assert.equal(sync().state, "ready");
});

test("a clean merge that breaks a rule is reported, and a fix reaches ready", (t) => {
  const { upstream, fork, sync, versions, assertSettled } = setUp(t);
  upstream.publish(skillAndHarness("forbidden"));
  const result = sync();
  assert.equal(result.state, "rule-broken");
  assert.match(result.output, /FAIL no-forbidden pstack\/skills\/one\/SKILL\.md/);

  fork.commit({ [SKILL]: skill("allowed") });
  assert.equal(sync().state, "ready");
  assert.deepEqual(versions(), ["1.0.1", "1.0.1"]);
  assertSettled();
});

test("a failed validation is reported", (t) => {
  const { upstream, sync } = setUp(t);
  upstream.publish({ "invalid.txt": "" });
  const result = sync();
  assert.equal(result.state, "check-failed");
  assert.equal(result.check, "scripts/validate-plugins.mjs");
  assert.match(result.output, /invalid\.txt exists/);
});

test("a failed generator leaves the merge open until the source is fixed", (t) => {
  const { upstream, fork, sync, assertSettled } = setUp(t);
  upstream.publish({ [SKILL]: skill("ungeneratable") });
  const result = sync();
  assert.equal(result.state, "check-failed");
  assert.match(result.output, /cannot generate/);

  fork.write({ [SKILL]: skill("generatable") });
  fork.git("add", SKILL);
  assert.equal(sync().state, "ready");
  assertSettled();
});

test("a second run gives the same commit", (t) => {
  const { upstream, sync, head } = setUp(t);
  upstream.publish({ ...manifests("0.2.0"), ...skillAndHarness("upstream first") });
  assert.equal(sync().state, "ready");
  const first = head();
  assert.equal(sync().state, "ready");
  assert.equal(head(), first);
});

test("the branch that the operator was on keeps its commits", (t) => {
  const { upstream, fork, sync, head } = setUp(t);
  fork.git("switch", "--quiet", "--create", "feature");
  const feature = fork.commit({ "feature.txt": "feature\n" });
  upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().state, "ready");
  assert.equal(fork.git("rev-parse", "feature"), feature);
  assert.notEqual(head(), feature);
  assert.equal(existsSync(join(fork.dir, "feature.txt")), false);
});

test("a dirty tree is refused", (t) => {
  const { upstream, fork, sync, head } = setUp(t);
  const before = head();
  upstream.publish({ "README.md": "upstream\n" });
  for (const path of ["README.md", "harness/pstack/untracked.txt"]) {
    fork.write({ [path]: "mine\n" });
    const result = sync();
    assert.equal(result.state, "check-failed");
    assert.ok(result.output.includes(path), result.output);
    assert.equal(fork.read(path), "mine\n");
    fork.git("stash", "--include-untracked", "--quiet");
  }
  assert.equal(head(), before);
  assert.equal(fork.git("branch", "--show-current"), "main");
});

test("a merge on another branch is left alone", (t) => {
  const { upstream, fork, sync, head } = setUp(t);
  fork.git("switch", "--quiet", "--create", "feature");
  fork.commit({ "feature.txt": "feature\n" });
  fork.git("switch", "--quiet", "main");
  fork.git("merge", "--quiet", "--no-ff", "--no-commit", "feature");
  const before = head();
  upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().state, "check-failed");
  assert.equal(head(), before);
  assert.equal(fork.git("rev-parse", "MERGE_HEAD"), fork.git("rev-parse", "feature"));
});

test("an unpushed sync branch continues when upstream and main move", (t) => {
  const { upstream, fork, sync, versions, teammate, assertSettled } = setUp(t);
  upstream.publish(skillAndHarness("upstream first"));
  assert.equal(sync().state, "ready");
  const mine = fork.commit({ "note.txt": "note\n" });

  teammate().publish({ ...manifests("1.0.1"), "teammate.txt": "teammate\n" });
  const tip = upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().state, "ready");
  for (const commit of [mine, tip, "origin/main"]) fork.git("merge-base", "--is-ancestor", commit, "HEAD");
  assert.deepEqual(versions(), ["1.0.2", "1.0.2"], "main took 1.0.1");
  assertSettled();
});

test("a pushed sync branch continues in a clone that does not have it", (t) => {
  const { upstream, fork, sync, head, teammate } = setUp(t);
  upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().state, "ready");
  const mate = teammate();
  mate.git("fetch", "--quiet", fork.dir, "sync/upstream:sync/upstream");
  mate.git("switch", "--quiet", "sync/upstream");
  const theirs = mate.publish({ "teammate.txt": "teammate\n" });

  assert.equal(sync().state, "ready");
  assert.equal(head(), theirs, "the local branch was behind the pushed one");

  fork.git("switch", "--quiet", "main");
  fork.git("branch", "--quiet", "-D", "sync/upstream");
  assert.equal(sync().state, "ready");
  assert.equal(head(), theirs);

  const mine = fork.commit({ "mine.txt": "mine\n" });
  const alsoTheirs = mate.publish({ "teammate.txt": "teammate again\n" });
  assert.equal(sync().state, "ready");
  for (const commit of [mine, alsoTheirs]) fork.git("merge-base", "--is-ancestor", commit, "HEAD");
});

test("a conflict with main is reported first, then the upstream merge continues", (t) => {
  const { upstream, fork, sync, teammate, assertSettled } = setUp(t);
  upstream.publish(skillAndHarness("upstream first"));
  assert.equal(sync().state, "ready");
  teammate().publish({ ...manifests("1.1.0"), ...skillAndHarness("main first") });
  const tip = upstream.publish({ "third_party/a.txt": "a\n" });

  const conflict = sync();
  assert.deepEqual(conflict, { state: "conflict", merging: "origin/main", files: [SKILL] });
  fork.write({ [SKILL]: skill("both first") });
  fork.git("add", SKILL);
  const result = sync();
  assert.equal(result.state, "ready");
  assert.equal(result.version, "1.1.1");
  fork.git("merge-base", "--is-ancestor", tip, "HEAD");
  assertSettled();
});

test("the next sync starts from main after the last one was merged", (t) => {
  const { upstream, fork, sync, head } = setUp(t);
  upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().state, "ready");
  fork.git("switch", "--quiet", "main");
  fork.git("merge", "--quiet", "--no-ff", "--no-edit", "sync/upstream");
  fork.git("push", "--quiet", "origin", "main");
  const main = head();
  assert.equal(sync().state, "up-to-date");
  assert.equal(fork.git("branch", "--show-current"), "main");

  const tip = upstream.publish({ "third_party/b.txt": "b\n" });
  assert.equal(sync().commits, 1);
  assert.equal(fork.git("log", "-1", "--format=%P"), `${main} ${tip}`);
});

test("a sync branch that another worktree has checked out is left alone", (t) => {
  const { upstream, fork, sync } = setUp(t);
  fork.git("worktree", "add", "--quiet", "-b", "sync/upstream", join(fork.dir, "../other"));
  const before = fork.git("rev-parse", "sync/upstream");
  upstream.publish({ "third_party/a.txt": "a\n" });
  assert.equal(sync().check, "git switch");
  assert.equal(fork.git("rev-parse", "sync/upstream"), before);
});

test("an unreachable upstream is reported", (t) => {
  const { fork, sync, head } = setUp(t);
  const before = head();
  const { state, check } = sync(join(fork.dir, "../missing.git"));
  assert.deepEqual({ state, check }, { state: "check-failed", check: "git fetch" });
  assert.equal(head(), before);
});
