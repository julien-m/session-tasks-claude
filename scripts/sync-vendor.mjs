/** Copies the pinned Codex Session Tasks core verbatim and records its hashes; --check verifies it. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const lockPath = join(root, "vendor", "codex-lock.json");
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const check = process.argv.includes("--check");
const source = process.env.SESSION_TASKS_CODEX_REPO ?? lock.repository;
const drift = [];
const files = {};
for (const path of lock.paths) {
	const target = join(root, "vendor", "codex", path);
	if (check) {
		const actual = digest(readFileSync(target));
		if (actual !== lock.files[path]) drift.push(`${path}: vendored copy differs from lock`);
		continue;
	}
	const commit = lock.overrides?.[path] ?? lock.commit;
	const bytes = execFileSync("git", ["-C", source, "show", `${commit}:${path}`], {
		maxBuffer: 64 * 1024 * 1024,
	});
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
	files[path] = digest(bytes);
}
if (check) {
	if (drift.length) {
		process.stderr.write(`${drift.join("\n")}\n`);
		process.exit(1);
	}
	process.stdout.write(`vendor matches ${lock.commit} (${lock.paths.length} files)\n`);
} else {
	writeFileSync(lockPath, `${JSON.stringify({ ...lock, files }, null, "\t")}\n`);
	process.stdout.write(`vendored ${lock.paths.length} files from ${lock.commit}\n`);
}
