import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
	freezeTestSuite,
	generatePytest,
	verifyFrozenSuite,
	gradeFrozenSuite,
} from "../../src/multi-local/frozen-suite.ts";
import type { PytestEvidence, PytestResult } from "../../src/sandbox/pytest.ts";

const plan = {
	criteria: [{ id: "positive", text: "Preserve positive values" }],
	cases: [{ id: "keeps_positive", criterionId: "positive", module: "calc", call: "clamp", args: [3], expected: 3 }],
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
it("requires each generated assertion to call an authorized implementation and check a literal or exception", () => {
	const generated = generatePytest(plan, ["calc.py"]);
	expect(generated.content).toContain("assert");
	const feature = generatePytest({ ...plan, cases: [{ ...plan.cases[0], requireApi: true }] }, ["calc.py"]);
	expect(feature.content).toContain("assert callable(subject)");
	expect(generated.mapping).toEqual({ test_keeps_positive: "positive" });
	for (const invalid of [
		{ ...plan, cases: [] },
		{ ...plan, code: "assert True" },
		{ ...plan, cases: [{ ...plan.cases[0], module: "sys" }] },
		{ ...plan, cases: [{ ...plan.cases[0], call: "__getattribute__" }] },
		{ ...plan, cases: [{ ...plan.cases[0], skip: true }] },
		{ ...plan, criteria: [...plan.criteria, { id: "uncovered", text: "untested" }] },
	])
		expect(() => generatePytest(invalid, ["calc.py"])).toThrow();
});
it("freezes the exact tested files, scope, goal assertions and pre-existing failures", () => {
	const generated = generatePytest(plan, ["calc.py"]);
	const path = "generated/test_goal.py";
	const legacy = "tests/test_old.py";
	const policy = { image: "sha256:" + "a".repeat(64), files: ["calc.py", path, legacy], tests: [path, legacy] };
	const node = path + "::test_keeps_positive";
	const past = legacy + "::test_preexisting";
	const stable = legacy + "::test_unchanged";
	const files = new Map([
		["calc.py", hash("bad")],
		[path, hash(generated.content)],
		[legacy, hash("legacy source")],
	]);
	const line = generated.content.split("\n").findIndex((s) => s.trim().startsWith("assert ")) + 1;
	const localSignature = hash('["' + path + '", ' + line + ', "AssertionError", "call"]');
	const baseline: PytestEvidence = {
		files,
		targets: policy.tests,
		canRunAgain: true,
		status: "failed",
		comparison: {
			scope: hash("scope"),
			complete: true,
			assertionsChecked: true,
			assertionNodes: [node],
			tests: [node, past, stable],
			failures: { [node]: localSignature, [past]: hash("existing") },
		},
	};
	const outcome: PytestResult = {
		targets: policy.tests,
		status: "failed",
		exitCode: 1,
		passed: 1,
		failed: 2,
		assertionFailuresOnly: true,
		output: "failed",
		truncated: false,
	};
	const draft = {
		taskId: "task",
		version: 1,
		intent: "bug" as const,
		criteria: plan.criteria,
		policy,
		files: [
			{ source: "generated" as const, path, ...generated },
			{ source: "existing" as const, path: legacy, content: "legacy source" },
		],
	};
	for (const intent of ["feature", "coverage"] as const)
		expect(() =>
			freezeTestSuite(
				{ ...draft, intent },
				{ ...baseline, comparison: { ...baseline.comparison!, assertionNodes: [] } },
				{ ...outcome, assertionFailuresOnly: false },
			),
		).toThrow("GENERATED_EXECUTION_ERROR");
	const suite = freezeTestSuite(draft, baseline, outcome);
	expect(suite.failToPass).toEqual([node]);
	expect(suite.passToPass).toEqual([stable]);
	expect(suite.preexistingFailures).toEqual([past]);
	const final = { ...baseline, comparison: { ...baseline.comparison!, failures: { [past]: hash("existing") } } };
	expect(gradeFrozenSuite(suite, "task", files, policy, final, { ...outcome, passed: 2, failed: 1 })).toEqual({
		verified: true,
		preexistingFailures: [past],
	});
	expect(
		gradeFrozenSuite(
			suite,
			"task",
			files,
			policy,
			{ ...final, comparison: { ...final.comparison, tests: [stable] } },
			{ ...outcome, passed: 1, failed: 0 },
		),
	).toMatchObject({ verified: false });
	expect(
		gradeFrozenSuite(suite, "task", new Map(files).set("calc.py", hash("changed")), policy, final, {
			...outcome,
			passed: 2,
			failed: 1,
		}),
	).toMatchObject({ verified: false });
	expect(verifyFrozenSuite(suite, "task", files, policy)).toBe(true);
	expect(verifyFrozenSuite({ ...suite, taskId: "other" }, "task", files, policy)).toBe(false);
	expect(verifyFrozenSuite(suite, "task", new Map(files).set(path, hash("forged")), policy)).toBe(false);
	expect(() =>
		freezeTestSuite(draft, { ...baseline, comparison: { ...baseline.comparison!, complete: false } }, outcome),
	).toThrow();
	expect(() =>
		freezeTestSuite(
			draft,
			{
				...baseline,
				comparison: {
					...baseline.comparison!,
					assertionNodes: [],
					failures: { ...baseline.comparison!.failures, [node]: hash("business-module import assertion") },
				},
			},
			outcome,
		),
	).toThrow("GENERATED_EXECUTION_ERROR");
	expect(() =>
		freezeTestSuite(
			draft,
			{ ...baseline, comparison: { ...baseline.comparison!, failures: { [past]: hash("existing") } } },
			{ ...outcome, failed: 1, passed: 2 },
		),
	).toThrow();
});
