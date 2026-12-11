import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { it, expect, afterEach } from "vitest";
import { openMemoryService, type MemoryService } from "../../src/memory/service.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
const ctx = {
	hasUI: true,
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "demo" },
	ui: { confirm: async () => true },
} as unknown as ExtensionCommandContext;
const roots: string[] = [];
const stores: MemoryService[] = [];
async function setup() {
	const root = mkdtempSync(join(tmpdir(), "dream-test-"));
	roots.push(root);
	const s = await openMemoryService(createProjectScope({ cwd: root, agentDir: root }));
	stores.push(s);
	return s;
}
afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("expires the old explicitly confirmed value and preserves its evidence", async () => {
	const s = await setup();
	const save = (value: string) =>
		s.saveUserPreference(
			{
				kind: "decision",
				type: "preference",
				content: value,
				metadata: { category: "preference", subjectKey: "language" },
				data: { value },
				source: { type: "user", ref: "user" },
			},
			ctx,
			() => true,
		);
	const old = await save("Python");
	await save("Go");
	expect((await s.get(old!.id))?.status).toBe("stale");
	expect((await s.inspect(old!.id)).relations).toHaveLength(1);
	expect(await s.getVisible(old!.id)).toBeNull();
	expect((await save("Python"))?.status).toBe("verified");
});
it("combines equivalents, gates the synthesis on approval and follows original revisions", async () => {
	const s = await setup();
	for (const [i, content] of [
		"pytest failed before the fix",
		"the initial test run failed",
		"pytest passed after the second edit",
	].entries()) {
		const path = i + ".txt";
		writeFileSync(join(s.scope.rootPath, path), content);
		const row = await s.saveCandidate({
			kind: "experience",
			type: "episodic",
			scope: { kind: "project" },
			metadata: { subjectKey: "repair" },
			data: { occurredAt: 1700000000000 },
			content,
			source: { type: "file", ref: path },
		});
		await s.verifyFileFact(row.id, { relativePath: path, exactExcerpt: content }, row.revision);
	}
	const result = await s.consolidateDreams(async (rows) => ({
		duplicates: [
			[
				rows.findIndex((r) => r.content.startsWith("pytest failed")),
				rows.findIndex((r) => r.content.startsWith("the initial")),
			],
		],
		lesson: "Recheck the failing test after editing.",
		citations: rows.map((_, i) => i),
	}));
	expect(result.merged).toBe(1);
	const originals = await s.list({ statuses: ["verified"] });
	expect(originals).toHaveLength(3);
	expect((await Promise.all(originals.map((r) => s.getVisible(r.id)))).filter(Boolean)).toHaveLength(2);
	for (const query of ["pytest failed before the fix", "the initial test run failed"]) {
		const rows = await s.search({text:query});
		expect(rows).toHaveLength(1);
		expect(await s.getVisible(rows[0].id)).toBeTruthy();
	}
	const id = result.candidates[0]!;
	expect(await s.getVisible(id)).toBeNull();
	const approved = await s.confirmByUser(id, (await s.get(id))!.revision, ctx);
	expect((await s.getVisible(id))?.id).toBe(approved.id);
	const reopened = await openMemoryService(s.scope);
	stores.push(reopened);
	expect((await reopened.getVisible(id))?.id).toBe(id);
	expect((await s.inspect(id)).relations).toHaveLength(3);
	expect(
		(
			await s.consolidateDreams(async () => {
				throw Error("duplicate run");
			})
		).candidates,
	).toEqual([]);
	writeFileSync(join(s.scope.rootPath, "2.txt"), "withdrawn evidence");
	expect(await s.getVisible(id)).toBeNull();
	expect(await reopened.getVisible(id)).toBeNull();
});

it("uses approved project promotions from separate tasks and follows their original files", async () => {
	const s = await setup();
	for (const [index, content] of [
		"The first repair produced no final reply.",
		"The second repair produced a final reply.",
	].entries()) {
		const path = index + ".txt";
		writeFileSync(join(s.scope.rootPath, path), content);
		const item = await s.saveCandidate({
			scope: { kind: "task", id: "task-" + index },
			kind: "experience",
			type: "episodic",
			content,
			source: { type: "file", ref: path },
		});
		const verified = await s.verifyFileFact(item.id, { relativePath: path, exactExcerpt: content }, item.revision);
		const project = await s.proposeProjectPromotion(
			item.id,
			verified.revision,
			"share verified result",
			ctx,
			"delivery",
		);
		await s.confirmByUser(project.id, project.revision, ctx);
	}
	const result = await s.consolidateDreams(async () => ({
		duplicates: [],
		lesson: "Check delivery separately.",
		citations: [0, 1],
	}));
	const id = result.candidates[0]!;
	await s.confirmByUser(id, (await s.get(id))!.revision, ctx);
	expect((await s.getVisible(id))?.id).toBe(id);
	writeFileSync(join(s.scope.rootPath, "0.txt"), "withdrawn");
	expect(await s.getVisible(id)).toBeNull();
});

it("excludes task-private records and refuses a model result if evidence changes in flight", async () => {
	const s = await setup();
	for (const [i, content] of ["recent fix", "prior fix", "private marker"].entries()) {
		const path = i + ".txt";
		writeFileSync(join(s.scope.rootPath, path), content);
		const row = await s.saveCandidate({
			kind: "experience",
			type: "episodic",
			scope: i === 2 ? { kind: "task", id: "private" } : { kind: "project" },
			metadata: { subjectKey: i === 2 ? "private" : "repair" },
			content,
			source: { type: "file", ref: path },
		});
		await s.verifyFileFact(row.id, { relativePath: path, exactExcerpt: content }, row.revision);
	}
	let called = false;
	await expect(
		s.consolidateDreams(
			async (rows) => {
				expect(rows.map((r) => r.content).sort()).toEqual(["prior fix", "recent fix"]);
				called = true;
				writeFileSync(join(s.scope.rootPath, "1.txt"), "changed");
				return { duplicates: [], lesson: "Check fixes", citations: [0, 1] };
			},
			() => true,
			true,
		),
	).rejects.toThrow("Dream source changed");
	expect(called).toBe(true);
	expect(await s.list({ statuses: ["candidate"] })).toHaveLength(0);
	await s.consolidateDreams(
		async () => {
			throw Error("day already claimed");
		},
		() => true,
		true,
	);
});

async function episode(s: MemoryService, topic: string, content: string, occurredAt = 1, task?: string) {
	const file = crypto.randomUUID() + ".txt";
	writeFileSync(join(s.scope.rootPath, file), content);
	const item = await s.saveCandidate({
		kind: "experience",
		type: "episodic",
		scope: task ? { kind: "task", id: task } : { kind: "project" },
		data: { occurredAt },
		metadata: { subjectKey: task ? undefined : topic },
		content,
		source: { type: "file", ref: file },
	});
	return { row: await s.verifyFileFact(item.id, { relativePath: file, exactExcerpt: content }, item.revision), file };
}

it("finds the canonical experience by SRE only while the alias evidence is current", async () => {
	const s = await setup();
	const full = await episode(s, "ops", "Site Reliability Engineering");
	const short = await episode(s, "ops", "SRE");
	expect((await s.search({text:"SRE"})).map(row=>row.id)).toEqual([short.row.id]);
	await s.consolidateDreams(async rows => ({
		duplicates:[[rows.findIndex(row=>row.content===full.row.content),rows.findIndex(row=>row.content===short.row.content)]],
		lesson:null,citations:[]
	}));
	expect((await s.search({text:"SRE"})).map(row=>row.id)).toEqual([full.row.id]);
	writeFileSync(join(s.scope.rootPath,short.file),"withdrawn");
	expect(await s.search({text:"SRE"})).toEqual([]);
	expect(await s.getVisible(full.row.id)).toBeTruthy();
});

it("reconciles generic preference confirmations and repairs a legacy duplicate on reopen", async () => {
	const s = await setup();
	const approve = async (value: string) => {
		const r = await s.saveCandidate({
			kind: "decision",
			type: "preference",
			metadata: { subjectKey: "language" },
			content: value,
			data: { value },
			source: { type: "user", ref: "owner" },
		});
		return s.confirmByUser(r.id, r.revision, ctx);
	};
	const a = await approve("Python"),
		b = await approve("Go");
	expect(await s.getVisible(a.id)).toBeNull();
	expect(await s.getVisible(b.id)).not.toBeNull();
	const db = new DatabaseSync(s.scope.databasePath);
	try {
		db.prepare("UPDATE memories SET status='verified', updated_at=0 WHERE id=?").run(a.id);
	} finally {
		db.close();
	}
	const restored = await openMemoryService(s.scope);
	stores.push(restored);
	expect((await restored.get(a.id))?.status).toBe("stale");
	expect((await restored.getVisible(b.id))?.content).toBe("Go");
});

it("isolates identical promoted text by source and topic", async () => {
	const s = await setup();
	const ids: string[] = [];
	const files: string[] = [];
	for (const topic of ["release", "rollback"]) {
		const { row, file } = await episode(s, topic, "same verified observation", 1, topic);
		const promoted = await s.proposeProjectPromotion(row.id, row.revision, "share", ctx, topic);
		expect(promoted.subjectKey).toBe(topic);
		expect(promoted.status).toBe("candidate");
		await s.confirmByUser(promoted.id, promoted.revision, ctx);
		ids.push(promoted.id);
		files.push(file);
	}
	expect(ids[0]).not.toBe(ids[1]);
	writeFileSync(join(s.scope.rootPath, files[1]!), "revoked");
	expect((await s.getVisible(ids[0]!))?.subjectKey).toBe("release");
	expect(await s.getVisible(ids[1]!)).toBeNull();
});

it("keeps persistent equivalence out of independent citations and preserves time-filtered events", async () => {
	const s = await setup();
	await episode(s, "topic", "A", 1);
	const { row } = await episode(s, "topic", "B", 20);
	await s.consolidateDreams(async () => ({ duplicates: [[0, 1]], lesson: null, citations: [] }));
	expect((await s.search({ text: "B", occurredAfter: 19, occurredBefore: 21 })).map((r) => r.id)).toContain(row.id);
	await episode(s, "topic", "C", 30);
	const reopened = await openMemoryService(s.scope);
	stores.push(reopened);
	const r = await reopened.consolidateDreams(async (rows) => ({
		duplicates: [],
		lesson: "unsupported",
		citations: rows.flatMap((v, i) => (v.content === "C" ? [] : [i])),
	}));
	expect(r.candidates).toEqual([]);
});

it("allows the same summary in three topics and claims a batch across SQLite connections", async () => {
	const s = await setup();
	for (const topic of ["A", "B", "C"]) for (const number of [1, 2]) await episode(s, topic, topic + number);
	const second = await openMemoryService(s.scope);
	stores.push(second);
	const calls: string[] = [];
	const model = async (rows: readonly { content: string }[]) => {
		calls.push(rows[0]!.content);
		await new Promise((r) => setTimeout(r, 10));
		return { duplicates: [], lesson: "Same lesson", citations: [0, 1] };
	};
	const both = await Promise.all([s.consolidateDreams(model, () => true, true), second.consolidateDreams(model)]);
	expect(both.flatMap((r) => r.candidates)).toHaveLength(3);
	expect(calls.sort()).toEqual(["A1", "B1", "C1"]);
	await s.consolidateDreams(model);
	expect(calls).toHaveLength(3);
});

it("compares across windows and continues to the next topic after a malformed response", async () => {
	const s = await setup();
	for (let i = 1; i <= 9; i++) await episode(s, "large", "item" + i);
	for (const v of ["small-a", "small-b"]) await episode(s, "small", v);
	let cross = false,
		small = false;
	await expect(
		s.consolidateDreams(async (rows) => {
			const texts = rows.map((r) => r.content);
			if (texts.includes("item1") && texts.includes("item9")) {
				cross = true;
				return { duplicates: [[texts.indexOf("item1"), texts.indexOf("item9")]], lesson: null, citations: [] };
			}
			if (texts.includes("small-a")) small = true;
			if (texts.includes("item1") && texts.includes("item8")) throw Error("invalid batch");
			return { duplicates: [], lesson: null, citations: [] };
		}),
	).rejects.toThrow("invalid batch");
	expect(cross).toBe(true);
	const matches = await s.search({text:"item9"});
	expect(matches.map(row=>row.content)).toEqual(["item1"]);
	const alias = (await s.list({statuses:["verified"]})).find(row=>row.content==="item9")!;
	expect(await s.getVisible(alias.id)).toBeNull();
	expect(small).toBe(true);
});

it("rechecks independence for old approved and pending summaries after new alias evidence", async () => {
	const s = await setup();
	await episode(s, "t", "source A");
	await episode(s, "t", "source B");
	const first = await s.consolidateDreams(async () => ({ duplicates: [], lesson: "old rule", citations: [0, 1] }));
	const approved = await s.confirmByUser(first.candidates[0]!, 1, ctx);
	await episode(s, "t", "source C");
	const second = await s.consolidateDreams(async () => ({
		duplicates: [],
		lesson: "pending rule",
		citations: [0, 1],
	}));
	await episode(s, "t", "source D");
	await s.consolidateDreams(async () => ({ duplicates: [[0, 1]], lesson: null, citations: [] }));
	expect(await s.getVisible(approved.id)).toBeNull();
	await expect(s.confirmByUser(second.candidates[0]!, 1, ctx)).rejects.toThrow("Dream evidence changed");
});
