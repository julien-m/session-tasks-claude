/** Bundles the Claude hook, MCP server and CLI into self-contained ESM files under dist/. */
import { copyFileSync, mkdirSync } from "node:fs";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
// The vendored MCP adapter imports the Codex reformulation module; the Claude build links a no-op instead.
const reformulationOff = {
	name: "reformulation-off",
	setup(context) {
		context.onResolve({ filter: /\/title-suggestion\.ts$/ }, (args) =>
			args.importer.includes("/vendor/codex/src/")
				? { path: `${root}src/title-suggestion-off.ts` }
				: undefined,
		);
	},
};
mkdirSync(`${root}assets`, { recursive: true });
copyFileSync(`${root}vendor/codex/assets/session-tasks.png`, `${root}assets/session-tasks.png`);
await build({
	absWorkingDir: root,
	entryPoints: {
		"claude-hook": "src/claude-hook-main.ts",
		"claude-mcp": "src/claude-mcp-main.ts",
		"session-tasks": "src/claude-cli.ts",
		"session-tasks-panel": "src/claude-panel-main.ts",
	},
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	platform: "node",
	format: "esm",
	bundle: true,
	target: "node22",
	legalComments: "inline",
	plugins: [reformulationOff],
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
});
