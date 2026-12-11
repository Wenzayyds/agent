import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u);
const schema = z.object({
	records: z
		.array(
			z.object({
				id,
				content: z.string().min(1).max(4000),
				answer: z.string().min(1),
				access: z.enum(["verified", "outside", "withdrawn", "conflict"]).default("verified"),
				subject: id.optional(),
			}),
		)
		.min(1)
		.max(128),
	queries: z
		.array(
			z.object({
				id,
				query: z.string().min(1).max(500),
				needs: z.array(z.object({ id, text: z.string().min(1), evidence: z.array(id) })).min(1),
				hardNegatives: z.array(id),
			}),
		)
		.min(1)
		.max(200),
});
export type EvidenceDataset = z.infer<typeof schema>;
type Question = EvidenceDataset["queries"][number];

function unique(keys: string[]) {
	if (keys.length !== new Set(keys).size) throw new Error("Duplicate evidence benchmark label");
}

export function parseEvidenceDataset(input: unknown): EvidenceDataset {
	const data = schema.parse(input);
	unique(data.records.map((r) => r.id));
	unique(data.queries.map((q) => q.id));
	const records = new Map(data.records.map((r) => [r.id, r]));
	for (const record of data.records) {
		if (!record.content.includes(record.answer)) throw new Error("Answer span absent from fixture");
		if (
			record.access === "conflict" &&
			(!record.subject ||
				!data.records.some(
					(other) =>
						other.access === "conflict" && other.subject === record.subject && other.content !== record.content,
				))
		)
			throw new Error("Conflict fixture needs independent opposing evidence");
	}
	for (const q of data.queries) {
		unique(q.needs.map((n) => n.id));
		const gold = new Set(q.needs.flatMap((n) => n.evidence));
		for (const key of gold)
			if (records.get(key)?.access !== "verified") throw new Error("Invalid positive ground truth");
		for (const key of q.hardNegatives)
			if (!records.has(key) || gold.has(key)) throw new Error("Invalid hard negative");
		for (const need of q.needs) unique(need.evidence);
	}
	return data;
}

export interface EvidenceObservation {
	queryId: string;
	primary: string[];
	supplemental: string[];
	selected: string[];
	missingSpans?: string[];
	primarySelected: string[] | null;
	primaryMissingSpans?: string[];
}

const ratio = (count: number, total: number) => (total ? count / total : null);

export function scoreEvidenceRuns(queries: Question[], runs: EvidenceObservation[]) {
	const byId = new Map(runs.map((r) => [r.queryId, r]));
	if (runs.length !== queries.length || byId.size !== runs.length) throw new Error("Incomplete evidence benchmark");
	let correct = 0,
		returned = 0,
		totalGold = 0,
		rawGold = 0,
		eligibleGold = 0,
		removed = 0;
	let covered = 0,
		answerable = 0,
		complete = 0,
		compound = 0,
		noAnswer = 0,
		falseAdmission = 0;
	let addedGoldFromSupplement = 0,
		hardNegativeAdmissions = 0,
		mixedExact = 0,
		mixed = 0;
	const afterSupplement = {
		measured: 0,
		gainedNeeds: 0,
		lostNeeds: 0,
		addedGoldFromOriginalK: 0,
		newFalseAdmissionsOnUnanswerable: 0,
		clearedFalseAdmissionsOnUnanswerable: 0,
	};
	for (const q of queries) {
		const r = byId.get(q.id);
		if (!r) throw new Error("Missing observation for " + q.id);
		const selected = new Set(r.selected),
			primary = new Set(r.primary),
			available = new Set([...r.primary, ...r.supplemental]);
		const needs = q.needs.filter((n) => n.evidence.length);
		const gold = new Set(needs.flatMap((n) => n.evidence));
		const has = (k: string) => selected.has(k) && !r.missingSpans?.includes(k);
		const localCovered = needs.filter((n) => n.evidence.every(has)).length;
		const correctCount = [...gold].filter(has).length;
		answerable += needs.length;
		covered += localCovered;
		correct += correctCount;
		returned += selected.size;
		totalGold += gold.size;
		rawGold += [...gold].filter((k) => primary.has(k)).length;
		eligibleGold += [...gold].filter((k) => available.has(k)).length;
		removed += [...gold].filter((k) => available.has(k) && !has(k)).length;
		addedGoldFromSupplement += [...gold].filter(
			(k) => has(k) && !primary.has(k) && r.supplemental.includes(k),
		).length;
		if (r.primarySelected !== null) {
			afterSupplement.measured++;
			const before = (k: string) => !!r.primarySelected?.includes(k) && !r.primaryMissingSpans?.includes(k);
			afterSupplement.gainedNeeds += needs.filter((n) => !n.evidence.every(before) && n.evidence.every(has)).length;
			afterSupplement.lostNeeds += needs.filter((n) => n.evidence.every(before) && !n.evidence.every(has)).length;
			afterSupplement.addedGoldFromOriginalK += [...gold].filter(
				(k) => primary.has(k) && !before(k) && has(k),
			).length;
			if (!needs.length && !r.primarySelected.length && selected.size)
				afterSupplement.newFalseAdmissionsOnUnanswerable++;
			if (!needs.length && r.primarySelected.length && !selected.size)
				afterSupplement.clearedFalseAdmissionsOnUnanswerable++;
		}
		hardNegativeAdmissions += q.hardNegatives.filter((k) => selected.has(k)).length;
		if (needs.length === q.needs.length && needs.length > 1) {
			compound++;
			if (localCovered === needs.length) complete++;
		}
		if (!needs.length) {
			noAnswer++;
			if (selected.size) falseAdmission++;
		}
		if (needs.length && needs.length < q.needs.length) {
			mixed++;
			if (localCovered === needs.length && correctCount === selected.size) mixedExact++;
		}
	}
	return {
		queries: runs.length,
		rawRecallAtK: ratio(rawGold, totalGold),
		precision: ratio(correct, returned),
		recall: ratio(correct, totalGold),
		answerableNeedCoverage: ratio(covered, answerable),
		fullyAnswerableCompoundCoverage: ratio(complete, compound),
		mixedAnswerabilityExact: ratio(mixedExact, mixed),
		unanswerableFalseAdmission: ratio(falseAdmission, noAnswer),
		correctEvidenceRemoved: ratio(removed, eligibleGold),
		addedGoldFromSupplement,
		afterSupplement,
		hardNegativeAdmissions,
		counts: {
			correct,
			returned,
			totalGold,
			rawGold,
			eligibleGold,
			removed,
			covered,
			answerable,
			complete,
			compound,
			noAnswer,
			falseAdmission,
			mixed,
			mixedExact,
		},
	};
}
