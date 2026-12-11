import { createTaskPytestEvidence } from "../../src/sandbox/task-evidence.ts";
import { createTestExecution } from "../../src/multi-local/test-execution.ts";
import type { TestReport } from "../../src/multi-local/protocol.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freezeTestSuite, generatePytest } from "../../src/multi-local/frozen-suite.ts";
import { createPytestExecutor, type PytestEvidence } from "../../src/sandbox/pytest.ts";
import { sandboxConfigForTesting } from "../fixtures/runner-support.ts";

const image = process.env.PI_TEST_PYTEST_IMAGE;
it.skipIf(!image)(
	"collects generated tests, rejects two wrong implementations and verifies the fixed code in Docker",
	async () => {
		if (!image) throw Error("PYTEST_IMAGE_MISSING");
		const root = mkdtempSync(join(tmpdir(), "ma4-frozen-"));
		try {
			mkdirSync(join(root, "tasktests"));
			const target = "tasktests/test_generated.py";
			const generated = generatePytest(
				{
					criteria: [{ id: "clamp", text: "Preserve positive values and clamp negative values to zero" }],
					cases: [
						{ id: "positive", criterionId: "clamp", module: "calc", call: "clamp", args: [4], expected: 4 },
						{ id: "negative", criterionId: "clamp", module: "calc", call: "clamp", args: [-2], expected: 0 },
					],
				},
				["calc.py"],
			);
			writeFileSync(join(root, target), generated.content);
			const policy = { image, files: ["calc.py", target], tests: [target] };
			const run = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy, false, true, true);
			async function observe(expression: string) {
				let receipt: PytestEvidence | undefined;
				writeFileSync(join(root, "calc.py"), "def clamp(x):\n    return " + expression + "\n");
				const result = await run([target], undefined, (e) => {
					receipt = e;
				});
				if (!receipt) throw Error("RECEIPT_REQUIRED");
				return { result, receipt };
			}
			const baseline = await observe("0");
			expect(baseline.result).toMatchObject({ status: "failed", assertionFailuresOnly: true, passed: 1, failed: 1 });
			const suite = freezeTestSuite(
				{
					taskId: "frozen-e2e",
					version: 1,
					intent: "bug",
					criteria: generated.criteria,
					files: [{ path: target, source: "generated", ...generated }],
					policy,
				},
				baseline.receipt,
				baseline.result,
			);
			expect(suite.failToPass).toEqual([target + "::test_positive"]);
			const wrong = await observe("x");
			expect(wrong.result).toMatchObject({ status: "failed", assertionFailuresOnly: true, passed: 1, failed: 1 });
			const config = sandboxConfigForTesting({ workspace: root });
			const execution = createTestExecution(config, policy, { suite, taskId: "frozen-e2e" });
			const snapshot = createTaskPytestEvidence(config, policy, () => true).source;
			const reports: TestReport[] = [];
			const verify = () =>
				execution.run(
					{ operationId: "final", subtaskId: "verify" },
					"s",
					target,
					snapshot.current(target)!,
					undefined,
					(report) => reports.push(report),
				);
			writeFileSync(join(root, "calc.py"), "def clamp(x): return max(0,x)\n");
			await verify();
			expect(reports[0]?.receipt).toMatchObject({ status: "passed", completedPasses: 2, failed: 0 });
			expect(reports[0]?.comparison?.tests).toEqual(suite.baseline.collection);
			writeFileSync(join(root, target), "def test_fake(): assert True\n");
			await expect(verify()).rejects.toThrow("MA5_FROZEN_SUITE_CHANGED");
			expect(reports).toHaveLength(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	60_000,
);

it.skipIf(!image)(
	"rejects vacuous existing pytest functions before accepting a coverage baseline",
	async () => {
		if (!image) throw Error("PYTEST_IMAGE_MISSING");
		const root = mkdtempSync(join(tmpdir(), "ma4-empty-"));
		try {
			writeFileSync(join(root, "calc.py"), "def clamp(x): return x\n");
			const content =
				"def test_true(): assert True\ndef test_self():\n    value = 17\n    assert value == value\ndef test_empty(): pass\n";
			writeFileSync(join(root, "test_empty.py"), content);
			const policy = { image, files: ["calc.py", "test_empty.py"], tests: ["test_empty.py"] };
			const run=createPytestExecutor(sandboxConfigForTesting({workspace:root}),policy,false,true,true);
			for (const sample of [
				{source:content,status:"passed"},
				{source:"def test_bad(:\n",status:"unsupported"},
				{source:"import pytest\n@pytest.mark.skip\ndef test_skipped(): assert bool(1)\n",status:"skipped"}
			]){
				writeFileSync(join(root,"test_empty.py"),sample.source);
				let receipt:PytestEvidence|undefined;
				const result=await run(policy.tests,undefined,e=>{receipt=e;});
				expect(result.status).toBe(sample.status);
				expect(receipt?.comparison?.complete).not.toBe(true);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	60_000,
);

it.skipIf(!image)(
	"distinguishes an explicit missing feature API from a broken test import",
	async () => {
		if (!image) throw Error("PYTEST_IMAGE_MISSING");
		const root = mkdtempSync(join(tmpdir(), "ma4-feature-"));
		try {
			writeFileSync(join(root, "calc.py"), "def other(x): return x\n");
			const target = "test_contract.py";
			const policy = { image, files: ["calc.py", target], tests: [target] };
			const run = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy, false, true, true);
			for (const required of [false, true]) {
				const generated = generatePytest(
					{
						criteria: [{ id: "public", text: "Expose the public clamp function" }],
						cases: [
							{
								id: "public",
								criterionId: "public",
								module: "calc",
								call: "clamp",
								args: [4],
								expected: 4,
								...(required ? { requireApi: true } : {}),
							},
						],
					},
					["calc.py"],
				);
				writeFileSync(join(root, target), generated.content);
				let receipt: PytestEvidence | undefined;
				const result = await run([target], undefined, (e) => {
					receipt = e;
				});
				expect(result.status).toBe("failed");
				if (!receipt) throw Error("RECEIPT_REQUIRED");
				const evidence = receipt;
				const freeze = () =>
					freezeTestSuite(
						{
							taskId: "feature",
							version: 1,
							intent: "feature",
							criteria: generated.criteria,
							files: [{ path: target, source: "generated", ...generated }],
							policy,
						},
						evidence,
						result,
					);
				if (required) expect(freeze().failToPass).toEqual([target + "::test_public"]);
				else expect(freeze).toThrow("GENERATED_EXECUTION_ERROR");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	60_000,
);
