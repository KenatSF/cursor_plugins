// Sends a brief to DeepSeek's chat completions API and prints the answer, so a panel seat that only reads and
// reports can run on DeepSeek when the Task tool rejects the slug.
// Usage: node --disable-warning=ExperimentalWarning deepseek.ts [--model <id>] < brief.md
// Needs DEEPSEEK_API_KEY. Prints the final answer only, never the reasoning.

import { realpathSync } from "node:fs";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_MODEL = "deepseek-v4-pro";
export const ENDPOINT = "https://api.deepseek.com/chat/completions";

export async function askDeepSeek(
  prompt: string,
  {
    model = DEFAULT_MODEL,
    apiKey,
    fetch = globalThis.fetch,
  }: { model?: string; apiKey?: string; fetch?: typeof globalThis.fetch } = {},
): Promise<string> {
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY is not set");
  // No timeout: a thinking model can take minutes, and the API sends keep-alive lines while it works.
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream: false }),
  });
  if (!response.ok) {
    const detail = (await response.text()).replaceAll(apiKey, "***").trim().slice(0, 300);
    throw new Error(`${model} answered HTTP ${response.status}: ${detail}`);
  }
  const choice = (await response.json())?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string" || content.trim() === "") {
    throw new Error(`${model} returned no content (finish_reason: ${choice?.finish_reason ?? "none"})`);
  }
  return content;
}

async function main(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { model: { type: "string", default: DEFAULT_MODEL } } });
  const prompt = await text(process.stdin);
  if (prompt.trim() === "") throw new Error("no brief on stdin");
  const answer = await askDeepSeek(prompt, { model: values.model, apiKey: process.env.DEEPSEEK_API_KEY });
  process.stdout.write(answer.endsWith("\n") ? answer : `${answer}\n`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // fetch reports "fetch failed" and keeps the network reason in `cause`.
    const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
    process.stderr.write(`deepseek: ${error instanceof Error ? error.message : String(error)}${cause}\n`);
    process.exitCode = 1;
  });
}
