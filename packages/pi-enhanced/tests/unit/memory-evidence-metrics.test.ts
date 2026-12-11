import { describe, expect, it } from "vitest";
import { parseEvidenceDataset, scoreEvidenceRuns } from "../../benchmarks/memory-v3/evidence-metrics.ts";

const dataset = {
	records: ["a", "b", "c", "d"].map((id) => ({ id, content: "Value " + id, answer: id })),
	queries: [
		{
			id: "both",
			query: "Which two and where?",
			needs: [
				{ id: "n1", text: "Which two?", evidence: ["a", "b"] },
				{ id: "n2", text: "Where?", evidence: ["c"] },
			],
			hardNegatives: ["d"],
		},
		{ id: "none", query: "Why?", needs: [{ id: "n1", text: "Why?", evidence: [] }], hardNegatives: ["d"] },
	],
};

describe("evidence benchmark measurements", () => {
	it("uses all complementary evidence for coverage, original K for recall and the final wire for false positives", () => {
		const data = parseEvidenceDataset(dataset);
		const summary = scoreEvidenceRuns(data.queries, [
			{
				queryId: "both",
				primary: ["a", "b", "d"],
				supplemental: ["c"],
				selected: ["a", "c"],
				primarySelected: ["a"],
			},
			{ queryId: "none", primary: ["d"], supplemental: [], selected: ["d"], primarySelected: ["d"] },
		]);
		expect(summary.rawRecallAtK).toBeCloseTo(2 / 3);
		expect(summary.precision).toBeCloseTo(2 / 3);
		expect(summary.recall).toBeCloseTo(2 / 3);
		expect(summary.answerableNeedCoverage).toBe(0.5);
		expect(summary.fullyAnswerableCompoundCoverage).toBe(0);
		expect(summary.unanswerableFalseAdmission).toBe(1);
		expect(summary.correctEvidenceRemoved).toBeCloseTo(1 / 3);
		expect(summary.addedGoldFromSupplement).toBe(1);
	});

	it("rejects missing observations, unknown labels, and hidden records marked as correct", () => {
		expect(() => scoreEvidenceRuns(parseEvidenceDataset(dataset).queries, [])).toThrow();
		expect(() => parseEvidenceDataset({ ...dataset, records: dataset.records.slice(1) })).toThrow();
		expect(() =>
			parseEvidenceDataset({ ...dataset, records: dataset.records.map((r) => ({ ...r, access: "outside" })) }),
		).toThrow();
	});
	it("does not count an ID when its own final quote omits the answer, and measures supplemental changes", () => {
		const data = parseEvidenceDataset(dataset);
		const result = scoreEvidenceRuns(data.queries, [
			{
				queryId: "both",
				primary: ["a", "b", "d"],
				supplemental: ["c"],
				selected: ["a", "b", "c"],
				missingSpans: ["b"],
				primarySelected: ["a"],
				primaryMissingSpans: [],
			},
			{ queryId: "none", primary: [], supplemental: ["d"], selected: ["d"], primarySelected: [] },
		]);
		expect(result.precision).toBe(2 / 4);
		expect(result.answerableNeedCoverage).toBe(1 / 2);
		expect(result.afterSupplement.gainedNeeds).toBe(1);
		expect(result.afterSupplement.newFalseAdmissionsOnUnanswerable).toBe(1);
	});
});
