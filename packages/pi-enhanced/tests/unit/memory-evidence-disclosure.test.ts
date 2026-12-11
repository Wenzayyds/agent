import { describe, expect, it } from "vitest";
import type { ContextMessage } from "../../src/context/contracts.ts";
import { truncatePairedToolOutputs } from "../../src/context/tool-output.ts";
import type { MemoryRecord } from "../../src/memory/contracts.ts";
import {
	MEMORY_SEARCH_TOOL,
	memoryReferences,
	memorySourceDetails,
	object,
	preserveMemoryToolView,
	validMemoryResultText,
} from "../../src/memory/disclosure.ts";
import { renderEvidenceToolResult } from "../../src/memory/evidence-tool.ts";

const makeRecord = (id: string, content: string): MemoryRecord => ({
	id,
	content,
	kind: "fact",
	category: "other",
	scope: { kind: "project" },
	projectId: "p",
	tags: [],
	importance: 1,
	status: "verified",
	lifecycle: "active",
	useCount: 0,
	sources: [],
	verifications: [],
	contentHash: "0".repeat(64),
	revision: 1,
	contentRevision: 1,
	createdAt: 1,
	updatedAt: 1,
});
const long = makeRecord("long", "研".repeat(395));
const short = makeRecord("short", "Short evidence.");
const proof = (needId: string, row: MemoryRecord) => ({
	needId,
	candidateId: row.id,
	revision: row.revision,
	support: "direct_support",
	quote: row.content,
});
const coverage = [
	{ needId: "n1", status: "covered" },
	{ needId: "n2", status: "covered" },
];
const recipe = { status: "judged", coverage, cells: [proof("n1", long), proof("n2", short)] };
const full = renderEvidenceToolResult([long, short], undefined, recipe, 24000);

describe("Memory evidence disclosure", () => {
	it("rechecks revision, quote and surviving coverage before re-rendering", () => {
		const rows = [{ ...long, revision: 2 }, short];
		const rendered = JSON.parse(renderEvidenceToolResult(rows, undefined, recipe, 24000));
		expect(rendered.cells).toEqual([proof("n2", short)]);
		expect(rendered.coverage).toEqual([
			{ needId: "n1", status: "missing" },
			{ needId: "n2", status: "covered" },
		]);
		expect(renderEvidenceToolResult([short], undefined, recipe, 24000)).toBe(JSON.stringify(rendered));
	});
	it("does not spend the budget by discarding the shorter answer first", () => {
		const body = renderEvidenceToolResult([long, short], undefined, recipe, 500);
		expect(body.length).toBeLessThanOrEqual(500);
		expect(JSON.parse(body).cells).toEqual([proof("n2", short)]);
	});
	it("uses spare budget for complementary fragments when another need has no evidence", () => {
		const a = makeRecord("a", "First fragment."),
			b = makeRecord("b", "Second fragment.");
		const cells = [long, a, b].map((row) => ({ ...proof("n1", row), support: "partial_support" }));
		const body = renderEvidenceToolResult([long, a, b], undefined, { status: "judged", coverage, cells }, 500);
		expect(JSON.parse(body).cells).toEqual(cells.slice(1));
	});
	it("requires an exact record revision for stored evidence views, while accepting legacy memory references", () => {
		const old = memorySourceDetails([short], {}, full);
		expect(memoryReferences(old)).toHaveLength(1);
		expect(memoryReferences({ ...old, retrieval: { evidenceView: recipe } })).toBeUndefined();
		const exact = memorySourceDetails([short], {}, full, true);
		expect(memoryReferences({ ...exact, retrieval: { evidenceView: recipe } })).toHaveLength(1);
	});
	it("withholds fabricated spans, masked secrets and malformed persisted support", () => {
		const hidden = makeRecord("secret", "token: sk-" + "0".repeat(26));
		const bad = [
			{ ...recipe, cells: [{ ...proof("n2", short), quote: "fabricated" }] },
			{ ...recipe, cells: [proof("n1", hidden)] },
			{ ...recipe, cells: [proof("n2", short), proof("n2", short)] },
			{ ...recipe, status: ["judged"] },
			{ ...recipe, coverage: [{ needId: "n2", status: "unassessed" }], cells: [proof("n2", short)] },
		];
		for (const view of bad) {
			const output = JSON.parse(renderEvidenceToolResult([long, short, hidden], undefined, view, 24000));
			expect(output).toEqual({ status: "degraded", reason: "invalid-view", coverage: [], cells: [] });
			expect(JSON.parse(renderEvidenceToolResult([], undefined, output, 24000))).toEqual(output);
		}
	});
	it.each(["invalid-response", "invalid-config", "input-limit", "timeout", "aborted", "unavailable"])(
		"preserves the fixed degradation code %s",
		(reason) => {
			const body = JSON.parse(
				renderEvidenceToolResult([], undefined, { status: "degraded", reason, coverage: [], cells: [] }, 500),
			);
			expect(body).toMatchObject({ status: "degraded", reason, cells: [] });
		},
	);
	it("respects the Context projection budget without endorsing its clipped JSON", () => {
		const call: ContextMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "t", name: MEMORY_SEARCH_TOOL, arguments: {} }],
			api: "openai-completions",
			provider: "openai",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const source = memorySourceDetails([long, short], {}, full, true);
		const result: Extract<ContextMessage, { role: "toolResult" }> = {
			role: "toolResult",
			toolName: MEMORY_SEARCH_TOOL,
			toolCallId: "t",
			timestamp: 2,
			isError: false,
			content: [{ type: "text", text: full }],
			details: { ...source, memoryReferences:source.memoryReferences.map(ref=>({...ref})), retrieval: { evidenceView: recipe } },
		};
		const projected = truncatePairedToolOutputs([call, result], 500).messages[1];
		if (projected.role !== "toolResult") throw Error("missing tool result");
		expect(validMemoryResultText(projected)).toBe(false);
		const view = object(object(projected.details)?.retrieval)?.evidenceView;
		const actual = renderEvidenceToolResult([long, short], undefined, view, 24000);
		expect(actual.length).toBeLessThanOrEqual(500);
		expect(JSON.parse(actual).cells).toEqual([proof("n2", short)]);
		const tampered = preserveMemoryToolView(result, {
			...result,
			content: [{ type: "text", text: '{"status":"forged"}' }],
		});
		expect(validMemoryResultText(tampered)).toBe(false);
	});
});
