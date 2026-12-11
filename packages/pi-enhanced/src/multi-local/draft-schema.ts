import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const criterion = z.strictObject({ id, text: z.string().min(1).max(512) });
const testCase = z
	.strictObject({
		id,
		criterionId: id,
		module: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}(\.[A-Za-z][A-Za-z0-9_]{0,63})*$/),
		call: name,
		args: z.array(z.json()).max(12),
		expected: z.json().optional(),
		raises: z
			.enum(["ValueError", "TypeError", "KeyError", "IndexError", "ZeroDivisionError", "OverflowError"])
			.optional(),
		requireApi: z.literal(true).optional(),
	})
	.meta({ oneOf: [{ required: ["expected"] }, { required: ["raises"] }] });
const caseQuality = z.strictObject({
	kind: z.enum(["example", "boundary", "transition"]),
	why: z.string().trim().min(1).max(96),
});
export const qualityDraftBody = z.strictObject({
	criteria: z.array(criterion.extend({ basis: z.string().trim().min(6).max(240) })).min(1).max(24),
	cases: z.array(testCase.extend({ quality: caseQuality }).meta({
		oneOf: [{ required: ["expected"] }, { required: ["raises"] }],
	})).min(1).max(32),
});
const qualityDraftReply = z.strictObject({ kind: z.literal("draft"), draft: qualityDraftBody });
const replies = {
	draft: z.strictObject({
		kind: z.literal("draft"),
		draft: z.strictObject({
			criteria: z.array(criterion).min(1).max(24),
			cases: z.array(testCase).min(1).max(32),
		}),
	}),
	clarification: z.strictObject({ kind: z.literal("clarification"), question: z.string().trim().min(1).max(1024) }),
	covered: z.strictObject({
		kind: z.literal("covered"),
		criteria: z
			.array(
				z.strictObject({
					id,
					text: z.string().min(1).max(1024),
					tests: z.array(z.string()).min(1).max(128),
				}),
			)
			.min(1)
			.max(32),
	}),
};
const example = {
	kind: "draft",
	draft: {
		criteria: [{ id: "empty", text: "Empty input yields zero." }],
		cases: [{ id: "empty_input", criterionId: "empty", module: "sample", call: "count", args: [[]], expected: 0 }],
	},
};

export function outputContract(mode: "auto" | "generated", quality = false) {
	const draft = quality ? qualityDraftReply : replies.draft;
	const schema = z.toJSONSchema(
		mode === "auto"
			? z.union([draft, replies.clarification, replies.covered])
			: z.union([draft, replies.clarification]),
	);
	return (
		"JSON Schema: " +
		JSON.stringify(schema) +
		"\nEach case must have exactly one of expected or raises. Example: " +
		JSON.stringify(quality ? {
			kind: example.kind,
			draft: {
				criteria: example.draft.criteria.map(c => ({ ...c, basis: c.text })),
				cases: example.draft.cases.map(c => ({ ...c, quality: { kind: "boundary", why: "The empty input has no items." } })),
			},
		} : example)
	);
}

// Only the outer envelope may be discarded. Reject a second value or a broken outer container.
export function parseJsonEnvelope(text: string): unknown {
	if (Buffer.byteLength(text) > 32768) throw Error("MA4_GENERATION_RESPONSE_TOO_LARGE");
	const start = text.indexOf("{");
	if (start < 0) throw Error("MA4_DRAFT_FORMAT $: expected JSON object");
	const prefix = text.slice(0, start);
	const fence = /(?:^|\n)[ \t]*```(?:json)?[ \t]*\r?\n\s*$/i.exec(prefix);
	const intro = fence ? prefix.slice(0, fence.index) : prefix;
	if (intro.length > 1024 || /[\[\]{}]|```/.test(intro)) throw Error("MA4_DRAFT_FORMAT $: ambiguous prefix");
	const keys: (Set<string> | null)[] = [];
	let quoted = false,
		escaped = false,
		stringStart = 0;
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (escaped) escaped = false;
			else if (c === "\\") escaped = true;
			else if (c === '"') {
				quoted = false;
				let next = i + 1;
				while (next < text.length && /\s/.test(text[next]!)) next++;
				const objectKeys = keys.at(-1);
				if (objectKeys && text[next] === ":") {
					let key: string;
					try {
						key = JSON.parse(text.slice(stringStart, i + 1));
					} catch {
						throw Error("MA4_DRAFT_FORMAT $: invalid key");
					}
					if (objectKeys.has(key)) throw Error("MA4_DRAFT_FORMAT $: duplicate property");
					objectKeys.add(key);
				}
			}
		} else if (c === '"') {
			quoted = true;
			stringStart = i;
		} else if (c === "{" || c === "[") {
			keys.push(c === "{" ? new Set() : null);
			if (keys.length > 32) throw Error("MA4_DRAFT_FORMAT $: nesting limit");
		} else if (c === "}" || c === "]") {
			keys.pop();
			if (keys.length) continue;
			let tail = text.slice(i + 1).trim();
			if (fence) {
				if (!/^```(?:\s|$)/.test(tail)) throw Error("MA4_DRAFT_FORMAT $: incomplete fence");
				tail = tail.slice(3);
			}
			if (tail.length > 1024 || /[{}\[\]]|```/.test(tail)) throw Error("MA4_DRAFT_FORMAT $: ambiguous suffix");
			try {
				return JSON.parse(text.slice(start, i + 1));
			} catch {
				throw Error("MA4_DRAFT_FORMAT $: invalid JSON");
			}
		}
	}
	throw Error("MA4_DRAFT_FORMAT $: incomplete JSON");
}

export function validatedReply(text: string, mode: "auto" | "generated", quality = false) {
	const value = parseJsonEnvelope(text);
	const kind = value && typeof value === "object" && "kind" in value ? value.kind : undefined;
	if (kind !== "draft" && kind !== "clarification" && !(kind === "covered" && mode === "auto"))
		throw Error("MA4_DRAFT_SCHEMA $.kind: unsupported or missing");
	const parsed = (quality && kind === "draft" ? qualityDraftReply : replies[kind]).safeParse(value);
	if (!parsed.success) {
		const issue = parsed.error.issues[0]!;
		const path = issue.path
			.map((p) =>
				typeof p === "number"
					? "[" + p + "]"
					: "." + (/^[A-Za-z][a-zA-Z0-9_]{0,47}$/.test(String(p)) ? String(p) : "<field>"),
			)
			.join("");
		throw Error("MA4_DRAFT_SCHEMA $" + path + ": " + issue.code);
	}
	if (parsed.data.kind === "draft")
		parsed.data.draft.cases.forEach((c, i) => {
			if (Object.hasOwn(c, "expected") === Object.hasOwn(c, "raises"))
				throw Error(
					"MA4_DRAFT_SCHEMA $.draft.cases[" + i + "].expected: specify exactly one of expected or raises",
				);
		});
	return parsed.data;
}
