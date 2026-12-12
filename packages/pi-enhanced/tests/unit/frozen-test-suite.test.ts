import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSuiteCheckpoint, saveSuiteData } from "../../src/multi-local/suite-checkpoint.ts";
import type { DelegationState } from "../../src/multi-local/protocol.ts";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { freezeTestSuite, verifyFrozenSuite, gradeFrozenSuite } from "../../src/multi-local/frozen-suite.ts";
import type { PytestEvidence, PytestResult } from "../../src/sandbox/pytest.ts";

const plan = {
	criteria: [{ id: "positive", text: "Preserve positive values" }],
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
it("freezes the exact tested files, scope, goal assertions and pre-existing failures", () => {
	const generated = {
		content: "from calc import clamp\ndef test_keeps_positive():\n    assert clamp(3)==3\n",
		mapping: { test_keeps_positive: "positive" },
	};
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
			checkedSources: [path],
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

it("rejects inline and referenced pre-source preparations without rewriting the old checkpoint", () => {
	const dir = mkdtempSync(join(tmpdir(), "task-legacy-"));
	try {
		const old = { preparation: { format: 1, generated: { cases: [] } } };
		const suiteCheckpoint = saveSuiteData(dir, old);
		const path = join(dir, "artifacts", suiteCheckpoint + ".json");
		const original = readFileSync(path);
		for (const state of [{ suiteCheckpoint }, old]) {
			expect(() => loadSuiteCheckpoint(dir, state as unknown as DelegationState)).toThrow("MA4_REPREPARE_REQUIRED");
		}
		expect(readFileSync(path)).toEqual(original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
