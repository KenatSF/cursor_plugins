import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const COPIED = ["pstack", "fork", ".claude-plugin", ".cursor-plugin", ".gitattributes"];

function copyOfRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "fork-check-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const path of COPIED) cpSync(join(ROOT, path), join(root, path), { recursive: true });
  return root;
}

function check(root, ...args) {
  const { status, stdout } = spawnSync(process.execPath, [join(root, "fork/check.mjs"), ...args], { encoding: "utf8" });
  const failures = stdout.split("\n").filter((line) => line.startsWith("FAIL "));
  return { status, failures };
}

function edit(root, file, from, to) {
  const before = readFileSync(join(root, file), "utf8");
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${file} has no ${from}`);
  writeFileSync(join(root, file), after);
}

function append(root, file, text) {
  writeFileSync(join(root, file), `${readFileSync(join(root, file), "utf8")}${text}\n`);
}

function assertBroken(root, id, file) {
  const { status, failures } = check(root);
  assert.equal(status, 1);
  assert.equal(failures.length, 1, failures.join("\n"));
  assert.ok(failures[0].startsWith(`FAIL ${id} ${file}: `), failures[0]);
}

test("the repository keeps every rule", () => {
  assert.deepEqual(check(ROOT), { status: 0, failures: [] });
});

const EDITS = [
  ["marketplace-name", ".claude-plugin/marketplace.json", "marketplace-plugins", "cursor-plugins"],
  ["marketplace-name", ".cursor-plugin/marketplace.json", "marketplace-plugins", "cursor-plugins"],
  ["manual-skills", "pstack/skills/tdd/SKILL.md", "disable-model-invocation: true\n", ""],
  ["manual-skills", "pstack/skills/tdd/SKILL.md", "disable-model-invocation: true", "disable-model-invocation: false"],
  ["no-gemini", "pstack/skills/swarm/SKILL.md", "claude-opus-5-6-high-fast", "gemini-4-neon-xhigh"],
  ["no-gemini", "pstack/README.md", /opus 5\.6/, "Gemini 4"],
  ["no-gemini", "pstack/.cursor-plugin/plugin.json", "go deep first", "go deep with gemini-4"],
  ["deepseek-seat", "pstack/skills/arena/SKILL.md", /deepseek-v4-pro/g, "gpt-6"],
  ["deepseek-seat", "pstack/skills/poteto-mode/SKILL.md", /deepseek-v4-pro/g, "gpt-6"],
  ["deepseek-seat", "pstack/skills/setup-pstack/SKILL.md", /deepseek-v4-pro/g, "gpt-6"],
  ["opus-floor", "pstack/agents/poteto-agent.md", "claude-opus-5-6-", "claude-opus-5-5-"],
  ["own-version", "pstack/plugin.json", /"version": ".*"/, '"version": "0.99.9"'],
  ["own-version", "pstack/.cursor-plugin/plugin.json", /"version": ".*"/, '"version": "0.99.9"'],
  ["lf-endings", ".gitattributes", "* text=auto eol=lf", "# * text=auto eol=lf"],
];
for (const [id, file, from, to] of EDITS) {
  test(`${id} fails when ${file} has ${JSON.stringify(to)}`, (t) => {
    const root = copyOfRepo(t);
    edit(root, file, from, to);
    assertBroken(root, id, file);
  });
}

test("manual-skills reads the frontmatter, not the body", (t) => {
  const root = copyOfRepo(t);
  edit(root, "pstack/skills/tdd/SKILL.md", "disable-model-invocation: true\n", "");
  append(root, "pstack/skills/tdd/SKILL.md", "---\ndisable-model-invocation: true");
  assertBroken(root, "manual-skills", "pstack/skills/tdd/SKILL.md");
});

for (const slug of ["claude-opus-4-1-20250805", "claude-opus-5", "claude-opus-5-high-fast", "claude-opus-5-0", "claude-opus-5-20260101"]) {
  test(`opus-floor rejects ${slug}`, (t) => {
    const root = copyOfRepo(t);
    append(root, "pstack/README.md", slug);
    assertBroken(root, "opus-floor", "pstack/README.md");
  });
}

test("opus-floor accepts newer models", (t) => {
  const root = copyOfRepo(t);
  for (const slug of ["claude-opus-5-7-xhigh-fast", "claude-opus-5-10", "claude-opus-6-0-high", "claude-opus-6", "claude-opus-10-1"]) {
    append(root, "pstack/README.md", slug);
  }
  assert.deepEqual(check(root), { status: 0, failures: [] });
});

test("a rule fails when its file has moved", (t) => {
  const root = copyOfRepo(t);
  renameSync(join(root, "pstack/skills/arena"), join(root, "pstack/skills/panel"));
  edit(root, "pstack/skills/panel/SKILL.md", "name: arena", "name: panel");
  assertBroken(root, "deepseek-seat", "pstack/skills/arena/SKILL.md");
});

test("a rule with a misspelled check fails", (t) => {
  const root = copyOfRepo(t);
  edit(root, "fork/rules.json", '"minVersion"', '"minversion"');
  assertBroken(root, "own-version", "fork/rules.json");
});

function commitBase(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("add", "--all");
  git("commit", "--quiet", "--message", "base");
}

function setVersion(root, file, version) {
  edit(root, file, /"version": ".*"/, `"version": "${version}"`);
}

test("version-bump asks for a newer version only when pstack changes", (t) => {
  const root = copyOfRepo(t);
  const [open, cursor] = ["pstack/plugin.json", "pstack/.cursor-plugin/plugin.json"];
  const failingFiles = () => check(root, "--base", "HEAD").failures.map((line) => line.split(" ").slice(1, 3).join(" "));
  setVersion(root, open, "1.9.0");
  setVersion(root, cursor, "1.9.0");
  commitBase(root);

  append(root, ".gitattributes", "# not pstack");
  assert.deepEqual(failingFiles(), []);

  writeFileSync(join(root, "pstack/new.md"), "new\n");
  assert.deepEqual(failingFiles(), [`version-bump ${open}:`, `version-bump ${cursor}:`]);

  setVersion(root, open, "1.10.0");
  assert.deepEqual(failingFiles(), [`version-bump ${cursor}:`]);

  setVersion(root, cursor, "1.8.9");
  assert.deepEqual(failingFiles(), [`version-bump ${cursor}:`]);

  setVersion(root, cursor, "1.10.0");
  assert.deepEqual(check(root, "--base", "HEAD"), { status: 0, failures: [] });
});

test("version-bump fails when the base does not exist", (t) => {
  const root = copyOfRepo(t);
  commitBase(root);
  assert.notEqual(check(root, "--base", "no-such-ref").status, 0);
});
