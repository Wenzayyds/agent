import type { MemoryEvidenceConfig } from "./config.ts";
import type { SessionEvidenceFactory } from "../context/session-evidence-budget.ts";
import type { EvidenceDecisionCache } from "./evidence-cache.ts";
import type { MemoryRecord, MemorySearchResult, MemoryVisibility, ScopedSearchQuery } from "./contracts.ts";
import { memorySourceDetails, object } from "./disclosure.ts";
import {
	validateEvidenceCells,
	EVIDENCE_LIMITS,
	type EvidenceCandidate,
	type EvidenceCell,
	type EvidenceModelCall,
} from "./evidence-judge.ts";
import {
	type EvidenceSelectionResult,
	type EvidenceSelectionTrace,
	selectMemoryEvidence,
} from "./evidence-selection.ts";
import { redactMemoryOutput } from "./output-safety.ts";
import { expandCandidateReference } from "./reference-expansion.ts";
import { searchMemoryReferences } from "./reference-search.ts";

function passage(row: MemoryRecord, root?: string): string {
	return [...redactMemoryOutput(row.content, root)].slice(0, EVIDENCE_LIMITS.passage).join("");
}

interface ToolOptions {
	config: MemoryEvidenceConfig;
	query: ScopedSearchQuery;
	root?: string;
	signal?: AbortSignal;
	factory: SessionEvidenceFactory;
	cache?: EvidenceDecisionCache;
	onTrace?: (trace: EvidenceSelectionTrace) => void;
	search(query: ScopedSearchQuery, lexicalOnly?: boolean): Promise<MemorySearchResult>;
	checkSession(): void;
	readCurrent(row: MemoryRecord): MemoryRecord | undefined;
}

/** The same renderer runs at tool completion and again in the existing model-request source policy. */
export function renderEvidenceToolResult(
	rows: readonly MemoryRecord[],
	root: string | undefined,
	recipe: unknown,
	limit: number,
): string {
	const view = object(recipe);
	const projectedLimit = view?.maximumCharacters;
	if (typeof projectedLimit === "number" && Number.isSafeInteger(projectedLimit) && projectedLimit >= 0)
		limit = Math.min(limit, projectedLimit);
	const invalidView = JSON.stringify({ status: "degraded", reason: "invalid-view", coverage: [], cells: [] });
	const invalid = invalidView.length <= limit ? invalidView : limit >= 2 ? "{}" : "0";
	if (
		!view ||
		typeof view.status !== "string" ||
		!["judged", "unjudged", "degraded", "uncertain"].includes(view.status) ||
		!Array.isArray(view.coverage) ||
		view.coverage.length > EVIDENCE_LIMITS.needs ||
		!Array.isArray(view.cells) ||
		view.cells.length > EVIDENCE_LIMITS.needs * EVIDENCE_LIMITS.candidates
	)
		return invalid;
	const needs = new Map<string, boolean>();
	for (const entry of view.coverage) {
		const need = object(entry);
		if (
			!need ||
			typeof need.needId !== "string" ||
			!/^[nq][1-4]$/u.test(need.needId) ||
			needs.has(need.needId) ||
			typeof need.status !== "string" ||
			!["covered", "partial", "missing", "unassessed"].includes(need.status)
		)
			return invalid;
		needs.set(need.needId, need.status === "unassessed");
	}
	const cells: EvidenceCell[] = [];
	const records: EvidenceCandidate[] = [];
	if (view.status === "unjudged") {
		for (const row of rows) records.push({ id: row.id, revision: row.revision, content: passage(row, root) });
	} else if (view.status === "judged") {
		for (const row of rows) {
			const text = passage(row, root);
			const seen = new Set<string>();
			for (const item of view.cells) {
				const c = object(item);
				if (c?.candidateId !== row.id || c.revision !== row.revision) continue;
				if (
					typeof c.needId !== "string" ||
					needs.get(c.needId) !== false ||
					seen.has(c.needId) ||
					(c.support !== "direct_support" && c.support !== "partial_support") ||
					typeof c.quote !== "string" ||
					!c.quote.trim() ||
					[...c.quote].length > EVIDENCE_LIMITS.quote ||
					!text.includes(c.quote) ||
					!row.content.includes(c.quote)
				)
					return invalid;
				seen.add(c.needId);
				cells.push({
					needId: c.needId,
					candidateId: row.id,
					revision: row.revision,
					support: c.support,
					quote: c.quote,
				});
			}
		}
	}
	const reasons = [
		"timeout",
		"aborted",
		"unavailable",
		"invalid-options",
		"invalid-response",
		"input-limit",
		"invalid-config",
		"invalid-view",
	];
	const reason = typeof view.reason === "string" && reasons.includes(view.reason) ? view.reason : undefined;
	function serialize(shown: readonly EvidenceCell[], unjudged: readonly EvidenceCandidate[]) {
		const coverage = [...needs].map(([needId, unknown]) => {
			const support = shown.filter((c) => c.needId === needId);
			const status =
				view?.status !== "judged" || unknown
					? "unassessed"
					: support.some((c) => c.support === "direct_support")
						? "covered"
						: support.length
							? "partial"
							: "missing";
			return { needId, status };
		});
		return JSON.stringify({
			status: view?.status,
			reason,
			coverage,
			cells: shown,
			...(view?.status === "unjudged" && { records: unjudged }),
		});
	}
	const full = serialize(cells, records);
	if (full.length <= limit) return full;
	// Give each distinct need a chance to fit. Never cut a quote or divert its remaining
	// budget to a prefix of an oversized record.
	const kept = new Set<EvidenceCell>();
	const covered = new Set<string>();
	const priority = [...cells].sort(
		(a, b) =>
			Number(b.support === "direct_support") - Number(a.support === "direct_support") ||
			JSON.stringify(a).length - JSON.stringify(b).length,
	);
	for (const group of [priority, cells]) {
		for (const cell of group) {
			if (kept.has(cell) || (group === priority && covered.has(cell.needId))) continue;
			if (serialize([...kept, cell], []).length <= limit) {
				kept.add(cell);
				covered.add(cell.needId);
			}
		}
	}
	const unjudged: EvidenceCandidate[] = [];
	for (const row of records) if (serialize([], [...unjudged, row]).length <= limit) unjudged.push(row);
	const clipped = serialize(
		cells.filter((c) => kept.has(c)),
		unjudged,
	);
	return clipped.length <= limit ? clipped : invalid;
}

export async function searchEvidenceTool(o: ToolOptions, characterBudget: number) {
	const { query, config } = o;
	const original = query.originalQuestion ?? query.text;
	const safe = redactMemoryOutput(original, o.root);
	const visibility: MemoryVisibility = query.visibility ?? {};
	const known = new Map<string, MemoryRecord>();
	const calls: EvidenceModelCall[] = [];
	let mode: MemorySearchResult["mode"] = "lexical";
	let fallbackReason: string | undefined;
	let adapterLookups = 0;
	const factory = o.factory;
	const modelOptions = { ...config, onCall: (call: EvidenceModelCall) => calls.push(call) };
	const check = (item: EvidenceCandidate): EvidenceCandidate | null => {
		o.checkSession();
		const observed = known.get(item.id);
		const current = observed && o.readCurrent(observed);
		return current && current.revision === item.revision && passage(current, o.root) === item.content ? item : null;
	};
	const answer = await selectMemoryEvidence({
		...config,
		query: safe,
		limit: query.limit ?? 10,
		signal: o.signal,
		includePrimaryEvidence: Boolean(o.onTrace),
		judge: {
			understand(text, signal) {
				o.checkSession();
				return factory(modelOptions, o.checkSession).understand(text, signal);
			},
			judge(plan, batch, signal) {
				o.checkSession();
				const authorize = () => {
					o.checkSession();
					if (!batch.every(check)) throw new Error("Memory evidence authorization changed");
				};
				const evaluate = async () => validateEvidenceCells(plan, batch, await factory(modelOptions, authorize).judge(plan, batch, signal));
				return o.cache ? o.cache.judge(JSON.stringify([config.model, visibility]), plan, batch, authorize, evaluate) : evaluate();
			},
		},
		async search(text, limit) {
			o.checkSession();
			const term = text === safe ? query.text : text;
			const legacy = config.mode === "decomposition";
			const retrieve = async (searchTerm: string) => {
				adapterLookups++;
				const result = await o.search({
					...query,
					text: searchTerm,
					limit,
					automatic: legacy,
					originalQuestion: legacy
						? ((text === safe ? query.originalQuestion : undefined) ?? (searchTerm !== term ? term : undefined))
						: undefined,
				});
				mode = result.mode;
				fallbackReason ??= result.fallbackReason;
				return result.records;
			};
			const rows = legacy
				? (await searchMemoryReferences(term, retrieve, query.preferenceKey === undefined)).records
				: await retrieve(term);
			const project = (rows: readonly MemoryRecord[]) => {
				const candidates: EvidenceCandidate[] = [];
				for (const row of rows) {
					const current = o.readCurrent(row);
					if (!current) continue;
					const content = passage(current, o.root);
					if (!content.trim()) continue;
					known.set(row.id, row);
					candidates.push({ id: row.id, revision: row.revision, content });
				}
				return candidates;
			};
			const primary = project(rows);
			if (config.mode !== "judge" || !config.referenceExpansion) return primary;
			return expandCandidateReference(primary, limit, async identifier => {
				o.checkSession();
				adapterLookups++;
				const linked = await o.search({
					...query,
					text: identifier,
					automatic: false,
					originalQuestion: undefined,
					lifecycles: ["active"],
					limit: 4,
				}, true);
				return project(linked.records);
			}, item => check(item) !== null);
		},
		recheck: async (item) => check(item),
		recheckBatch: (items) => items.filter((item) => check(item) !== null),
	});
	o.checkSession();
	o.onTrace?.(answer.trace);
	const live = answer.selected.flatMap((item) => {
		const row = known.get(item.id);
		const current = row && o.readCurrent(row);
		return current && current.revision === item.revision ? [current] : [];
	});
	const recipe: Pick<EvidenceSelectionResult, "status" | "coverage" | "reason"> & { cells: EvidenceCell[] } = {
		status: answer.status,
		coverage: answer.coverage,
		reason: answer.reason,
		cells: answer.evidence,
	};
	const body = renderEvidenceToolResult(live, o.root, recipe, characterBudget);
	const delivered = JSON.parse(body) as { status: string; cells: EvidenceCell[]; records?: EvidenceCandidate[] };
	const shown = new Set([...delivered.cells.map((c) => c.candidateId), ...(delivered.records ?? []).map((r) => r.id)]);
	const sources = live.filter((row) => shown.has(row.id));
	const retrieval = {
		mode,
		fallbackReason: fallbackReason ?? null,
		evidenceView: { ...recipe, status: delivered.status, cells: delivered.cells },
	};
	return {
		content: [{ type: "text" as const, text: body }],
		details: {
			...memorySourceDetails(sources, visibility, body, true),
			retrieval,
			count: sources.length,
			searchStrategy: config.mode,
			queries: [safe],
			evidence: {
				...delivered,
				needs: answer.plan.needs,
				calls,
				trace: {
					retrievals: answer.trace.retrievals,
					adapterLookups,
					subqueries: answer.trace.subqueries,
					judgments: answer.trace.judgments,
					understandings: answer.trace.understandings,
				},
			},
		},
	};
}
