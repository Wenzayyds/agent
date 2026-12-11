import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createPytestExecutor } from "../../src/sandbox/pytest.ts";
import { sandboxConfigForTesting } from "../fixtures/runner-support.ts";

const benchmark = new URL("../../benchmarks/real-agent/", import.meta.url);
const file = (name: string) => readFileSync(new URL(name, benchmark));
const frozen = JSON.parse(file("ma-test-generation-cells.json").toString()) as {
	image: string;
	privateOracleSha256: string;
	cases: { id: string; files: Record<string, string> }[];
};
const oracleFile = file("ma-test-generation-oracles.json");
const oracle = JSON.parse(oracleFile.toString()) as Record<
	string,
	{ reference: string; mutant: string; hiddenTests: string }
>;

it("binds each public cell to the offline grading inputs", () => {
	expect(createHash("sha256").update(oracleFile).digest("hex")).toBe(frozen.privateOracleSha256);
	expect(frozen.cases.map((t) => t.id)).toEqual(Object.keys(oracle));
	for (const task of frozen.cases) {
		expect(Object.keys(task.files).every((name) => ["app.py", "test_public.py"].includes(name))).toBe(true);
	}
});

it.skipIf(!process.env.PI_TEST_PYTEST_IMAGE).each(frozen.cases)(
	"validates original, reference and mutant with the frozen grader: $id",
	async (task) => {
		expect(process.env.PI_TEST_PYTEST_IMAGE).toBe(frozen.image);
		const root = mkdtempSync(join(tmpdir(), "ma-test-grade-"));
		try {
			const { reference, mutant, hiddenTests } = oracle[task.id]!;
			writeFileSync(join(root, "test_grader.py"), hiddenTests);
			const execute = createPytestExecutor(sandboxConfigForTesting({ workspace: root }), {
				image: frozen.image,
				files: ["app.py", "test_grader.py"],
				tests: ["test_grader.py"],
			});
			for (const [source, expected] of [
				[task.files["app.py"]!, "failed"],
				[reference, "passed"],
				[mutant, "failed"],
			] as const) {
				writeFileSync(join(root, "app.py"), source);
				const receipt = await execute(["test_grader.py"]);
				expect(receipt.status, receipt.output).toBe(expected);
				expect(receipt.passed! + receipt.failed!).toBe(2);
				if (expected === "failed") expect(receipt.assertionFailuresOnly).toBe(true);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	45_000,
);
