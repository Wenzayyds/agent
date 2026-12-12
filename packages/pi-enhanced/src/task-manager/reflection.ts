import type { TaskRuntimeBinding, TaskSnapshot } from "./contracts.ts";
import type { TaskService } from "./service.ts";

/** Move to the next work item only after the service verifies the current Docker snapshot. */
export function advanceTestedStep(
	service: TaskService,
	binding: TaskRuntimeBinding,
	toolCallId: string,
	host?: { check: (snapshot: TaskSnapshot) => void; checkpoint?: (snapshot: TaskSnapshot) => void },
) {
	const { taskId, stepId } = binding;
	const snapshot = service.get(taskId);
	const step = snapshot?.steps.find((s) => s.stepId === stepId);
	if (
		!step ||
		step.validation?.kind !== "pytest" ||
		!snapshot?.evidence.some(
			(e) =>
				e.stepId === stepId &&
				e.kind === "sandbox_pytest" &&
				e.toolCallId === toolCallId &&
				e.confidenceClass === "validated",
		)
	)
		return;
	const result = service.provider.transaction(() => {
		const verifying =
			step.status === "running"
				? service.transitionStep(taskId, stepId, step.revision, "verifying", "sandbox:pytest")
				: snapshot;
		const checked = verifying.steps.find((s) => s.stepId === stepId)!;
		const completed = service.transitionStep(taskId, stepId, checked.revision, "completed", "sandbox:pytest");
		if (host && completed.steps.some((s) => s.status === "blocked")) host.check(completed);
		const advanced = service.continuePlan(completed, "sandbox:pytest");
		host?.checkpoint?.(advanced);
		return advanced;
	});
	service.bindPlan(result, binding.sessionId, binding.branchLeafId);
	return result;
}

export function reviewEvidence(service: TaskService, snapshot: TaskSnapshot) {
	const attempts = service.provider.getAttempts(snapshot.task.taskId);
	const source = service.pytestSource?.();
	return {
		steps: snapshot.steps.map((step) => {
			const last = attempts.findLast((a) => a.stepId === step.stepId && a.toolName === "run_tests");
			const evidence =
				last && snapshot.evidence.find((e) => e.kind === "sandbox_pytest" && e.attemptId === last.attemptId);
			const receipt = evidence?.pytest;
			const current = receipt && source?.current(receipt.target);
			return {
				ordinal: step.ordinal,
				status: step.status,
				currentPytest:
					!!current &&
					!!receipt &&
					step.validation?.kind === "pytest" &&
					step.validation.expectedSha256 === receipt.testHash &&
					step.validation.target === receipt.target &&
					last?.state === "succeeded" &&
					evidence?.confidenceClass === "validated" &&
					current.workspaceId === receipt.workspaceId &&
					current.patchHash === receipt.patchHash &&
					current.testHash === receipt.testHash &&
					current.policyHash === receipt.policyHash,
			};
		}),
		// References point into Pi's existing transcript. Never copy file contents or raw test output into a new message.
		operations: attempts
			.filter((a) => ["edit", "write", "run_tests"].includes(a.toolName))
			.slice(-24)
			.map((a) => ({ tool: a.toolName, call: a.toolCallId, state: a.state })),
	};
}
