import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

function result(toolCallId: string, text = "result"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	};
}

function ids(entries: SessionEntry[]): string[] {
	return entries.map((entry) => entry.id);
}

// JavaScript callers historically use null to query roots despite the TypeScript string signature.
function roots(session: SessionManager): SessionEntry[] {
	return Reflect.apply(session.getChildren, session, [null]);
}

function temporarySessionDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-session-index-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

describe("SessionManager entry indexes", () => {
	it("exposes committed append positions and invalidates them on replacement", () => {
		const session = SessionManager.inMemory();
		const start = session.getHistoryState();
		expect(session.getEntryAt(0)).toBeUndefined();
		const id = session.appendMessage(user("evidence"));
		expect(session.getHistoryState()).toEqual({ generation: start.generation, length: start.length + 1 });
		expect(session.getEntryAt(start.length)).toBe(session.getEntry(id));
		session.newSession();
		expect(session.getHistoryState().generation).toBeGreaterThan(start.generation);
		expect(session.getEntryAt(start.length)).toBeUndefined();
	});
	it("returns all matching result IDs in insertion order across branches", () => {
		const session = SessionManager.inMemory();
		expect(roots(session)).toEqual([]);
		expect(session.getToolResultEntryIds("call")).toEqual([]);
		const root = session.appendMessage(user("start"));
		const left = session.appendMessage(result("call"));
		session.branch(root);
		const right = session.appendMessage(result("call"));

		expect(ids(roots(session))).toEqual([root]);
		expect(ids(session.getChildren(root))).toEqual([left, right]);
		expect(session.getChildren(left)).toEqual([]);
		expect(session.getChildren("unknown")).toEqual([]);
		expect(session.getToolResultEntryIds("unknown")).toEqual([]);
		session.getChildren(root).reverse();
		session.getToolResultEntryIds("call").pop();
		expect(ids(session.getChildren(root))).toEqual([left, right]);
		expect(session.getToolResultEntryIds("call")).toEqual([left, right]);

		session.resetLeaf();
		const secondRoot = session.appendCustomEntry("other root");
		expect(ids(roots(session))).toEqual([root, secondRoot]);
		expect(ids(session.getBranch())).toEqual([secondRoot]);
	});

	it("matches the former byId child scan for every entry kind", () => {
		const session = SessionManager.inMemory();
		const root = session.appendMessage(user("start"));
		session.appendModelChange("local", "test");
		session.appendThinkingLevelChange("low");
		session.appendUsage("turn", "local", "test", {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		session.appendCustomEntry("metadata", { toolCallId: "call" });
		session.appendCustomMessageEntry("custom", "display", true, { toolCallId: "call" });
		session.appendSessionInfo("named");
		session.appendLabelChange(root, "root");
		session.appendContextEdit(root, { content: "edited" });
		session.appendCompaction("summary", null, 10);
		session.branchWithSummary(root, "new branch");
		const expectedResult = session.appendMessage(result("call"));
		const byId = new Map(session.getEntries().map((entry) => [entry.id, entry]));
		for (const parent of byId.keys()) {
			const expected = [...byId.values()].filter((entry) => entry.parentId === parent);
			expect(session.getChildren(parent)).toEqual(expected);
		}
		expect(session.getToolResultEntryIds("call")).toEqual([expectedResult]);
	});

	it("preserves first-seen ID order and final parent, entry kind and call ID when loading duplicates", () => {
		function message(id: string, parentId: string | null, call: string): SessionEntry {
			return { id, parentId, type: "message", timestamp: "2026-01-01T00:00:00Z", message: result(call) };
		}
		const entries: SessionEntry[] = [
			message("root", null, "root-call"),
			message("moving", "root", "old"),
			message("removed", "root", "new"),
			message("sibling", "branch", "new"),
			message("branch", "root", "branch-call"),
			message("moving", "branch", "new"),
			{ id: "removed", parentId: "branch", type: "custom", customType: "metadata", timestamp: "2026-01-03" },
		];
		const restored = SessionManager.inMemory(undefined, undefined, entries);
		expect(ids(restored.getChildren("root"))).toEqual(["branch"]);
		expect(ids(restored.getChildren("branch"))).toEqual(["moving", "removed", "sibling"]);
		expect(restored.getEntry("removed")?.type).toBe("custom");
		expect(restored.getToolResultEntryIds("old")).toEqual([]);
		expect(restored.getToolResultEntryIds("new")).toEqual(["moving", "sibling"]);
		expect(restored.getEntries()).toHaveLength(entries.length);
		expect(restored.getEntryCount()).toBe(5);
	});

	it("limits candidates to stored tool results with a nonempty string call ID", () => {
		const dir = temporarySessionDir();
		const source = SessionManager.create(dir, dir);
		const root = source.appendMessage(user("start"));
		const file = source.getSessionFile()!;
		const messages = [
			null,
			undefined,
			{},
			{ role: "toolResult" },
			result(""),
			{ ...result("call"), toolCallId: 7 },
			{ ...user("user"), toolCallId: "call" },
			{ role: "assistant", content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }] },
			result("call"),
		];
		const lines = messages.map((message, i) =>
			JSON.stringify({
				type: "message",
				id: `m${i}`,
				parentId: root,
				timestamp: "2026-01-01",
				message,
			}),
		);
		appendFileSync(file, `${lines.join("\n")}\n`);
		const reopened = SessionManager.open(file, dir);
		expect(reopened.getChildren(root)).toHaveLength(messages.length);
		expect(reopened.getToolResultEntryIds("call")).toEqual(["m8"]);
		expect(reopened.getToolResultEntryIds("")).toEqual([]);
		expect(reopened.getToolResultEntryIds("7")).toEqual([]);
	});

	it("keeps inactive, omitted and compacted results available as candidates while projection follows the active branch", () => {
		const session = SessionManager.inMemory();
		const root = session.appendMessage(user("start"));
		const inactive = session.appendMessage(result("call", "other branch"));
		session.branch(root);
		const compacted = session.appendMessage(result("call", "old context"));
		const omitted = session.appendMessage(result("call", "omitted"));
		session.appendContextEdit(omitted, null);
		const visible = session.appendMessage(result("call", "raw"));
		session.appendContextEdit(visible, { content: "edited" });
		session.appendCompaction("summary", omitted, 100);

		expect(session.getToolResultEntryIds("call")).toEqual([inactive, compacted, omitted, visible]);
		const projected = session
			.buildSessionProjection()
			.entries.flatMap(({ sourceEntry, messages }) =>
				messages
					.filter((message) => message.role === "toolResult")
					.map((message) => [sourceEntry.id, message.content]),
			);
		expect(projected).toEqual([[visible, [{ type: "text", text: "edited" }]]]);
		session.branch(inactive);
		expect(session.buildSessionProjection().messages).toEqual([user("start"), result("call", "other branch")]);
	});

	it("reopens a repaired JSONL and switches sessions without retaining other session candidates", () => {
		const dir = temporarySessionDir();
		const first = SessionManager.create(dir, dir);
		const firstRoot = first.appendMessage(user("first"));
		const firstResult = first.appendMessage(result("same-call"));
		const firstFile = first.getSessionFile()!;
		appendFileSync(firstFile, '{"type":"message"');
		const second = SessionManager.create(dir, dir);
		const secondRoot = second.appendMessage(user("second"));
		const secondResult = second.appendMessage(result("same-call"));

		const reopened = SessionManager.open(firstFile, dir);
		expect(ids(reopened.getChildren(firstRoot))).toEqual([firstResult]);
		expect(reopened.getToolResultEntryIds("same-call")).toEqual([firstResult]);
		const continued = reopened.appendMessage(result("same-call"));
		reopened.setSessionFile(second.getSessionFile()!);
		expect(reopened.getChildren(firstRoot)).toEqual([]);
		expect(ids(reopened.getChildren(secondRoot))).toEqual([secondResult]);
		expect(reopened.getToolResultEntryIds("same-call")).toEqual([secondResult]);
		reopened.setSessionFile(firstFile);
		expect(reopened.getToolResultEntryIds("same-call")).toEqual([firstResult, continued]);
		expect(ids(reopened.getChildren(firstResult))).toEqual([continued]);
		reopened.newSession();
		expect(roots(reopened)).toEqual([]);
		expect(reopened.getToolResultEntryIds("same-call")).toEqual([]);
		expect(first.getToolResultEntryIds("same-call")).toEqual([firstResult]);
	});

	it.each(["in-memory", "file"] as const)("rebuilds only the kept path for a %s branched session", (mode) => {
		const dir = temporarySessionDir();
		const session = mode === "file" ? SessionManager.create(dir, dir) : SessionManager.inMemory();
		const root = session.appendMessage(user("start"));
		const label = session.appendLabelChange(root, "marked");
		const kept = session.appendMessage(result("call"));
		session.branch(root);
		const discarded = session.appendMessage(result("call"));

		session.createBranchedSession(kept);
		expect(session.getEntry(discarded)).toBeUndefined();
		expect(session.getToolResultEntryIds("call")).toEqual([kept]);
		expect(ids(session.getChildren(root))).toEqual([kept]);
		expect(session.getChildren(label)).toEqual([]);
		expect(session.getChildren(kept)).toMatchObject([{ type: "label", targetId: root }]);
	});

	it("forks the full tree into a separately writable session", () => {
		const dir = temporarySessionDir();
		const source = SessionManager.create(dir, dir);
		const root = source.appendMessage(user("start"));
		const left = source.appendMessage(result("call"));
		source.branch(root);
		const right = source.appendMessage(result("call"));
		const fork = SessionManager.forkFrom(source.getSessionFile()!, dir, dir);
		const added = fork.appendMessage(result("call"));
		expect(ids(fork.getChildren(root))).toEqual([left, right]);
		expect(fork.getToolResultEntryIds("call")).toEqual([left, right, added]);
		expect(source.getToolResultEntryIds("call")).toEqual([left, right]);
		expect(source.getChildren(right)).toEqual([]);
	});

	it("retains both branches if the extracted session cannot be written", () => {
		const dir = temporarySessionDir();
		const store = join(dir, "sessions");
		mkdirSync(store);
		const session = SessionManager.create(dir, store);
		const root = session.appendMessage(user("start"));
		const left = session.appendMessage(result("call"));
		session.branch(root);
		const right = session.appendMessage(result("call"));
		const sourceFile = session.getSessionFile();
		const offline = join(dir, "offline");
		renameSync(store, offline);
		try {
			expect(() => session.createBranchedSession(left)).toThrow();
		} finally {
			renameSync(offline, store);
		}
		expect(session.getSessionFile()).toBe(sourceFile);
		expect(session.getLeafId()).toBe(right);
		expect(session.getToolResultEntryIds("call")).toEqual([left, right]);
	});

	it.each([
		["invalid header", '{"type":"event"}\n'],
		["malformed v1 entry", '{"type":"session","version":1,"id":"other"}\n123\n'],
	])("keeps the active session, indexes and write destination when switching fails (%s)", (_reason, original) => {
		const dir = temporarySessionDir();
		const session = SessionManager.create(dir, dir);
		const root = session.appendMessage(user("start"));
		const child = session.appendMessage(result("call"));
		session.branch(root);
		const activeFile = session.getSessionFile()!;
		const invalidFile = join(dir, "invalid.jsonl");
		writeFileSync(invalidFile, original);
		expect(() => session.setSessionFile(invalidFile)).toThrow();
		expect(session.getSessionFile()).toBe(activeFile);
		expect(session.getLeafId()).toBe(root);
		expect(session.getToolResultEntryIds("call")).toEqual([child]);
		const next = session.appendMessage(result("call"));
		expect(SessionManager.open(activeFile).getToolResultEntryIds("call")).toEqual([child, next]);
		expect(readFileSync(invalidFile, "utf8")).toBe(original);
	});

	it("restores the pending in-memory tree even if the first flush already wrote a JSONL prefix", () => {
		const dir = temporarySessionDir();
		const session = SessionManager.create(dir, dir);
		const good = session.appendMessage(result("call"));
		const data: JsonObject = {};
		data.self = data;
		const buffered = session.appendCustomEntry("buffered", data);
		expect(() => session.appendMessage(user("flush"))).toThrow(/circular/i);
		expect(ids(session.getEntries())).toEqual([good, buffered]);
		expect(session.getLeafId()).toBe(buffered);
		expect(session.getChildren(buffered)).toEqual([]);
		expect(session.getToolResultEntryIds("call")).toEqual([good]);
		const disk = SessionManager.open(session.getSessionFile()!, dir);
		expect(ids(disk.getEntries())).toEqual([good]);
		expect(disk.getLeafId()).toBe(good);
		expect(disk.getToolResultEntryIds("call")).toEqual([good]);
	});

	it("preserves raw entries, leaf, byId and indexes on append or branch-summary persistence failure", () => {
		const dir = temporarySessionDir();
		const session = SessionManager.create(dir, dir);
		const root = session.appendMessage(user("start"));
		const leaf = session.appendMessage(result("call"));
		const entries = session.getEntries();
		const file = session.getSessionFile()!;
		const before = readFileSync(file);
		const details: JsonObject = {};
		details.self = details;
		const attempts = [
			() => session.appendMessage({ ...result("call"), details }),
			() => session.branchWithSummary(root, "summary", details),
		];
		for (const attempt of attempts) {
			const cursor = session.getHistoryState();
			expect(attempt).toThrow(/circular/i);
			expect(session.getHistoryState().length).toBe(cursor.length);
			expect(session.getHistoryState().generation).toBeGreaterThan(cursor.generation);
			expect(session.getEntryAt(cursor.length)).toBeUndefined();
			expect(session.getLeafId()).toBe(leaf);
			expect(session.getEntries()).toEqual(entries);
			expect(session.getEntryCount()).toBe(2);
			expect(session.getEntry(leaf)).toEqual(entries[1]);
			expect(ids(session.getChildren(root))).toEqual([leaf]);
			expect(session.getChildren(leaf)).toEqual([]);
			expect(session.getToolResultEntryIds("call")).toEqual([leaf]);
			expect(readFileSync(file)).toEqual(before);
		}
		const next = session.appendMessage(result("call"));
		expect(ids(session.getChildren(leaf))).toEqual([next]);
		expect(session.getToolResultEntryIds("call")).toEqual([leaf, next]);
	});
});
