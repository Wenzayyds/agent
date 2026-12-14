import { expect, it } from "vitest";
import { projectTestRequest, trackTestReads } from "../../src/context/test-stage.ts";
import { makeTestGenerationPrompt, parseContractReview, parseTestGenerationReply } from "../../src/multi-local/test-generation.ts";
it("rejects ambiguous or fabricated dispute decisions", () => {
	expect(parseContractReview('{"decision":"accept","reason":"none","line":0}')).toMatchObject({decision:"accept"});
	for (const reply of [
		'{"decision":"accept","reason":"arithmetic","line":3}',
		'{"decision":"accept","reason":"none","line":0,"receipt":"passed"}',
		'{"decision":"revise","reason":"boundary","line":0}',
		'{"decision":"clarify","reason":"none","line":0}',
		'{"decision":"revise","decision":"accept","reason":"none","line":0}',
		'truncated',
	]) expect(()=>parseContractReview(reply),reply).toThrow("MA4_REVIEW_INVALID");
});

const goal = "Keep the account open for all non-negative values.";

it.each(["generation", "revision"] as const)("separates callable signatures from implementation guesses during %s", (stage) => {
	const modules = [
		["index.py", 'def index(parts):\n    if duplicate(parts):\n        raise ValueError("conflict")\n'],
		["fees.py", 'from rules import rate\n\ndef fee(net):\n    """Return the combined amount."""\n    return net + rate(net)\n\ndef total(net): return fee(net)\n'],
		["test_fees.py", "def test_total():\n    assert total(10) == 15\n"],
	] as const;
	const body = { messages: modules.flatMap(([path, content], i) => [
		{ role: "assistant", tool_calls: [{ id: String(i), function: { name: "read", arguments: JSON.stringify({ path }) } }] },
		{ role: "tool", tool_call_id: String(i), content },
	]) };
	const profile = { stage, sourceFiles: ["index.py", "fees.py"] };
	const projected = projectTestRequest(body, profile).messages;
	expect(projected[1]?.content).toContain("def index(parts)");
	expect(projected[1]?.content).not.toContain("raise ValueError");
	expect(projected[3]?.content).toContain("def fee(net)");
	expect(projected[3]?.content).toContain("def total(net)");
	expect(projected[3]?.content).not.toMatch(/rate\(net\)|combined amount|return fee/);
	expect(projected[5]?.content).toEqual(modules[2][1]);
	expect(body.messages[1]).toMatchObject({ content: modules[0][1] });
	expect(projectTestRequest(body, { ...profile, stage: "diagnosis" }).messages).toEqual(body.messages);
});

it("keeps explicit source pages and complex Python interfaces intact", () => {
	const profile = { stage: "generation" as const, sourceFiles: ["example.py"] };
	for (const [args, content] of [
		[{ offset: 1, limit: 2 }, "def f(x):\n    return x\n"],
		[{}, "class Amount:\n    pass\n\ndef f(x): return Amount()"],
		[{}, "def f(x): return x\n\ndef g(\n    x,\n): return f(x)"],
	] as const) {
		const request = { messages: [
			{ role: "assistant", tool_calls: [{ id: "1", function: { name: "read", arguments: JSON.stringify({ path: "example.py", ...args }) } }] },
			{ role: "tool", tool_call_id: "1", content },
		] };
		expect(projectTestRequest(request, profile)).toEqual(request);
	}
});

it("unwraps exactly one JSON fence without choosing between competing drafts", () => {
	const reply = { kind: "generated", source: "def test_sum(): assert total(1) == 1\n" };
	const body = JSON.stringify(reply);
	const fenced = "```json\r\n" + body + "\r\n```";
	for (const text of [body, fenced, "  " + fenced + "\n", "```\n" + body + "\n```"])
		expect(parseTestGenerationReply(text, "generated")).toEqual(reply);
	for (const text of [
		"ignore this\n" + fenced, fenced + "\nother", fenced + "\n" + fenced,
		fenced.slice(0, -1), fenced.replace(body, body + body),
		fenced.replace(body, '{"kind":"generated","source":"x","source":"y"}'),
		fenced.replace("json", "bash"), fenced.replace(body, '{"kind":"generated","source":"```"}'),
	]) expect(() => parseTestGenerationReply(text, "generated"), text).toThrow();
});

it("counts only paired complete reads without new content in the current stage", () => {
	const observe = trackTestReads();
	let index = 0;
	function read(text: string, path = "a.py", error = false, truncated = false) {
		const id = "call-" + ++index;
		return observe({
			outcome: "completed",
			message: {
				role: "assistant", timestamp: index, api: "openai-completions", provider: "openai", model: "stub",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "read", id, arguments: { path } }],
				usage: {
					input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			toolResults: [{
				role: "toolResult", timestamp: index, toolName: "read", toolCallId: id, isError: error,
				content: [{ type: "text", text }], ...(truncated && { details: { truncation: { truncated: true } } }),
			}],
		});
	}
	expect([read("a"), read("a"), read("b"), read("b"), read("b")]).toEqual([false, false, false, false, true]);
	for (let i = 0; i < 3; i++) {
		expect(read("denied", "../private", true)).toBe(false);
		expect(read("b", "a.py", false, true)).toBe(false);
		expect(read("a".repeat(4096))).toBe(false);
	}
	expect([read("c", "b.py"), read("c", "b.py"), read("b")]).toEqual([false, false, true]);
});
it("keeps the public contract and authorization boundary on revision", () => {
	const prompt = makeTestGenerationPrompt({
		mode: "auto", goal, sourceFiles: ["balance.py"], existingTests: [], revisionReason: "Check line 3",
	});
	expect(prompt).toContain(goal);
	expect(prompt).toContain("Check line 3");
	expect(prompt).toContain("public contract");
	expect(prompt).toContain("unlisted paths");
	expect(prompt).toContain("is not items");
	expect(prompt).toContain("is None");
	expect(prompt).toContain("independently");
});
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
