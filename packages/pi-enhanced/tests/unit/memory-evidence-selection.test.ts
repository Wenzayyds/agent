import { describe, expect, it, vi } from "vitest";
import type { EvidenceCandidate, EvidenceCell, EvidenceNeed, EvidencePlan } from "../../src/memory/evidence-judge.ts";
import { selectMemoryEvidence, type EvidenceSelectionOptions } from "../../src/memory/evidence-selection.ts";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionEvidenceJudgeFactory } from "../../src/context/session-evidence-budget.ts";

const question = "Who checks the gauges? When are sensors replaced?";
const needs: EvidenceNeed[] = ["Who checks the gauges?", "When are sensors replaced?"].map((text, i) => ({
	id: `q${i + 1}`,
	text,
	entity: null,
	attribute: null,
	conditions: [],
	answerType: null,
	uncertain: false,
}));
const plan: EvidencePlan = { original: question, needs, uncertain: false };
const row = (id: string, content: string = id): EvidenceCandidate => ({ id, revision: 1, content });
const records = [
	row("a", "The shift lead checks gauges."),
	row("b", "The shift lead checks gauges."),
	row("c", "Sensors are replaced each year."),
	row("d", "Unrelated."),
];
it("does not dispatch unbudgeted evidence requests when the session Gateway is absent", async () => {
	const events = createEventBus();
	const judge = sessionEvidenceJudgeFactory(events, {} as ExtensionContext)({ endpoint: "http://127.0.0.1:1", model: "example" }, () => {});
	const network = vi.spyOn(globalThis, "fetch");
	try {
		await expect(judge.judge(plan, records)).rejects.toThrow();
		expect(network).not.toHaveBeenCalled();
	} finally {
		network.mockRestore();
	}
});
it("judges the original query if the full-mode decomposition fails source-span validation", async () => {
	const options = fixture({ "n1:a": "direct_support" });
	vi.mocked(options.judge.understand).mockResolvedValueOnce({ ...plan, needs: [{ ...needs[0], attribute: "invented paraphrase" }] });
	const result = await selectMemoryEvidence(options);
	expect(result.selected.map(r => r.id)).toEqual(["a"]);
	expect(result.trace.subqueries).toBe(0);
	expect(options.search).toHaveBeenCalledWith(question, 4);
	expect(vi.mocked(options.judge.judge).mock.calls[0][0].original).toBe(question);
});
function fixture(support: Record<string, EvidenceCell["support"]>, options: Partial<EvidenceSelectionOptions> = {}) {
	const judge = vi.fn(async (p: EvidencePlan, rows: readonly EvidenceCandidate[]) =>
		p.needs.flatMap((n) =>
			rows.map((r) => {
				const type = support[n.id + ":" + r.id] ?? "related_only";
				return {
					needId: n.id,
					candidateId: r.id,
					revision: r.revision,
					support: type,
					quote: type === "direct_support" || type === "partial_support" ? r.content : "",
				};
			}),
		),
	);
	return {
		query: question,
		mode: "full",
		candidateBudget: 4,
		limit: 3,
		maxSubqueries: 0,
		search: vi.fn(async () => records),
		recheck: vi.fn(async (r: EvidenceCandidate) => r),
		judge: { understand: vi.fn(async () => plan), judge },
		...options,
	} satisfies EvidenceSelectionOptions;
}
describe("memory evidence selection", () => {
	it("fills different information needs before duplicate direct evidence", async () => {
		const options = fixture({ "q1:a": "direct_support", "q1:b": "direct_support", "q2:c": "direct_support" });
		const out = await selectMemoryEvidence(options);
		expect(out.selected.map((r) => r.id)).toEqual(["a", "c"]);
		expect(out.coverage.map((c) => c.status)).toEqual(["covered", "covered"]);
		expect(out.evidence.map((c) => c.candidateId)).toEqual(["a", "c"]);
		expect(options.judge.judge).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(out)).not.toContain("Unrelated.");
	});
	it("keeps complementary partial quotes and reports which other question is missing", async () => {
		const out = await selectMemoryEvidence(
			fixture({ "q1:a": "partial_support", "q1:b": "partial_support", "q1:c": "partial_support" }),
		);
		expect(out.selected.map((r) => r.id)).toEqual(["a", "c"]);
		expect(out.coverage.map((c) => c.status)).toEqual(["partial", "missing"]);
	});
	it("drops a provisional partial record once every need it served has direct support", async () => {
		const out = await selectMemoryEvidence(
			fixture({
				"q1:a": "partial_support",
				"q2:a": "partial_support",
				"q1:b": "direct_support",
				"q2:c": "direct_support",
			}),
		);
		expect(out.selected.map((r) => r.id)).toEqual(["b", "c"]);
		expect(out.coverage.map((c) => c.status)).toEqual(["covered", "covered"]);
	});
	it("uses reserved slots only for unmet needs, even when the original retrieval is full", async () => {
		const search = vi.fn(async (q: string) => (q === question ? records : [row("z", "Every winter.")]));
		const options = fixture({ "q1:a": "direct_support", "q2:z": "direct_support" }, { maxSubqueries: 2, search });
		const out = await selectMemoryEvidence(options);
		expect(out.selected.map((r) => r.id)).toEqual(["a", "z"]);
		expect(search.mock.calls.map((c) => c[0])).toEqual([question, needs[1].text]);
		expect(out.trace.judgedIds.length).toBeLessThanOrEqual(4);
		expect(new Set(out.trace.judgedIds).size).toBe(out.trace.judgedIds.length);
		expect(out.trace.primarySelectedIds).toEqual(["a"]);
	});
	it("skips subsearches for an already covered plan", async () => {
		const options = fixture({ "q1:a": "direct_support", "q2:b": "direct_support" }, { maxSubqueries: 2 });
		await selectMemoryEvidence(options);
		expect(options.search).toHaveBeenCalledTimes(1);
		expect(options.judge.judge).toHaveBeenCalledTimes(1);
	});
	it("retains first-pass quotations only for opted-in offline evaluation and only if still authorized", async () => {
		const supported = { "q1:a": "direct_support", "q2:c": "direct_support" } as const;
		const trace = await selectMemoryEvidence(fixture(supported, { includePrimaryEvidence: true }));
		expect(trace.trace.primarySelectedEvidence.map((c) => c.candidateId)).toEqual(["a", "c"]);
		const normal = await selectMemoryEvidence(fixture(supported));
		expect(normal.trace.primarySelectedEvidence).toEqual([]);
		const options = fixture(supported, { includePrimaryEvidence: true, maxSubqueries: 2 });
		let changed = false;
		const judge = options.judge.judge;
		options.judge.judge = async (p, rows) => {
			if (rows.some((row) => row.id === "c")) changed = true;
			return judge(p, rows);
		};
		options.recheckBatch = (rows) => rows.filter((row) => !changed || row.id !== "a");
		const changedResult = await selectMemoryEvidence(options);
		expect(changedResult.trace.primarySelectedEvidence).toEqual([]);
		expect(changedResult.selected.map((row) => row.id)).toEqual(["c"]);
	});
	it("uses the primary tail when two needs share the original span and have no distinct subquery", async () => {
		const options = fixture({ "q1:a": "direct_support", "q2:c": "direct_support" }, { maxSubqueries: 2 });
		options.judge.understand = async () => ({
			...plan,
			needs: needs.map((need) => ({ ...need, text: question })),
		});
		const out = await selectMemoryEvidence(options);
		expect(out.selected.map((row) => row.id)).toEqual(["a", "c"]);
		expect(out.trace.subqueries).toBe(0);
		expect(out.trace.judgedIds).toHaveLength(4);
	});
	it("looks past overlapping primary hits without judging more unique candidates than the shared budget", async () => {
		const search = vi.fn(async (q: string, k: number) =>
			(q === question ? records : [...records.slice(0, 2), row("z", "Every winter.")]).slice(0, k),
		);
		const out = await selectMemoryEvidence(
			fixture({ "q1:a": "direct_support", "q2:z": "direct_support" }, { search, maxSubqueries: 1 }),
		);
		expect(out.selected.map((r) => r.id)).toEqual(["a", "z"]);
		expect(out.trace.searches.map((s) => s.limit)).toEqual([4, 4]);
		expect(out.trace.judgedIds.length).toBeLessThanOrEqual(4);
	});
	it("excludes revoked candidates before judge and rejects changed content after the judge", async () => {
		let judgingFinished = false;
		const options = fixture(
			{ "q1:a": "direct_support", "q2:c": "direct_support" },
			{
				recheck: async (r) => (r.id === "a" ? null : r.id === "c" && judgingFinished ? { ...r, revision: 2 } : r),
			},
		);
		const compare = options.judge.judge;
		options.judge.judge = async (p, rows) => {
			expect(rows.some((r) => r.id === "a")).toBe(false);
			const matrix = await compare(p, rows);
			judgingFinished = true;
			return matrix;
		};
		const out = await selectMemoryEvidence(options);
		expect(out.selected).toEqual([]);
		expect(out.coverage.map((c) => c.status)).toEqual(["missing", "missing"]);
	});
	it("checks the complete matrix and degrades without disclosing even the valid prefix", async () => {
		const options = fixture({ "q1:a": "direct_support" });
		const compare = options.judge.judge;
		options.judge.judge = async (p, rows) => (await compare(p, rows)).slice(0, -1);
		const out = await selectMemoryEvidence(options);
		expect(out.status).toBe("degraded");
		expect(out.reason).toBe("invalid-response");
		expect(out.selected).toEqual([]);
		expect(out.evidence).toEqual([]);
	});
	it("returns the raw rank order in judge-only mode, without understanding or coverage reranking", async () => {
		const options = fixture(
			{ "n1:a": "partial_support", "n1:b": "partial_support", "n1:c": "direct_support" },
			{ mode: "judge", limit: 2 },
		);
		const out = await selectMemoryEvidence(options);
		expect(out.selected.map((r) => r.id)).toEqual(["a", "b"]);
		expect(options.judge.understand).not.toHaveBeenCalled();
	});
	it("labels decomposition-only results unassessed and skips judging", async () => {
		const options = fixture({}, { mode: "decomposition", maxSubqueries: 2 });
		const out = await selectMemoryEvidence(options);
		expect(out.status).toBe("unjudged");
		expect(out.evidence).toEqual([]);
		expect(out.coverage.map((c) => c.status)).toEqual(["unassessed", "unassessed"]);
		expect(options.judge.judge).not.toHaveBeenCalled();
	});
	it("stops on ambiguity instead of treating nearby candidates as supported", async () => {
		const options = fixture({});
		options.judge.understand = async () => ({ ...plan, uncertain: true });
		const out = await selectMemoryEvidence(options);
		expect(out.status).toBe("uncertain");
		expect(out.selected).toEqual([]);
		expect(options.judge.judge).not.toHaveBeenCalled();
	});
	it("keeps a clear need in a partially ambiguous query and withholds every citation for the unclear need", async () => {
		const options = fixture({ "q1:a": "direct_support", "q2:c": "direct_support" });
		options.judge.understand = async () => ({ ...plan, needs: [needs[0], { ...needs[1], uncertain: true }] });
		const out = await selectMemoryEvidence(options);
		expect(out.status).toBe("judged");
		expect(out.selected.map((r) => r.id)).toEqual(["a"]);
		expect(out.coverage.map((c) => c.status)).toEqual(["covered", "unassessed"]);
	});
	it("fails closed and omits diagnostic bodies on timeouts and backend errors", async () => {
		const options = fixture({}, { timeoutMs: 25 });
		options.judge.judge = async () => new Promise(() => {});
		const timed = await selectMemoryEvidence(options);
		expect(timed).toMatchObject({ status: "degraded", reason: "timeout", selected: [] });
		options.judge.judge = async () => {
			throw new Error("private backend body");
		};
		const failed = await selectMemoryEvidence(options);
		expect(failed).toMatchObject({ status: "degraded", selected: [] });
		expect(JSON.stringify(failed)).not.toContain("private backend body");
	});
});
