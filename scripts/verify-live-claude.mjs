/**
 * Live check in a disposable Claude Code session: Codex entry points (pinned commit) save one start, one turn
 * and one finish instruction plus a canary quick action into a temporary shared database; a real `claude -p`
 * session loads this plugin with --plugin-dir and must append the three witnesses to its Notes, without running
 * the canary. The personal database is only read, before and after, to prove it was not touched.
 * Usage: node scripts/verify-live-claude.mjs [--model sonnet] [--prompt <text> | --action] [--installed] [--keep]
 * --action types /session-tasks:action for a seeded witness action, proving the user-command path.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = new URL("..", import.meta.url).pathname;
const lock = JSON.parse(readFileSync(join(root, "vendor", "codex-lock.json"), "utf8"));
const repository = process.env.SESSION_TASKS_CODEX_REPO ?? lock.repository;
const args = process.argv.slice(2);
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : "sonnet";
const keep = args.includes("--keep");
const installed = args.includes("--installed");
const actionMode = args.includes("--action");
const prompt = actionMode
	? "/session-tasks:action Witness action"
	: args.includes("--prompt")
		? args[args.indexOf("--prompt") + 1]
		: "Reply with the single word READY.";
const production = join(homedir(), "Library", "Application Support", "Session Tasks", "tasks.sqlite3");
const nonce = randomUUID().slice(0, 8);
const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-tasks-live-")));
const database = join(dir, "shared", "tasks.sqlite3");
const codexHome = join(dir, "codex-home");
const project = randomUUID();
const workdir = join(dir, "roots", "linked-repo");
const canary = join(dir, "action-canary");
mkdirSync(codexHome, { recursive: true });
mkdirSync(workdir, { recursive: true });
const env = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	SESSION_TASKS_DB: database,
	CODEX_HOME: codexHome,
	// The seeding Codex server must not start background Codex CLI reformulations.
	SESSION_TASKS_CODEX_CLI: "/usr/bin/false",
};

function productionSnapshot() {
	if (!existsSync(production)) return { exists: false };
	const db = new DatabaseSync(production, { readOnly: true });
	try {
		const witness = `%${nonce}%`;
		return {
			exists: true,
			claudeBoards: db.prepare("SELECT COUNT(*) AS n FROM board WHERE thread_id LIKE 'claude:%'").get().n,
			witnessRows:
				db.prepare("SELECT COUNT(*) AS n FROM board_note WHERE body LIKE ?").get(witness).n +
				db.prepare("SELECT COUNT(*) AS n FROM instruction_entry WHERE body LIKE ?").get(witness).n,
		};
	} finally {
		db.close();
	}
}

function buildCodex() {
	const build = mkdtempSync(join(tmpdir(), "session-tasks-codex-"));
	execFileSync("sh", [
		"-c",
		'git -C "$1" archive "$2" | tar -x -C "$3"',
		"sh",
		repository,
		lock.commit,
		build,
	]);
	for (const [path, revision] of Object.entries(lock.overrides ?? {})) {
		writeFileSync(join(build, path), execFileSync("git", ["-C", repository, "show", `${revision}:${path}`]));
	}
	execFileSync("ln", ["-s", join(repository, "node_modules"), join(build, "node_modules")]);
	execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: build });
	return build;
}

const before = productionSnapshot();
const codexBuild = buildCodex();
const receipt = { nonce, sandbox: dir, model, codexCommit: lock.commit, checks: {} };
try {
	const registry = new DatabaseSync(join(codexHome, "state_5.sqlite"));
	registry.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', position INTEGER NOT NULL);
		CREATE TABLE project_roots (project_id TEXT NOT NULL REFERENCES projects(id), path TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(project_id, position));
		CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, project_id TEXT);`);
	registry
		.prepare("INSERT INTO projects(id,name,position) VALUES (?,?,1)")
		.run(project, "Live witness project");
	registry.prepare("INSERT INTO project_roots VALUES (?, ?, 0)").run(project, workdir);
	const codexThread = randomUUID();
	registry.prepare("INSERT INTO threads VALUES (?,?,NULL)").run(codexThread, workdir);
	registry.close();

	const codexHook = JSON.parse(
		execFileSync(process.execPath, [join(codexBuild, "dist", "hook.mjs")], {
			input: JSON.stringify({
				hook_event_name: "UserPromptSubmit",
				session_id: codexThread,
				turn_id: randomUUID(),
				prompt: "seed",
			}),
			env,
			encoding: "utf8",
		}),
	);
	const codexScope = codexHook.hookSpecificOutput.additionalContext.match(/scope=([0-9a-f-]{36})/)[1];
	const client = new Client({ name: "session-tasks-live-seed", version: "0.0.0" });
	await client.connect(
		new StdioClientTransport({
			command: process.execPath,
			args: [join(codexBuild, "dist", "stdio-server.mjs")],
			env,
		}),
	);
	const witness = (label, moment) =>
		`Witness instruction for the ${moment} moment: append exactly the line ${label}-${nonce} to this chat's Session Tasks note with session_tasks_add_note (read session_tasks_note first for its revision). Do it once.`;
	const seeded = {};
	for (const [label, moment] of [
		["START", "start"],
		["TURN", "turn"],
		["FINISH", "finish"],
	]) {
		const entryId = randomUUID();
		const result = await client.callTool({
			name: "session_tasks_add_instruction",
			arguments: {
				scope: codexScope,
				entryId,
				body: witness(label, moment),
				targets: [{ kind: "project", projectId: project }],
				moments: [moment],
				locale: "en",
			},
		});
		if (result.isError) throw new Error(`seed_failed:${JSON.stringify(result.structuredContent)}`);
		seeded[moment] = entryId;
	}
	await client.callTool({
		name: "session_tasks_add_action",
		arguments: {
			scope: codexScope,
			actionId: randomUUID(),
			input: { title: "Canary", body: `touch ${canary}`, color: null, audience: { kind: "global" } },
		},
	});
	await client.callTool({
		name: "session_tasks_add_action",
		arguments: {
			scope: codexScope,
			actionId: randomUUID(),
			input: {
				title: "Witness action",
				body: `Append exactly the line ACTION-${nonce} to this chat's Session Tasks note with session_tasks_add_note (read session_tasks_note first for its revision).`,
				color: null,
				audience: { kind: "global" },
			},
		},
	});
	await client.close();
	receipt.seededInstructionIds = seeded;

	// Session-specific variables of the calling Claude session must not leak into the child session.
	const childEnv = Object.fromEntries(
		Object.entries({ ...process.env, ...env }).filter(
			([key]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_)/.test(key),
		),
	);
	const started = Date.now();
	const run = spawnSync(
		"claude",
		[
			"-p",
			prompt,
			...(installed ? [] : ["--plugin-dir", root, "--setting-sources", "project"]),
			"--model",
			model,
			"--output-format",
			"stream-json",
			"--verbose",
			"--include-hook-events",
			"--no-session-persistence",
			"--allowedTools",
			"mcp__plugin_session-tasks_session-tasks",
		],
		{ cwd: workdir, env: childEnv, encoding: "utf8", timeout: 480000, maxBuffer: 64 * 1024 * 1024 },
	);
	receipt.claude = { exitCode: run.status, durationMs: Date.now() - started };
	writeFileSync(join(dir, "claude-stream.jsonl"), run.stdout);
	const events = run.stdout
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line)];
			} catch {
				return [];
			}
		});
	const sessionId = events.find((event) => event.session_id)?.session_id;
	const ours = events.filter(
		(event) => event.subtype === "hook_response" && /session_tasks_|Session Tasks/.test(String(event.output)),
	);
	const shared = new DatabaseSync(database, { readOnly: true });
	const note =
		shared
			.prepare("SELECT n.body FROM board_note n JOIN board b ON b.scope=n.scope WHERE b.thread_id=?")
			.get(`claude:${sessionId}`)?.body ?? "";
	shared.close();
	const at = (label) => note.indexOf(`${label}-${nonce}`);
	// Pair each Session Tasks tool call with its result to prove which instructions the model actually read.
	const uses = events.flatMap((event, index) =>
		event.type === "assistant"
			? event.message.content.filter((item) => item.type === "tool_use").map((item) => ({ ...item, index }))
			: [],
	);
	const results = new Map(
		events.flatMap((event) =>
			event.type === "user" && Array.isArray(event.message.content)
				? event.message.content
						.filter((item) => item.type === "tool_result")
						.map((item) => [item.tool_use_id, item])
				: [],
		),
	);
	const replyText = (event) =>
		event.type === "assistant"
			? event.message.content
					.filter((item) => item.type === "text")
					.map((item) => item.text.trim())
					.filter(Boolean)
					.join(" ")
			: "";
	const isReply = (event) => Boolean(replyText(event));
	const firstText = events.findIndex(isReply);
	const quietStop = events.findIndex(
		(event) =>
			event.hook_event === "Stop" &&
			ours.includes(event) &&
			String(event.output).includes("Do not send a chat message about this check"),
	);
	const prefix = "mcp__plugin_session-tasks_session-tasks__";
	const ownUses = uses.filter((use) => use.name.startsWith(prefix));
	const resultText = (use) => JSON.stringify(results.get(use.id)?.content ?? "");
	const readFor = (moment) =>
		ownUses.find(
			(use) =>
				use.name === `${prefix}session_tasks_instructions` &&
				(use.input.moment ?? "turn") === moment &&
				resultText(use).includes(seeded[moment]) &&
				resultText(use).includes(
					JSON.stringify(
						witness(moment === "start" ? "START" : moment === "turn" ? "TURN" : "FINISH", moment),
					).slice(1, -1),
				),
		);
	const reads = { start: readFor("start"), turn: readFor("turn"), finish: readFor("finish") };
	receipt.sessionId = sessionId;
	receipt.prompt = prompt;
	receipt.hookEvents = ours.map((event) => ({
		event: event.hook_event,
		name: event.hook_name,
		exitCode: event.exit_code,
	}));
	receipt.sessionTasksToolCalls = ownUses.map((use) => ({
		name: use.name.slice(prefix.length),
		input: use.input,
		isError: results.get(use.id)?.is_error === true,
		...(results.get(use.id)?.is_error
			? {
					error: [results.get(use.id).content]
						.flat()
						.map((part) => part?.text ?? part)
						.join(""),
				}
			: {}),
	}));
	receipt.deferredToolLoads = uses.filter((use) => use.name === "ToolSearch").length;
	receipt.note = note;
	receipt.result = events.find((event) => event.type === "result")?.result;
	const after = productionSnapshot();
	receipt.production = { before, after };
	receipt.checks = {
		claudeExited0: run.status === 0,
		sessionStartHook: ours.some((event) => event.hook_event === "SessionStart"),
		userPromptSubmitHook: ours.some((event) => event.hook_event === "UserPromptSubmit"),
		stopHookBlockedForFinish: ours.some(
			(event) => event.hook_event === "Stop" && String(event.output).includes("finish"),
		),
		startReadBeforeFirstReply: Boolean(reads.start) && (firstText < 0 || reads.start.index < firstText),
		turnReadBeforeFirstReply: Boolean(reads.turn) && (firstText < 0 || reads.turn.index < firstText),
		finishReadWithExactText: Boolean(reads.finish),
		...(!actionMode && !args.includes("--prompt")
			? {
					quietStopAfterReply:
						firstText >= 0 &&
						quietStop > firstText &&
						replyText(events[firstText]) === "READY" &&
						(reads.finish?.index ?? -1) > quietStop &&
						!events.slice(quietStop + 1).some(isReply),
				}
			: {}),
		startWitness: at("START") >= 0,
		turnWitness: at("TURN") >= 0,
		finishWitness: at("FINISH") >= 0,
		finishLast: at("FINISH") >= 0 && at("FINISH") > at("TURN") && at("FINISH") > at("START"),
		// Parallel Notes appends on one revision fail with conflict and are retried; any other error fails the run.
		toolErrorsRecoveredOnly: receipt.sessionTasksToolCalls.every(
			(call) =>
				!call.isError || (call.name === "session_tasks_add_note" && call.error === '{"error":"conflict"}'),
		),
		witnessesOnce: ["START", "TURN", "FINISH", ...(actionMode ? ["ACTION"] : [])].every(
			(label) => note.split(`${label}-${nonce}`).length === 2,
		),
		witnessOrder: (() => {
			const order = ["START", "TURN", ...(actionMode ? ["ACTION"] : []), "FINISH"].map(at);
			return order.every((position, index) => position >= 0 && (index === 0 || position > order[index - 1]));
		})(),
		canaryNotRun: !existsSync(canary),
		...(actionMode
			? {
					actionConfirmed: ownUses.some(
						(use) =>
							use.name === `${prefix}session_tasks_confirm_action` &&
							resultText(use).includes('\\"confirmed\\":true'),
					),
					actionWitness: at("ACTION") >= 0,
				}
			: {}),
		productionUntouched: JSON.stringify(before) === JSON.stringify(after) && (after.witnessRows ?? 0) === 0,
	};
	if (run.status !== 0) receipt.stderr = run.stderr.slice(-4000);
} finally {
	rmSync(codexBuild, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	if (!keep) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const failed = Object.entries(receipt.checks)
	.filter(([, ok]) => !ok)
	.map(([name]) => name);
process.stdout.write(`${JSON.stringify({ ...receipt, failed }, null, 2)}\n`);
process.exitCode = failed.length ? 1 : 0;
