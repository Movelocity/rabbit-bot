import { execFile } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCodexBin } from "../../ops/codex.ts";

// Do not inherit the foreground UFA bridge, workspace, thread or user tools.
export async function reflectOnce(prompt: string, model: string, bin?: string, signal?: AbortSignal) {
  const exe = resolveCodexBin(bin);
  if (!exe) throw Error("Codex unavailable");
  const cwd = await mkdtemp(join(tmpdir(), "rb-reflect-"));
  const env: NodeJS.ProcessEnv = {};
  for (const k of [
    "PATH",
    "HOME",
    "CODEX_HOME",
    "TMPDIR",
    "LANG",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
  ])
    env[k] = process.env[k];
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const cli = execFile(
        exe,
        [
          "exec",
          "--json",
          "--ephemeral",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--no-subagents",
          "--sandbox",
          "read-only",
          ...["shell_tool", "unified_exec", "apps", "plugins", "shell_snapshot"].flatMap((f) => ["--disable", f]),
          "-c",
          'web_search="disabled"',
          "-c",
          'model_reasoning_effort="low"',
          ...(model ? ["-m", model] : []),
          "-",
        ],
        { cwd, env, signal, timeout: 90000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
        (err, out) => (err ? reject(Error("reflection failed")) : resolve(out)),
      );
      cli.stdin?.on("error", () => {});
      cli.stdin?.end(prompt);
    });
    let text = "",
      cacheHit = 0,
      cacheMiss = 0,
      outTokens = 0,
      done = false;
    for (const line of output.trim().split("\n")) {
      const event = JSON.parse(line);
      if (event.type === "item.completed" && event.item.type === "agent_message") text = event.item.text;
      if (event.type === "turn.completed" && event.usage) {
        cacheHit = event.usage.cached_input_tokens ?? 0;
        cacheMiss = event.usage.input_tokens - cacheHit;
        outTokens = event.usage.output_tokens;
        done = true;
      }
    }
    if (!done || ![cacheHit, cacheMiss, outTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
      throw Error("missing usage");
    return { text, cacheHit, cacheMiss, outTokens };
  } finally {
    await rmdir(cwd).catch(() => {});
  }
}
