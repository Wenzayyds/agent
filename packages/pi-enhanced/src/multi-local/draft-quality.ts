import { z } from "zod";
import { parseJsonEnvelope, qualityDraftBody } from "./draft-schema.ts";

const marker = "MA52_CONTRACT ";
const contractSchema = z.array(z.strictObject({
	module: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/).max(160),
	call: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
	kind: z.enum(["deterministic", "int-delta", "numeric-string-order"]),
})).min(1).max(12);
type Contract = z.infer<typeof contractSchema>;
type Case = z.infer<typeof qualityDraftBody>["cases"][number];
type Notice = { caseId: string; code: "duplicate_unproven" | "conflict_unproven" |
	"semantic_unverified" | "missing_observable_variation" | "missing_boundary_witness" };
export interface DraftQualityAudit {
	version: 1;
	verified: string[];
	notices: Notice[];
}

const api = (row: {module: string; call: string}) => row.module + ":" + row.call;

// This optional, literal user contract is read from the original public goal only.
// Neither the model reply, repository files, nor test outcomes can define these rules.
export function readQualityContract(goal: string): Contract {
	const lines = goal.split(/\r?\n/u).filter(line => line.startsWith(marker));
	if (!lines.length) return [];
	try {
		if (lines.length !== 1 || lines[0]!.length > 4096) throw Error();
		const outer = parseJsonEnvelope('{"rules":' + lines[0]!.slice(marker.length) + "}");
		const { rules } = z.strictObject({ rules: contractSchema }).parse(outer);
		if (new Set(rules.map(api)).size !== rules.length) throw Error();
		return rules;
	} catch {
		throw Error("MA4_QUALITY_CONTRACT invalid or ambiguous public contract");
	}
}

// Match the generated Python equality assertion, including bool/int equality and
// unordered dictionary equality. Invocation keys preserve JSON argument order
// and dictionary insertion order, which a Python implementation can observe.
function assertionKey(value: z.infer<ReturnType<typeof z.json>>): string {
	if (typeof value === "boolean") return value ? "1" : "0";
	if (Array.isArray(value)) return "[" + value.map(assertionKey).join(",") + "]";
	if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort()
		.map(key => JSON.stringify(key) + ":" + assertionKey(value[key]!)).join(",") + "}";
	return JSON.stringify(value);
}

function expectedNumber(row: Case, kind: Contract[number]["kind"] | undefined) {
	if (row.args.length !== 2) return;
	const [a,b] = row.args;
	if (kind === "int-delta" && typeof a === "number" && typeof b === "number" &&
		Number.isSafeInteger(a) && Number.isSafeInteger(b) && Number.isSafeInteger(a-b))
		return { value: a-b, witness: false };
	if (kind === "numeric-string-order" && typeof a === "string" && typeof b === "string" &&
		/^(0|[1-9][0-9]{0,14})$/u.test(a) && /^(0|[1-9][0-9]{0,14})$/u.test(b)) {
		const value = Math.sign(Number(a)-Number(b));
		return { value, witness: value !== (a < b ? -1 : a === b ? 0 : 1) };
	}
}

export function auditDraft(raw: unknown, goal: string, contract: Contract): DraftQualityAudit {
	const draft = qualityDraftBody.parse(raw);
	const publicText = goal.split(/\r?\n/u).filter(line => !line.startsWith(marker)).join("\n");
	const criteria = new Set<string>();
	for (const criterion of draft.criteria) {
		if (criteria.has(criterion.id) || !publicText.includes(criterion.basis))
			throw Error("MA4_QUALITY_BASIS invalid public quote or duplicate criterion ID " + criterion.id);
		criteria.add(criterion.id);
	}
	const outcomeByInput = new Map<string, { outcome: string; criteria: Set<string> }>();
	const groups = new Map<string, { id: string; inputs: Set<string>; outputs: Set<string> }>();
	const rules = new Map(contract.map(rule => [api(rule), rule.kind]));
	const witnesses = new Set<string>();
	const verified: string[] = [], notices: Notice[] = [];
	const note = (caseId: string, code: Notice["code"]) => notices.push({ caseId, code });
	for (const row of draft.cases) {
		if (!criteria.has(row.criterionId)) throw Error("MA4_QUALITY_CRITERION unknown ID in " + row.id);
		const target = api(row), rule = rules.get(target);
		const input = JSON.stringify(row.args), key = target + ":" + input;
		const outcome = row.raises ? "raises:" + row.raises : "value:" + assertionKey(row.expected!);
		const previous = outcomeByInput.get(key);
		if (previous && previous.outcome !== outcome) {
			if (rule) throw Error("MA4_QUALITY_CONTRADICTION same public input in " + row.id);
			note(row.id, "conflict_unproven");
		} else if (previous && previous.criteria.has(row.criterionId)) {
			if (rule) throw Error("MA4_QUALITY_DUPLICATE repeated test " + row.id);
			note(row.id, "duplicate_unproven");
		}
		if (previous) previous.criteria.add(row.criterionId);
		else outcomeByInput.set(key, { outcome, criteria: new Set([row.criterionId]) });

		const computed = expectedNumber(row, rule);
		if (computed) {
			if (row.expected !== computed.value || row.raises)
				throw Error("MA4_QUALITY_EXPECTED public contract mismatch in " + row.id);
			verified.push(row.id);
			if (computed.witness) witnesses.add(target);
		} else note(row.id, "semantic_unverified");
		if (row.quality.kind !== "example") {
			const groupKey = [target, row.criterionId, row.quality.kind].join(":");
			let group = groups.get(groupKey);
			if (!group) {
				group = { id: row.id, inputs: new Set(), outputs: new Set() };
				groups.set(groupKey, group);
			}
			group.inputs.add(input);
			group.outputs.add(outcome);
		}
	}
	for (const group of groups.values())
		if (group.inputs.size < 2 || group.outputs.size < 2) note(group.id, "missing_observable_variation");
	for (const rule of contract) {
		if (rule.kind !== "numeric-string-order" || witnesses.has(api(rule))) continue;
		const row = draft.cases.find(candidate => api(candidate) === api(rule));
		if (row) note(row.id, "missing_boundary_witness");
	}
	return { version: 1, verified, notices };
}
