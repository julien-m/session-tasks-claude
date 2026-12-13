/** Runs the card-only turn using the locally authenticated Claude Code CLI. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clarificationTimeout } from "../vendor/codex/src/question-clarification.ts";

const output = z.object({ is_error: z.literal(false), result: z.string() });

export function claudeClarification(prompt: string): Promise<string | null> {
	const installedCli = join(homedir(), ".local", "bin", "claude");
	const binary = process.env.SESSION_TASKS_CLAUDE_CLI ?? (existsSync(installedCli) ? installedCli : "claude");
	const env = { ...process.env };
	delete env.CLAUDECODE;
	return new Promise((resolve) => {
		const child = execFile(
			binary,
			[
				"-p",
				"--setting-sources",
				"project",
				"--settings",
				'{"disableAllHooks":true,"disableAllPlugins":true}',
				"--disable-slash-commands",
				"--strict-mcp-config",
				"--mcp-config",
				'{"mcpServers":{}}',
				"--tools",
				"",
				"--no-session-persistence",
				"--model",
				"sonnet",
				"--output-format",
				"json",
			],
			{ cwd: tmpdir(), env, timeout: clarificationTimeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024 },
			(error, stdout) => {
				if (error) return resolve(null);
				try {
					const parsed = output.safeParse(JSON.parse(stdout));
					resolve(parsed.success ? parsed.data.result : null);
				} catch {
					resolve(null);
				}
			},
		);
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(prompt);
	});
}
