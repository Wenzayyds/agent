import { AnswerEvidence } from "./answer-evidence.ts";
import type { MemoryRecord } from "./contracts.ts";

export { supportsRequestedAttribute } from "./answer-evidence.ts";

const identifierTokens = /[A-Za-z_$][A-Za-z0-9_$]*/gu;

export function isCodeIdentifier(term: string): boolean {
	return /^[A-Za-z_$][A-Za-z0-9_$]{2,79}$/u.test(term) && /[a-z][A-Z]|_/u.test(term);
}

export function containsIdentifier(question: string, term: string): boolean {
	return question.match(identifierTokens)?.includes(term) ?? false;
}

/** Keep literal search semantics first; retry only bounded code identifiers on zero hits. */
export async function searchMemoryReferences(
	text: string,
	search: (text: string) => Promise<readonly MemoryRecord[]>,
	allowPhrases = false,
): Promise<{
	records: readonly MemoryRecord[];
	strategy: "literal" | "code-identifier" | "phrase";
	queries: readonly string[];
}> {
	const queries = [text];
	const evidence = new AnswerEvidence(text);
	const lookup = async (term: string) => {
		const selected: MemoryRecord[] = [];
		for (const row of await search(term)) if (evidence.accepts(row, selected[0])) selected.push(row);
		return selected;
	};
	const records = await lookup(text);
	if (records.length) return { records, strategy: "literal", queries };
	const identifiers = [...new Set((text.match(identifierTokens) ?? []).filter(isCodeIdentifier))].slice(0, 3);
	for (const term of identifiers) {
		if (term === text) continue;
		queries.push(term);
		const found = await lookup(term);
		if (found.length) return { records: found, strategy: "code-identifier", queries };
	}
	const terms = text.trim().split(/\s+/u);
	if (
		allowPhrases &&
		terms.length >= 3 &&
		terms.length <= 12 &&
		terms.every((term) => /^[\p{L}\p{N}_-]+$/u.test(term))
	) {
		const phrases = new Set([
			terms.slice(-3).join(" "),
			terms.slice(0, 3).join(" "),
			terms.slice(1, 3).join(" "),
			terms.slice(-2).join(" "),
		]);
		phrases.delete(terms.join(" "));
		for (const phrase of phrases) {
			queries.push(phrase);
			const found = await lookup(phrase);
			if (found.length) return { records: found, strategy: "phrase", queries };
		}
	}
	return { records, strategy: "literal", queries };
}
