import type { SandboxConfig } from "../sandbox/config.ts";
import { createPytestExecutor, type PytestConfig, pytestFileVersions } from "../sandbox/pytest.ts";
import { createTaskPytestEvidence, type PytestSnapshot } from "../sandbox/task-evidence.ts";
import { type FrozenTestSuite, gradeFrozenSuite, verifyFrozenSuite } from "./frozen-suite.ts";
import { type DelegatedTask, publicPytestDiagnostic, samePytestSnapshot, type TestReport } from "./protocol.ts";

export { samePytestSnapshot } from "./protocol.ts";

export const pytestPassed = (receipt: TestReport["receipt"]): boolean =>
	receipt.status === "passed" && receipt.exitCode === 0 && (receipt.completedPasses ?? 0) > 0;

export function createTestExecution(
	sandbox: SandboxConfig,
	policy: PytestConfig,
	frozen: false | { suite: FrozenTestSuite; taskId: string } = false,
) {
	const fullSuite = frozen !== false;
	const pytest = createPytestExecutor(
		sandbox,
		policy,
		false,
		fullSuite,
		fullSuite,
		frozen ? frozen.suite.files.filter((f) => f.source === "generated").map((f) => f.path) : [],
	);
	const evidence = createTaskPytestEvidence(sandbox, policy, () => true);
	return {
		async run(
			operation: Pick<DelegatedTask, "operationId" | "subtaskId">,
			sessionId: string,
			target: string,
			expected: PytestSnapshot,
			signal: AbortSignal | undefined,
			observe: (report: TestReport) => void,
		) {
			if (!samePytestSnapshot(evidence.source.current(target), expected)) throw new Error("MA1_STALE_WORKSPACE");
			if (frozen && !verifyFrozenSuite(frozen.suite, frozen.taskId, pytestFileVersions(sandbox, policy), policy))
				throw new Error("MA5_FROZEN_SUITE_CHANGED");
			let recorded = false;
			await pytest(fullSuite ? policy.tests : [target], signal, (snapshot, outcome) => {
				let preexistingOnly = false;
				if (frozen) {
					const grade = gradeFrozenSuite(
						frozen.suite,
						frozen.taskId,
						pytestFileVersions(sandbox, policy),
						policy,
						snapshot,
						outcome,
					);
					preexistingOnly = grade.verified && grade.preexistingFailures.length > 0;
					// Valid failing receipts still feed repair. A stale or incomplete pass cannot finish the task.
					if (
						!grade.verified &&
						(outcome.status === "passed" ||
							grade.reason === "STALE_SNAPSHOT" ||
							(outcome.status === "failed" && grade.reason !== "TARGET_OR_REGRESSION_FAILED"))
					)
						throw new Error("MA5_" + grade.reason);
				}
				const receipt = evidence.receipt(snapshot, outcome, fullSuite, target);
				if (!receipt || receipt.target !== target || !samePytestSnapshot(receipt, expected))
					throw new Error("MA1_RECEIPT_INVALID");
				observe({
					...(preexistingOnly && { preexistingOnly: true as const }),
					operationId: operation.operationId,
					subtaskId: operation.subtaskId,
					sessionId,
					workspaceRevision: expected.patchHash,
					...(fullSuite && { comparison: snapshot.comparison }),
					approvedTarget: target,
					executedTarget: receipt.target,
					receipt,
					...(receipt.status === "failed" && {
						diagnostic: publicPytestDiagnostic(
							outcome.diagnostic,
							fullSuite ? policy.tests : [target],
							frozen ? frozen.suite.files : [],
						),
					}),
					output: Buffer.from(outcome.output).subarray(0, 768).toString("utf8"),
					outputTruncated: outcome.truncated || Buffer.byteLength(outcome.output) > 768,
					failureKind: pytestPassed(receipt)
						? "none"
						: receipt.status === "failed" && outcome.assertionFailuresOnly === true
							? "assertion"
							: "test-failure",
				});
				recorded = true;
			});
			if (!recorded) throw new Error("MA1_RECEIPT_MISSING");
		},
	};
}
