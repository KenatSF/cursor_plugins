#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { MANIFESTS, isNewer } from "./version.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Each check returns what is wrong with one file, or nothing.
const CHECKS = {
  json({ path, equals }, text) {
    const value = path.split(".").reduce((node, key) => node?.[key], JSON.parse(text));
    if (!isDeepStrictEqual(value, equals)) return `${path} is ${JSON.stringify(value)}, not ${JSON.stringify(equals)}`;
  },
  everyFileMatches(source, text) {
    if (!new RegExp(source).test(text)) return `nothing matches /${source}/`;
  },
  noFileMatches(source, text) {
    const match = new RegExp(source).exec(text);
    if (match) return `line ${text.slice(0, match.index).split("\n").length} has ${JSON.stringify(match[0])}`;
  },
  minVersion(minimum, text) {
    const { version } = JSON.parse(text);
    if (isNewer(minimum, version)) return `version is ${version}, below ${minimum}`;
  },
};

function read(file) {
  return readFileSync(join(ROOT, file), "utf8");
}

function filesOf(glob) {
  return globSync(glob, { cwd: ROOT })
    .filter((path) => statSync(join(ROOT, path)).isFile())
    .map((path) => path.split(sep).join("/"));
}

function attempt(check) {
  try {
    return check();
  } catch (error) {
    return error.message;
  }
}

function checkRule(rule) {
  const kinds = Object.keys(CHECKS).filter((kind) => kind in rule);
  if (kinds.length !== 1) return [{ file: "fork/rules.json", problem: `the rule needs exactly one check, not ${kinds.length}` }];
  const [kind] = kinds;
  const except = new Set((rule.except ?? []).flatMap(filesOf));
  return rule.files.flatMap((glob) => {
    const files = filesOf(glob);
    if (files.length === 0) return [{ file: glob, problem: "no file matches this glob" }];
    return files
      .filter((file) => !except.has(file))
      .map((file) => ({ file, problem: attempt(() => CHECKS[kind](rule[kind], read(file))) }))
      .filter(({ problem }) => problem);
  });
}

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 26 });
}

function checkVersionBump(base) {
  const changed = git("diff", "--name-only", base, "--", "pstack") + git("ls-files", "--others", "--exclude-standard", "--", "pstack");
  if (!changed) return [];
  return MANIFESTS.map((file) => {
    const problem = attempt(() => {
      const [now, before] = [read(file), git("show", `${base}:${file}`)].map((text) => JSON.parse(text).version);
      if (!isNewer(now, before)) return `version is ${now}, not above ${before} at ${base}`;
    });
    return { file, problem };
  }).filter(({ problem }) => problem);
}

const { base } = parseArgs({ options: { base: { type: "string" } } }).values;
const { rules } = JSON.parse(read("fork/rules.json"));
const broken = rules.flatMap((rule) => checkRule(rule).map((found) => ({ ...rule, ...found })));
if (base) {
  const why = "Installed copies pick up a pstack change only when its version goes up.";
  broken.push(...checkVersionBump(base).map((found) => ({ id: "version-bump", why, ...found })));
}

for (const { id, file, problem, why } of broken) console.log(`FAIL ${id} ${file}: ${problem}. ${why}`);
if (broken.length > 0) process.exitCode = 1;
else console.log(`${rules.length} fork rules hold.`);
