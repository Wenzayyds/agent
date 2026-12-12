import { it, expect } from "vitest";
import { parseTestGenerationReply } from "../../src/multi-local/test-generation.ts";
const valid = '{"kind":"clarification","question":"Which boundary?"}';
it("accepts one complete object within a bounded explanation or fence", () => {
	for (const body of [
		valid,
		"说明\n\u0060\u0060\u0060json\n" + valid + "\n\u0060\u0060\u0060",
		"说明 " + valid + " 完",
	])
		expect(parseTestGenerationReply(body, "generated").kind).toBe("clarification");
});
it("rejects ambiguous, truncated and incorrectly nested proposals", () => {
	for (const body of [valid + " " + valid, valid + " {", "[" + valid + "]", valid.slice(0, -1)])
		expect(() => parseTestGenerationReply(body, "generated")).toThrow();
	expect(() => parseTestGenerationReply('{"kind":"draft","criteria":[],"cases":[]}', "generated")).toThrow(/MA4_/);
});

it("rejects duplicate keys and reports the unsupported legacy payload", () => {
	expect(() =>
		parseTestGenerationReply('{"kind":"clarification","kind":"clarification","question":"x"}', "generated"),
	).toThrow(/duplicate property/);
	const wrong = {
		kind: "draft",
		draft: {
			criteria: [{ id: "one", text: "One" }],
			cases: [{ id: "one", criterionId: "one", module: "app", call: "check", expected: 1 }],
		},
	};
	expect(() => parseTestGenerationReply(JSON.stringify(wrong), "generated")).toThrow(/MA4_/);
});

it("preserves direct pytest bytes and rejects path control, ambiguity and oversized source", () => {
	const source = "from calc import add\r\ndef test_add(): assert add(1,2) == 3\r\n";
	const reply = { kind: "generated", source };
	expect(parseTestGenerationReply(JSON.stringify(reply), "generated")).toEqual(reply);
	for (const invalid of [
		{ ...reply, path: "../bad.py" },
		{ ...reply, source: "x".repeat(65537) },
		{ ...reply, source: "" },
		{ ...reply, source: "\\u0000".replace("\\u0000", "\0") },
	]) {
		expect(() => parseTestGenerationReply(JSON.stringify(invalid), "generated")).toThrow();
	}
});
