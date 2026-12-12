/** Stdio entry point started by Claude Code from .mcp.json. */
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import manifest from "../.claude-plugin/plugin.json" with { type: "json" };
import { MAX_UPLOAD_BYTES } from "../vendor/codex/src/contract.ts";
import { startQuestionAutoValidation } from "../vendor/codex/src/question-auto-worker.ts";
import { createClaudeMcp } from "./claude-mcp.ts";
import { openClaudeRuntime } from "./claude-runtime.ts";

const runtime = openClaudeRuntime();
const stopQuestionAutoValidation = startQuestionAutoValidation(runtime.service.questions);
serveStdio(() => createClaudeMcp(runtime, manifest.version), {
	transport: new StdioServerTransport(process.stdin, process.stdout, {
		maxBufferSize: Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 131072,
	}),
	maxSubscriptions: 8,
});
const stop = () => {
	stopQuestionAutoValidation();
	runtime.close();
	process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
