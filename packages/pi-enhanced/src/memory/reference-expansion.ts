import type { EvidenceCandidate } from "./evidence-judge.ts";

const reference = /(?<![A-Za-z0-9])[A-Za-z]{2,10}-[0-9]{2,10}(?![A-Za-z0-9])/gu;

/** Reserve at most the last candidate slot for a literal cross-reference in the first passage. */
export async function expandCandidateReference(
	rows: EvidenceCandidate[],
	limit: number,
	lookup: (identifier: string) => Promise<EvidenceCandidate[]>,
	authorized: (candidate: EvidenceCandidate) => boolean,
): Promise<EvidenceCandidate[]> {
	const seed = rows[0];
	if (limit < 2 || !seed || !authorized(seed)) return rows;
	const identifier = seed.content.match(reference)?.[0];
	if (!identifier) return rows;
	const linked = await lookup(identifier);
	if (!authorized(seed)) return rows;
	const addition = linked.find(candidate =>
		!rows.some(row => row.id === candidate.id) &&
		authorized(candidate) && candidate.content.match(reference)?.includes(identifier)
	);
	return addition ? [...rows.slice(0, limit - 1), addition] : rows;
}
