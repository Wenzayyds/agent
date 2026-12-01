import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import { advanceTestedStep, reviewEvidence } from "../../src/task-manager/reflection.ts";
import { TaskService } from "../../src/task-manager/service.ts";
import { updateModelPlan } from "../../src/task-manager/v2.ts";

it("binds model-selected checks to host targets and advances only on current sandbox evidence", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reflection-"));
	const scope = createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root);
	const version = { workspaceId: "work", patchHash: "patch", testHash: "a".repeat(64), policyHash: "policy" };
	const target = "test_report.py";
	const service = new TaskService(new TaskProvider(scope), 12, () => ({
		workspace: root,
		targets: [target],
		current: () => ({ ...version }),
	}));
	const owner = { session: "session", reply: "reply", branch: ["anchor"] };
	const step = { id: "a", title: "Report", expectedOutcome: "Correct totals", pytestTarget: target };
	try {
		expect(() =>
			updateModelPlan(service, owner, {
				action: "create",
				goal: "Repair billing",
				steps: [{ ...step, pytestTarget: "unapproved.py" }],
			}),
		).toThrow();
		const plan = updateModelPlan(service, owner, {
			action: "create",
			goal: "Repair billing",
			steps: [step, { ...step, id: "b", dependsOn: ["a"] }],
		});
		const taskId = plan.task.taskId;
		const stepId = plan.steps[0]!.stepId;
		const binding = service.activeBinding!;
		expect(advanceTestedStep(service, binding, "fake")).toBeUndefined();
		service.provider.startAttempt({
			taskId,
			stepId,
			sessionId: owner.session,
			toolCallId: "test",
			attemptId: "attempt",
			state: "started",
			riskClass: "read_only",
			toolName: "run_tests",
			idempotencyKey: "key",
			inputDigest: "input",
			startedAt: 1,
		});
		service.provider.endAttempt(taskId, "test", "succeeded", "digest", 2);
		service.addEvidence({
			taskId,
			stepId,
			toolCallId: "test",
			attemptId: "attempt",
			kind: "sandbox_pytest",
			sourceRef: "tool:test",
			confidenceClass: "validated",
			outcome: "succeeded",
			digestSource: "receipt",
			pytest: {
				...version,
				runId: "run",
				target,
				status: "passed",
				exitCode: 0,
				completedPasses: 2,
				passed: 2,
				failed: 0,
			},
		});
		version.patchHash = "changed";
		expect(() => advanceTestedStep(service, binding, "test")).toThrow();
		expect(service.get(taskId)!.steps[0]!.status).toBe("running");
		version.patchHash = "patch";
		expect(advanceTestedStep(service, binding, "test")?.steps.map((s) => s.status)).toEqual(["completed", "running"]);
		expect(service.activeBinding?.stepId).toBe(plan.steps[1]!.stepId);
		expect(reviewEvidence(service, service.get(taskId)!).steps[0]).toMatchObject({
			status: "completed",
			currentPytest: true,
		});
		version.patchHash = "newer";
		expect(reviewEvidence(service, service.get(taskId)!).steps[0]).toMatchObject({ currentPytest: false });
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});
