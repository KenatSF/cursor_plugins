import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { askDeepSeek } from "../deepseek.ts";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "deepseek.ts");

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

const answer = (content: string) => ({
  choices: [{ finish_reason: "stop", message: { role: "assistant", reasoning_content: "private reasoning", content } }],
});

test("posts the brief to DeepSeek and returns only the answer", async () => {
  const { calls, fetch } = fakeFetch(200, answer("No findings."));
  assert.equal(await askDeepSeek("Review this diff.", { apiKey: "sk-test", fetch }), "No findings.");
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, "https://api.deepseek.com/chat/completions");
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { "Content-Type": "application/json", Authorization: "Bearer sk-test" });
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: "deepseek-v4-pro",
    messages: [{ role: "user", content: "Review this diff." }],
    stream: false,
  });
});

test("sends the model it is given", async () => {
  const { calls, fetch } = fakeFetch(200, answer("ok"));
  await askDeepSeek("brief", { model: "deepseek-v4-flash", apiKey: "sk-test", fetch });
  assert.equal(JSON.parse(String(calls[0].init.body)).model, "deepseek-v4-flash");
});

test("a rejected request throws with the status and without the key", async () => {
  const { fetch } = fakeFetch(401, { error: { message: "Authentication Fails, key sk-test is invalid" } });
  await assert.rejects(askDeepSeek("brief", { apiKey: "sk-test", fetch }), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /Authentication Fails/);
    assert.doesNotMatch(error.message, /sk-test/);
    return true;
  });
});

test("a missing key throws before any request", async () => {
  const { calls, fetch } = fakeFetch(200, answer("unused"));
  await assert.rejects(askDeepSeek("brief", { apiKey: undefined, fetch }), /DEEPSEEK_API_KEY/);
  await assert.rejects(askDeepSeek("brief", { apiKey: "", fetch }), /DEEPSEEK_API_KEY/);
  assert.equal(calls.length, 0);
});

test("an empty answer throws", async () => {
  const { fetch } = fakeFetch(200, { choices: [{ finish_reason: "length", message: { content: "" } }] });
  await assert.rejects(askDeepSeek("brief", { apiKey: "sk-test", fetch }), /no content \(finish_reason: length\)/);
});

test("the CLI exits 1 and names the variable when the key is missing", () => {
  const { DEEPSEEK_API_KEY: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script], {
    input: "Review this diff.",
    encoding: "utf8",
    env,
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^deepseek: DEEPSEEK_API_KEY is not set$/m);
});
