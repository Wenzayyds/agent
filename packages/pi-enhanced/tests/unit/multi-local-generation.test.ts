import { expect, it } from "vitest";
import { makeTestGenerationPrompt, parseTestGenerationReply } from "../../src/multi-local/test-generation.ts";
const goal = "Keep the account open for all non-negative values.";
it("preserves the original task and only permits known collected cases for coverage", () => {
	const target = "tests/test_balance.py::test_zero";
	const prompt = makeTestGenerationPrompt({
		mode: "auto",
		goal,
		sourceFiles: ["balance.py"],
		existingTests: ["tests/test_balance.py"],
		documents: ["README.md"],
		collectedTests: [target],
	});
	expect(prompt).toContain(goal);
	expect(prompt).toContain(target);
	expect(prompt).toContain("Never use !=");
	expect(prompt).toContain("exact relative paths");
	expect(prompt).toContain("in the same test");
	expect(prompt).toContain("no expressions");
	expect(prompt).toMatch(/32.*after parametrization/);
	expect(prompt).toContain("each parameter row");
	expect(prompt).toContain("import copy");
	expect(prompt).toContain("copy.deepcopy");
	expect(prompt).toContain("multiply");
	expect(prompt).toContain("dynamic");
	expect(prompt).toContain("assert items == before");
	expect(prompt).toContain("positional");
	const reply = { kind: "covered", criteria: [{ id: "zero", text: "zero remains open", tests: [target] }] };
	expect(parseTestGenerationReply(JSON.stringify(reply), "auto", [target])).toEqual(reply);
	expect(() => parseTestGenerationReply(JSON.stringify(reply), "generated", [target])).toThrow();
	expect(() => parseTestGenerationReply(JSON.stringify(reply), "auto", [])).toThrow();
});
it("rejects an empty draft or free-form model code and preserves requests for clarification", () => {
	expect(() =>
		parseTestGenerationReply(JSON.stringify({ kind: "draft", draft: { criteria: [], cases: [] } }), "generated"),
	).toThrow();
	expect(() => parseTestGenerationReply("import sys", "generated")).toThrow();
	const q = { kind: "clarification", question: "Is the upper bound inclusive?" };
	expect(parseTestGenerationReply(JSON.stringify(q), "generated")).toEqual(q);
});
