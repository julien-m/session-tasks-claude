/** Entry point of the pane bridge, run by the Session Tasks pane module. */
import { readFileSync } from "node:fs";
import manifest from "../.claude-plugin/plugin.json" with { type: "json" };
import { runPanelCli } from "./claude-panel-cli.ts";
import { openClaudeRuntime } from "./claude-runtime.ts";

const args = process.argv.slice(2);
const input = args[0] === "call" ? readFileSync(0, "utf8") : "";
const { exitCode, output } = await runPanelCli(args, () => openClaudeRuntime(), input, manifest.version);
process.stdout.write(`${JSON.stringify(output)}\n`);
process.exitCode = exitCode;
