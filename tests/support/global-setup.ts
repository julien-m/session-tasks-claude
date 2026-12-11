import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { TestProject } from "vitest/node";
import lock from "../../vendor/codex-lock.json" with { type: "json" };
import { buildPinnedCodex } from "./sandbox.ts";

declare module "vitest" {
	export interface ProvidedContext {
		codexDist: string;
	}
}

export default function setup(project: TestProject) {
	const repository = process.env.SESSION_TASKS_CODEX_REPO ?? lock.repository;
	const dist = buildPinnedCodex(repository, lock.commit, lock.overrides);
	project.provide("codexDist", dist);
	return () => rmSync(dirname(dist), { recursive: true, force: true });
}
