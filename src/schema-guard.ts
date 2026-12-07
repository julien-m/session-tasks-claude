/** Refuses to open a shared database written by a newer Session Tasks schema than the vendored core knows. */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Highest PRAGMA user_version produced by the vendored openDatabase(); a test derives it at runtime. */
export const SUPPORTED_SCHEMA_VERSION = 2;

export class SchemaTooNewError extends Error {
	constructor(readonly found: number) {
		super("schema_too_new");
	}
}

export function assertSupportedSchema(path: string): void {
	if (path === ":memory:" || !existsSync(path)) return;
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const found = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
		if (found > SUPPORTED_SCHEMA_VERSION) throw new SchemaTooNewError(found);
	} finally {
		db.close();
	}
}
