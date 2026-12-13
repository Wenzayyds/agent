import { createTaskPytestEvidence } from "../../src/sandbox/task-evidence.ts";
import { createTestExecution } from "../../src/multi-local/test-execution.ts";
import type { TestReport } from "../../src/multi-local/protocol.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freezeTestSuite } from "../../src/multi-local/frozen-suite.ts";
import { createPytestExecutor, type PytestEvidence } from "../../src/sandbox/pytest.ts";
import { sandboxConfigForTesting } from "../fixtures/runner-support.ts";

const image = process.env.PI_TEST_PYTEST_IMAGE;
async function checkDraft(source: string, implementation = "def echo(x): return x\n", timeoutMs = 30000) {
	if (!image) throw Error("PYTEST_IMAGE_MISSING");
	const root = mkdtempSync(join(tmpdir(), "pi-generated-"));
	try {
		const target = "test_generated.py";
		writeFileSync(join(root, "calc.py"), implementation);
		writeFileSync(join(root, target), source);
		const policy = { image, files: ["calc.py", target], tests: [target], timeoutMs };
		let evidence: PytestEvidence | undefined;
		const result = await createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy,
			false, true, true, [target])([target], undefined, (e) => { evidence = e; });
		return { result, comparison: evidence?.comparison };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const rows = (label: string, n: number) =>
	`@pytest.mark.parametrize("${label}", ${JSON.stringify(Array.from({ length: n }, (_, i) => i))})\n`;
const imports = "import pytest\nfrom calc import echo\n";
it.skipIf(!image)("counts single rows, stacked products and plain tests without dropping any case", async () => {
	const draft = imports + rows("n", 3) + "def test_single(n): assert echo(n)==n\n" +
		rows("x", 4) + rows("y", 7) + "def test_pair(x,y): assert echo([x,y])==[x,y]\n" +
		"def test_plain(): assert echo(1)==1\n";
	const ok = await checkDraft(draft);
	expect(ok.result).toMatchObject({ status: "passed", passed: 32 });
	expect(ok.comparison?.tests).toHaveLength(32);
	const tooMany = await checkDraft(draft + "def test_extra(): assert echo(2)==2\n", "raise RuntimeError('must not import')\n");
	expect(tooMany.result.status).toBe("unsupported");
	expect(tooMany.result.output).toContain("STATIC GENERATED_CASE_LIMIT 33");
	expect(tooMany.comparison).toBeUndefined();
}, 30000);

it.skipIf(!image)("rejects computed parameters before import and enforces actual pytest collection and timeout", async () => {
	const dynamic = await checkDraft(imports + "@pytest.mark.parametrize('x', echo([1]))\ndef test_dynamic(x): assert echo(x)==x\n");
	expect(dynamic.result.status).toBe("unsupported");
	expect(dynamic.result.output).toContain("DYNAMIC_PARAMETERS");
	const draft = imports + "from calc import test_more\ndef test_plain(): assert echo(1)==1\n";
	const collected = await checkDraft(draft, "import pytest\ndef echo(n): return n\n" + rows("n", 32) +
		"def test_more(n): assert echo(n)==n\n");
	expect(collected.result.status).toBe("unsupported");
	expect(collected.result.output).toContain("COLLECTION GENERATED_CASE_LIMIT 33");
	expect(collected.comparison).toBeUndefined();
	const stalled = await checkDraft(draft, "import time\ntime.sleep(30)\n", 1500);
	expect(stalled.result.status).toBe("timeout");
	expect(stalled.comparison).toBeUndefined();
}, 30000);

it.skipIf(!image)("checks input snapshots and result containers against actual calls, including mutating code", async () => {
	const draft = imports + `import copy
def test_snapshot():
    items = [{"id": 2}, {"id": 1}]
    before = copy.deepcopy(items)
    result = echo(items)
    assert len(result) == 2
    assert result[0]["id"] == 2
    assert items == before
def test_state():
    order = {"qty": 2}
    snapshot = order.copy()
    echo(order)
    assert order == snapshot
def test_inline():
    numbers = [1, 2]
    echo(numbers)
    assert numbers == [1, 2]
`;
	expect((await checkDraft(draft)).result).toMatchObject({ status: "passed", passed: 3 });
	const mutant = await checkDraft(draft, "def echo(x):\n    if isinstance(x, list) and isinstance(x[0],dict): x[1]['id']=9\n    else: x.clear()\n    return x\n");
	expect(mutant.result).toMatchObject({ status: "failed", failed: 3, assertionFailuresOnly: true });
	expect(mutant.comparison?.assertionNodes).toHaveLength(3);
	const state = await checkDraft(imports + `@pytest.mark.parametrize("items", [[1], [2,3]])
def test_state(items):
    before = items[:]
    result = echo(items)
    assert result.values == before
    assert items == before
`, "class State:\n    def __init__(self, values): self.values = values\ndef echo(x): return State(x)\n");
	expect(state.result).toMatchObject({ status: "passed", passed: 2 });
}, 30000);

it.skipIf(!image)("rejects fake state evidence, unrelated calls and unapproved container operations", async () => {
	for (const body of [
		"x = [1]\n    echo([2])\n    assert x == [1]",
		"x = [1]\n    echo(x)\n    before = copy.deepcopy(x)\n    assert x == before",
		"x = [1]\n    alias = x\n    echo(x)\n    assert x == alias",
		"x = echo(1)\n    assert x == x",
		"x = 1\n    echo(x)\n    assert x == 1",
		"x = []\n    echo(x)\n    assert x == x",
		"x = echo(1)\n    assert x.real == x",
		"x = echo([1])\n    x.clear()\n    assert x == []",
		"x = copy.copy.__globals__\n    assert echo(1) == 1",
		"x = echo(1)\n    assert x.__class__ == 1",
		"echo = copy.deepcopy\n    assert echo(1) == 1",
	]) {
		const invalid = await checkDraft(imports + "import copy\ndef test_bad():\n    " + body + "\n");
		expect(invalid.result.status, body).toBe("unsupported");
		expect(invalid.comparison).toBeUndefined();
	}
}, 60000);
it.skipIf(!image)(
	"collects generated tests, rejects two wrong implementations and verifies the fixed code in Docker",
	async () => {
		if (!image) throw Error("PYTEST_IMAGE_MISSING");
		const root = mkdtempSync(join(tmpdir(), "ma4-frozen-"));
		try {
			mkdirSync(join(root, "tasktests"));
			const target = "tasktests/test_generated.py";
			const generated = {
				content:
					"from calc import clamp\ndef test_positive(): assert clamp(4)==4\ndef test_negative(): assert clamp(-2)==0\n",
				criteria: [{ id: "clamp", text: "Preserve positives and clamp negatives" }],
				mapping: { test_positive: "clamp", test_negative: "clamp" },
			};
			writeFileSync(join(root, target), generated.content);
			const policy = { image, files: ["calc.py", target], tests: [target] };
			const run = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy, false, true, true, [
				target,
			]);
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
			const run = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy, false, true, true);
			for (const sample of [
				{ source: content, status: "passed" },
				{ source: "def test_bad(:\n", status: "unsupported" },
				{ source: "import pytest\n@pytest.mark.skip\ndef test_skipped(): assert bool(1)\n", status: "skipped" },
			]) {
				writeFileSync(join(root, "test_empty.py"), sample.source);
				let receipt: PytestEvidence | undefined;
				const result = await run(policy.tests, undefined, (e) => {
					receipt = e;
				});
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
			const run = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), policy, false, true, true, [
				target,
			]);
			for (const required of [false, true]) {
				const generated = {
					content:
						"import calc\ndef test_public():\n" +
						(required ? "    assert hasattr(calc, 'clamp')\n" : "") +
						"    assert calc.clamp(4)==4\n",
					criteria: [{ id: "public", text: "Expose clamp" }],
					mapping: { test_public: "public" },
				};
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

it.skipIf(!image)(
	"checks real Python syntax, fixtures, exceptions and rejects unsafe generated source before collection",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-source-gate-"));
		try {
			const target = "test_generated.py";
			writeFileSync(
				join(root, "calc.py"),
				"def inc(n):\n    if n<0: raise ValueError('negative')\n    return n+1\n",
			);
			const policy = { image: image!, files: ["calc.py", target], tests: [target] };
			const run = async (content: string) => {
				writeFileSync(join(root, target), content);
				let evidence: PytestEvidence | undefined;
				const result = await createPytestExecutor(
					sandboxConfigForTesting({ workspace: root }),
					policy,
					false,
					true,
					true,
					[target],
				)([target], undefined, (e) => {
					evidence = e;
				});
				return { result, evidence };
			};
			const valid = await run(`import pytest
from calc import inc
@pytest.fixture
def value(): return 3
def test_fixture(value): assert inc(value)==4
def test_negative():
    with pytest.raises(ValueError):
        inc(-1)
`);
			expect(valid.result).toMatchObject({ status: "passed", passed: 2 });
			expect(valid.evidence?.comparison?.checkedSources).toEqual([target]);
			for (const body of [
				"# coding: latin-1\ndef test_cookie(): assert inc(1)==2",
				"import os; os._exit(0)",
				"print('100 passed')",
				"import socket",
				"def pytest_configure(config): pass",
				"def test_broken(: pass",
				"def helper(): assert inc(1)==2",
				"def test_empty(): pass",
				"def test_true(): assert True",
				"def test_self(): assert inc(1)==inc(1)",
				"def test_dunder(): assert inc.__call__(3)==4",
				"import pytest\n@pytest.mark.xfail\ndef test_fake(): assert inc(1)==2",
				"def test_dynamic(): assert eval('1')==1",
				"def test_zero(): assert inc(0)==1\ndef test_duplicate(): assert inc(0)==2",
				"from sys import exit\ndef test_call(): assert exit(0)==1",
			]) {
				const invalid = await run("from calc import inc\n" + body + "\n");
				expect(invalid.result.status, body).toBe("unsupported");
				expect(invalid.evidence?.comparison).toBeUndefined();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	90000,
);
