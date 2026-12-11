import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, inject, it } from "vitest";
import { ALWAYS_LOADED_TOOLS, CLAUDE_ONLY_TOOLS, SHARED_AGENT_TOOLS } from "../src/claude-surface.ts";
import { SUPPORTED_SCHEMA_VERSION } from "../src/schema-guard.ts";
import { openDatabase } from "../vendor/codex/src/repository.ts";
import lock from "../vendor/codex-lock.json" with { type: "json" };
import { call, contextOf, createSandbox, pluginRoot, type Sandbox, scopeOf } from "./support/sandbox.ts";

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

describe("Claude plugin surface", () => {
	it("should vendor the pinned Codex files byte for byte", () => {
		for (const path of lock.paths) {
			const vendored = readFileSync(join(pluginRoot, "vendor", "codex", path));
			const digest = createHash("sha256").update(vendored).digest("hex");
			expect(digest, path).toBe((lock.files as Record<string, string>)[path]);
			const commit = (lock.overrides as Record<string, string>)[path] ?? lock.commit;
			const pinned = execFileSync("git", ["-C", lock.repository, "show", `${commit}:${path}`]);
			expect(Buffer.compare(vendored, pinned), path).toBe(0);
		}
	});

	it("should expose exactly the shared agent tools with Codex schemas, plus the Claude-specific action list and Questions dialog", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const claude = await sandbox.connect("claude");
		const codex = await sandbox.connect("codex");
		const claudeTools = (await claude.listTools()).tools;
		const codexTools = new Map((await codex.listTools()).tools.map((tool) => [tool.name, tool]));
		expect(claudeTools.map(({ name }) => name).sort()).toEqual(
			[...SHARED_AGENT_TOOLS, ...CLAUDE_ONLY_TOOLS].sort(),
		);
		for (const tool of claudeTools.filter(({ name }) =>
			(SHARED_AGENT_TOOLS as readonly string[]).includes(name),
		)) {
			const original = codexTools.get(tool.name);
			expect(
				{ description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations },
				tool.name,
			).toEqual({
				description: tool.name === "session_tasks_question_add" ? tool.description : original?.description,
				inputSchema: original?.inputSchema,
				annotations: original?.annotations,
			});
		}
		expect(claudeTools.find(({ name }) => name === "session_tasks_actions")?.annotations?.readOnlyHint).toBe(
			true,
		);
		expect(claudeTools.find(({ name }) => name === "session_tasks_question_add")?.description).toContain(
			"/session-tasks:questions",
		);
		expect((await claude.listResources()).resources).toEqual([]);
		const upfront = claudeTools
			.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === true)
			.map(({ name }) => name);
		expect(upfront.sort()).toEqual([...ALWAYS_LOADED_TOOLS].sort());
	});

	it("should support exactly the schema version the vendored core creates and refuse a newer database", () => {
		const probe = openDatabase(":memory:");
		expect(Number(probe.prepare("PRAGMA user_version").get()?.user_version)).toBe(SUPPORTED_SCHEMA_VERSION);
		probe.close();
		sandbox = createSandbox(inject("codexDist"));
		sandbox.hook("claude", { hook_event_name: "UserPromptSubmit", session_id: randomUUID(), prompt: "hi" });
		const db = new DatabaseSync(sandbox.database);
		db.exec(`PRAGMA user_version=${SUPPORTED_SCHEMA_VERSION + 1}`);
		db.close();
		const refused = sandbox.hook("claude", {
			hook_event_name: "UserPromptSubmit",
			session_id: randomUUID(),
			prompt: "hi",
		});
		expect(String(refused.systemMessage)).toContain(`schema version ${SUPPORTED_SCHEMA_VERSION + 1}`);
		expect(sandbox.query("SELECT COUNT(*) AS n FROM board")).toEqual([{ n: 1 }]);
	});

	it("should map Claude lifecycle sources and ignore subagent hooks", () => {
		sandbox = createSandbox(inject("codexDist"));
		const session = randomUUID();
		const root = sandbox.root("repo");
		const base = { session_id: session, cwd: root };
		const startup = sandbox.hook("claude", { ...base, hook_event_name: "SessionStart", source: "startup" });
		const scope = scopeOf(startup);
		const compact = sandbox.hook("claude", { ...base, hook_event_name: "SessionStart", source: "compact" });
		expect(scopeOf(compact)).toBe(scope);
		expect(contextOf(compact)).not.toContain("moment=");
		expect(
			scopeOf(sandbox.hook("claude", { ...base, hook_event_name: "SessionStart", source: "clear" })),
		).toBe(scope);
		expect(
			sandbox.hook("claude", { ...base, hook_event_name: "UserPromptSubmit", prompt: "hi", agent_id: "sub" }),
		).toEqual({});
		const resume = sandbox.hook("claude", {
			...base,
			hook_event_name: "UserPromptSubmit",
			prompt_id: randomUUID(),
			prompt: "/session-tasks:resume",
		});
		expect(contextOf(resume)).toContain("Session Tasks resume confirmed");
		expect(sandbox.query("SELECT thread_id FROM board")).toEqual([{ thread_id: `claude:${session}` }]);
	});

	it("should ask Claude to finish queued work at Stop and stop asking when the board is unchanged", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const session = randomUUID();
		const turn = randomUUID();
		const submitted = sandbox.hook("claude", {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			prompt_id: turn,
			prompt: "add a task",
		});
		const scope = scopeOf(submitted);
		expect(contextOf(submitted)).toContain("silently before sending a final answer");
		const stop = {
			hook_event_name: "Stop",
			session_id: session,
			prompt_id: turn,
		};
		expect(sandbox.hook("claude", stop)).toEqual({});
		const claude = await sandbox.connect("claude");
		await call(claude, "session_tasks_add", {
			scope,
			taskId: randomUUID(),
			input: { title: "Write the README" },
		});
		const first = sandbox.hook("claude", {
			...stop,
			stop_hook_active: false,
		});
		expect(first.decision).toBe("block");
		expect(String(first.reason)).toContain(`scope=${scope}`);
		expect(String(first.reason)).toContain("Do not send a chat message about this check");
		expect(String(first.reason)).toContain("Resume any unfinished authorized work");
		expect(String(first.reason)).toContain("mcp__plugin_session-tasks_session-tasks__session_tasks_list");
		expect(String(first.reason)).toContain("including a one-word acknowledgement");
		expect(
			sandbox.hook("claude", {
				...stop,
				stop_hook_active: true,
			}),
		).toEqual({});
	});

	it("should link a root only to an existing Codex project and propose matches from Codex chats", () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Linked");
		const root = sandbox.root("repo");
		sandbox.addCodexChat(project, root);
		expect(sandbox.cli(["suggest", "--root", root]).output).toMatchObject({
			candidates: [{ id: project, name: "Linked", chats: 1 }],
			linked: null,
		});
		expect(sandbox.cli(["link", "--root", root, "--project", "not-a-uuid"]).exitCode).toBe(2);
		expect(sandbox.cli(["link", "--root", root, "--project", randomUUID()]).exitCode).toBe(3);
		expect(sandbox.cli(["link", "--root", root, "--project", project]).exitCode).toBe(0);
		expect(sandbox.cli(["doctor", "--root", root]).output).toMatchObject({
			linkedProject: project,
			linkValid: true,
		});
		expect(sandbox.cli(["unlink", "--root", root]).output).toMatchObject({ unlinked: true });
		expect(sandbox.cli(["links"]).output).toEqual({ links: [] });
	});
});
