import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DelegationState } from "./protocol.ts";

// SQLite stores the hash in the same transaction as the phase transition. Files left
// by an interrupted transaction are unreachable until a checkpoint references them.
export function saveSuiteCheckpoint(dir: string, state: DelegationState) {
	if (!state.preparation) return state;
	const { preparation, route, report, ...small } = state;
	return { ...small, suiteCheckpoint: saveSuiteData(dir, { preparation, route, report }) };
}
export function saveSuiteData(dir: string, value: unknown) {
	const body = Buffer.from(JSON.stringify(value));
	if (body.length > 2 * 1024 * 1024) throw Error("MA4_CHECKPOINT_SIZE");
	const hash = createHash("sha256").update(body).digest("hex");
	const directory = join(dir, "artifacts");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, hash + ".json");
	try {
		if (!readFileSync(path).equals(body)) throw Error("MA4_CHECKPOINT_CORRUPT");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		const tmp = join(directory, randomUUID() + ".tmp");
		writeFileSync(tmp, body, { flag: "wx", mode: 0o600, flush: true });
		renameSync(tmp, path);
	}
	return hash;
}

export function loadSuiteCheckpoint(
	dir: string,
	state: DelegationState & { suiteCheckpoint?: string },
): DelegationState {
	const { suiteCheckpoint, ...small } = state;
	if (suiteCheckpoint === undefined) {
		if (state.preparation && state.preparation.format !== 2) throw Error("MA4_REPREPARE_REQUIRED");
		return state;
	}
	const { preparation, route, report } = loadSuiteData(dir, suiteCheckpoint) as Pick<
		DelegationState,
		"preparation" | "route" | "report"
	>;
	if (!preparation || preparation.format !== 2) throw Error("MA4_REPREPARE_REQUIRED");
	return { ...small, preparation, route, report };
}

export function loadSuiteData(dir: string, suiteCheckpoint: string): unknown {
	if (!/^[a-f0-9]{64}$/u.test(suiteCheckpoint)) throw Error("MA4_CHECKPOINT_INVALID");
	const file = join(dir, "artifacts", suiteCheckpoint + ".json");
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error("MA4_CHECKPOINT_INVALID");
	const bytes = readFileSync(file);
	if (createHash("sha256").update(bytes).digest("hex") !== suiteCheckpoint) throw Error("MA4_CHECKPOINT_CHANGED");
	return JSON.parse(bytes.toString("utf8"));
}
