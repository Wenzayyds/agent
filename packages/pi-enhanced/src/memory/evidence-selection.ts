import {
	EVIDENCE_LIMITS,
	type EvidenceCandidate,
	type EvidenceCell,
	type EvidenceJudge,
	EvidenceJudgeError,
	type EvidenceNeed,
	type EvidencePlan,
	validateEvidenceCells,
	validateEvidencePlan,
} from "./evidence-judge.ts";

export type EvidenceSelectionMode = "decomposition" | "judge" | "full";
export interface EvidenceSelectionOptions {
	query: string;
	mode: EvidenceSelectionMode;
	judge: EvidenceJudge;
	/** Search must use the caller's original type and visibility filters and return its redacted projection. */
	search(text: string, limit: number): Promise<readonly EvidenceCandidate[]>;
	recheck(candidate: EvidenceCandidate): Promise<EvidenceCandidate | null>;
	/** Synchronous closing check after asynchronous reads and immediately before dispatch. */
	recheckBatch?(candidates: readonly EvidenceCandidate[]): readonly EvidenceCandidate[];
	limit: number;
	candidateBudget?: number;
	maxSubqueries?: number;
	/** Include still-authorized first-pass quotations for a trusted, in-memory evaluation observer. */
	includePrimaryEvidence?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
}
export interface EvidenceSelectionTrace {
	decompositionFallback?: "invalid-response";
	primaryIds: string[];
	supplementalIds: string[];
	judgedIds: string[];
	primarySelectedIds: string[];
	primarySelectedEvidence: EvidenceCell[];
	searches: { needId?: string; limit: number; ids: string[] }[];
	retrievals: number;
	subqueries: number;
	judgments: number;
	understandings: number;
}
export interface EvidenceSelectionResult {
	status: "judged" | "unjudged" | "uncertain" | "degraded";
	reason?: EvidenceJudgeError["code"] | "invalid-options";
	plan: EvidencePlan;
	selected: EvidenceCandidate[];
	evidence: EvidenceCell[];
	coverage: { needId: string; status: "covered" | "partial" | "missing" | "unassessed" }[];
	/** Internal diagnostics. Tool formatters publish selected evidence and counts, never this trace. */
	trace: EvidenceSelectionTrace;
}

function sameSnapshot(a: EvidenceCandidate, b: EvidenceCandidate): boolean {
	return a.id === b.id && a.revision === b.revision && a.content === b.content;
}

function distinct(rows: readonly EvidenceCandidate[]): EvidenceCandidate[] {
	const byId = new Map<string, EvidenceCandidate>();
	for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
	return [...byId.values()];
}

function hasSupport(cell: EvidenceCell): boolean {
	return cell.support === "direct_support" || cell.support === "partial_support";
}

function coverage(plan: EvidencePlan, cells: EvidenceCell[], judged: boolean): EvidenceSelectionResult["coverage"] {
	return plan.needs.map((need) => {
		const matching = cells.filter((cell) => cell.needId === need.id);
		if (!judged || need.uncertain) return { needId: need.id, status: "unassessed" };
		if (matching.some((cell) => cell.support === "direct_support")) return { needId: need.id, status: "covered" };
		return { needId: need.id, status: matching.some(hasSupport) ? "partial" : "missing" };
	});
}

function selectRows(
	rows: EvidenceCandidate[],
	cells: EvidenceCell[],
	limit: number,
	cover: boolean,
): EvidenceCandidate[] {
	const byId = new Map<string, EvidenceCell[]>();
	for (const cell of cells) {
		const entries = byId.get(cell.candidateId) ?? [];
		entries.push(cell);
		byId.set(cell.candidateId, entries);
	}
	const supported = rows.filter((row) => byId.has(row.id));
	// The judge-only ablation filters the original ranking without coverage-based reordering.
	if (!cover) return supported.slice(0, limit);
	const chosen: EvidenceCandidate[] = [];
	const direct = new Set<string>();
	const quotes = new Map<string, Set<string>>();
	while (chosen.length < limit) {
		let best: EvidenceCandidate | undefined;
		let bestScore = [0, 0, 0];
		for (const row of supported) {
			if (chosen.includes(row)) continue;
			let newNeed = 0,
				newDirect = 0,
				complementary = 0;
			for (const cell of byId.get(row.id)!) {
				if (direct.has(cell.needId)) continue;
				if (!quotes.has(cell.needId)) newNeed++;
				if (cell.support === "direct_support") newDirect++;
				else if (!quotes.get(cell.needId)?.has(cell.quote.trim())) complementary++;
			}
			const score = [newNeed, newDirect, complementary];
			const firstDifference = score.findIndex((v, i) => v !== bestScore[i]);
			if (firstDifference >= 0 && score[firstDifference] > bestScore[firstDifference]) {
				best = row;
				bestScore = score;
			}
		}
		if (!best) break;
		chosen.push(best);
		for (const cell of byId.get(best.id)!) {
			if (cell.support === "direct_support") direct.add(cell.needId);
			const seen = quotes.get(cell.needId) ?? new Set<string>();
			seen.add(cell.quote.trim());
			quotes.set(cell.needId, seen);
		}
		// Direct evidence can supersede a provisional partial answer picked on an earlier pass.
		for (let i = chosen.length - 1; i >= 0; i--) {
			const otherCells = chosen.filter((row) => row !== chosen[i]).flatMap((row) => byId.get(row.id)!);
			const redundant = byId
				.get(chosen[i].id)!
				.every((cell) =>
					otherCells.some(
						(other) =>
							other.needId === cell.needId &&
							(other.support === "direct_support" ||
								(cell.support === "partial_support" && other.quote.trim() === cell.quote.trim())),
					),
				);
			if (redundant) chosen.splice(i, 1);
		}
	}
	return chosen;
}

function searchText(need: EvidenceNeed): string | undefined {
	// These strings were grounded in the original question by validateEvidencePlan.
	const context = [need.entity, need.attribute, ...need.conditions].filter(
		(s): s is string => !!s && !need.text.includes(s),
	);
	const query = [...new Set(context), need.text].join(" ");
	return [...query].length <= EVIDENCE_LIMITS.query ? query : undefined;
}

function bounded(n: number, lo: number, hi: number): boolean {
	return Number.isSafeInteger(n) && n >= lo && n <= hi;
}

export async function selectMemoryEvidence(o: EvidenceSelectionOptions): Promise<EvidenceSelectionResult> {
	const budget = o.candidateBudget ?? 8;
	const maxSubqueries = o.maxSubqueries ?? 2;
	const timeout = o.timeoutMs ?? 120_000;
	const trace: EvidenceSelectionTrace = {
		primaryIds: [],
		supplementalIds: [],
		judgedIds: [],
		primarySelectedIds: [],
		primarySelectedEvidence: [],
		searches: [],
		retrievals: 0,
		subqueries: 0,
		judgments: 0,
		understandings: 0,
	};
	let plan: EvidencePlan = {
		original: o.query,
		uncertain: false,
		needs: [
			{
				id: "n1",
				text: o.query,
				entity: null,
				attribute: null,
				conditions: [],
				answerType: null,
				uncertain: false,
			},
		],
	};
	function result(
		status: EvidenceSelectionResult["status"],
		selected: EvidenceCandidate[] = [],
		matrix: EvidenceCell[] = [],
	): EvidenceSelectionResult {
		const ids = new Set(selected.map((r) => r.id));
		const evidence = matrix.filter((c) => ids.has(c.candidateId) && hasSupport(c));
		return { status, selected, evidence, plan, coverage: coverage(plan, evidence, status === "judged"), trace };
	}
	if (
		!o.query.trim() ||
		[...o.query].length > EVIDENCE_LIMITS.query ||
		!bounded(budget, 1, EVIDENCE_LIMITS.candidates) ||
		!bounded(o.limit, 1, 50) ||
		!bounded(maxSubqueries, 0, 2) ||
		!bounded(timeout, 1, 300_000) ||
		!(["full", "decomposition", "judge"] as const).includes(o.mode)
	) {
		return { ...result("degraded"), reason: "invalid-options" };
	}
	const timer = AbortSignal.timeout(timeout);
	const signal = o.signal ? AbortSignal.any([timer, o.signal]) : timer;
	const gate = (rows: EvidenceCandidate[]) => {
		signal.throwIfAborted();
		if (!o.recheckBatch) return rows;
		const checked = o.recheckBatch(rows);
		return rows.filter((row) => checked.some((current) => sameSnapshot(row, current)));
	};
	async function current(rows: EvidenceCandidate[]): Promise<EvidenceCandidate[]> {
		signal.throwIfAborted();
		const checked = await Promise.all(rows.map((row) => o.recheck(row)));
		return rows.filter((row, i) => checked[i] && sameSnapshot(row, checked[i]!));
	}
	async function search(text: string, limit: number, needId?: string): Promise<EvidenceCandidate[]> {
		signal.throwIfAborted();
		trace.retrievals++;
		if (needId) trace.subqueries++;
		const rows = distinct((await o.search(text, limit)).slice(0, limit));
		const ids = rows.map((r) => r.id);
		trace.searches.push({ ...(needId && { needId }), limit, ids });
		if (!needId) trace.primaryIds = ids;
		return rows;
	}
	const matrix: EvidenceCell[] = [];
	const assessed: EvidenceCandidate[] = [];
	async function assess(rows: EvidenceCandidate[]) {
		// No await between the synchronous authorization gate and the judge invocation.
		const batch = gate(await current(rows));
		if (!batch.length) return;
		trace.judgments++;
		trace.judgedIds.push(...batch.map((r) => r.id));
		const cells = validateEvidenceCells(plan, batch, await o.judge.judge(plan, batch, signal));
		const visible = gate(await current(batch));
		const ids = new Set(visible.map((r) => r.id));
		const certain = new Set(plan.needs.filter((n) => !n.uncertain).map((n) => n.id));
		matrix.push(...cells.filter((c) => ids.has(c.candidateId) && certain.has(c.needId) && hasSupport(c)));
		assessed.push(...visible);
	}
	async function run(): Promise<EvidenceSelectionResult> {
		signal.throwIfAborted();
		if (o.mode !== "judge") {
			trace.understandings++;
			try {
				plan = validateEvidencePlan(o.query, await o.judge.understand(o.query, signal));
			} catch (error) {
				if (o.mode !== "full" || !(error instanceof EvidenceJudgeError) || error.code !== "invalid-response")
					throw error;
				signal.throwIfAborted();
				trace.decompositionFallback = error.code;
			}
		}
		const needs = plan.needs.filter((n) => !n.uncertain);
		if (plan.uncertain || !needs.length) return result("uncertain");
		const primary = await search(o.query, budget);
		const limit = Math.min(o.limit, budget);
		const reserve = needs.length > 1 && maxSubqueries > 0 ? Math.floor(budget / 2) : 0;
		const head = primary.slice(0, budget - reserve);
		if (o.mode !== "decomposition") await assess(head);
		trace.primarySelectedIds = (
			o.mode === "decomposition" ? head.slice(0, limit) : selectRows(assessed, matrix, limit, o.mode === "full")
		).map((r) => r.id);

		// If the first batch already answers every need, there is no reason to expand the search.
		const firstCoverage = coverage(plan, matrix, true);
		const missing = needs.filter((n) => firstCoverage.some((c) => c.needId === n.id && c.status === "missing"));
		const partial = needs.filter((n) => firstCoverage.some((c) => c.needId === n.id && c.status === "partial"));
		const gaps = new Map<string, string>();
		if (o.mode !== "judge" && budget > head.length) {
			for (const need of [...missing, ...partial]) {
				if (gaps.size >= maxSubqueries) break;
				const text = searchText(need);
				if (text && text !== o.query && !gaps.has(text)) gaps.set(text, need.id);
			}
		}
		const extra: EvidenceCandidate[] = [];
		for (const [i, [text, needId]] of [...gaps].entries()) {
			const remaining = budget - head.length - extra.length;
			if (!remaining) break;
			const quota = Math.ceil(remaining / (gaps.size - i));
			// Search the same depth as the original query so shared leading hits don't consume the reserved slots.
			const found = await search(text, budget, needId);
			const seen = new Set([...head, ...extra].map((r) => r.id));
			extra.push(...found.filter((r) => !seen.has(r.id)).slice(0, quota));
		}
		trace.supplementalIds = extra.map((r) => r.id);
		const tail = missing.length || partial.length ? primary.slice(head.length) : [];
		const pool = distinct([...head, ...extra, ...tail]).slice(0, budget);
		if (o.mode === "decomposition") {
			// Rank fusion uses retrieval order alone; this arm publishes no judged citations.
			const ranks = new Map<string, number>();
			for (const { ids } of trace.searches) {
				for (const [i, id] of ids.entries()) ranks.set(id, (ranks.get(id) ?? 0) + 1 / (60 + i + 1));
			}
			const visible = gate(await current(pool));
			visible.sort((a, b) => (ranks.get(b.id) ?? 0) - (ranks.get(a.id) ?? 0));
			return result("unjudged", visible.slice(0, limit));
		}
		await assess(pool.slice(head.length));
		const visible = gate(await current(assessed));
		if (o.includePrimaryEvidence) {
			const livePrimary = new Set(visible.filter((r) => trace.primarySelectedIds.includes(r.id)).map((r) => r.id));
			trace.primarySelectedEvidence = matrix.filter((c) => livePrimary.has(c.candidateId));
		}
		return result("judged", selectRows(visible, matrix, limit, o.mode === "full"), matrix);
	}
	// An injected judge can ignore its signal. Stop awaiting it and prevent any subsequent dispatch.
	let abort: (() => void) | undefined;
	try {
		const cancelled = new Promise<never>((_, reject) => {
			abort = () => reject(new Error("aborted"));
			signal.addEventListener("abort", abort, { once: true });
		});
		return await Promise.race([run(), cancelled]);
	} catch (error) {
		const reason = timer.aborted
			? "timeout"
			: signal.aborted
				? "aborted"
				: error instanceof EvidenceJudgeError
					? error.code
					: "unavailable";
		return { ...result("degraded"), reason };
	} finally {
		if (abort) signal.removeEventListener("abort", abort);
	}
}
