/** Command hook entry point named in hooks/hooks.json. */
import { runClaudeHook } from "./claude-hook.ts";
import { openClaudeRuntime } from "./claude-runtime.ts";

process.stdout.write(await runClaudeHook(() => openClaudeRuntime()));
