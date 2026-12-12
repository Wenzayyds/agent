import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import { TaskService } from "../../src/task-manager/service.ts";
import { progressLedger, updateModelPlan } from "../../src/task-manager/v2.ts";

const analysis = (id: string, ...dependsOn: string[]) => ({
	id,
	title: id,
	expectedOutcome: "understood",
	verification: "none" as const,
	dependsOn,
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-replan-"));
	const scope = createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root);
	const service = new TaskService(new TaskProvider(scope), 20);
	const owner = { session: "session", branch: ["anchor"], reply: "create" };
	const apply = (change: Parameters<typeof updateModelPlan>[2], reply = randomUUID() as string) =>
		updateModelPlan(service, { ...owner, reply }, change);
	const plan = apply({
		action: "create",
		goal: "read data",
		steps: [analysis("one"), analysis("two", "one"), analysis("three", "two")],
	});
	const taskId = plan.task.taskId;
	const get = () => service.get(taskId)!;
	function finish(stepId: string) {
		return apply({ action: "advance", taskId, revision: get().task.revision, stepId, status: "completed" });
	}
	const before = finish(plan.steps[0]!.stepId);
	const target = before.steps[1]!;
	const input = {
		action: "replan" as const,
		taskId,
		revision: before.task.revision,
		planRevision: before.task.planRevision,
		blockedStepId: target.stepId,
		reason: "Inspect parser first",
		steps: [analysis("parser")],
	};
	function stall(session = owner.session) {
		for (let n = 0; n < 3; n++) {
			const id = randomUUID();
			service.provider.startAttempt({
				attemptId: id,
				taskId,
				stepId: target.stepId,
				sessionId: session,
				toolCallId: id,
				toolName: "read",
				riskClass: "read_only",
				state: "started",
				startedAt: Date.now(),
				idempotencyKey: id,
				inputDigest: "b".repeat(64),
			});
			service.provider.endAttempt(taskId, id, "succeeded", "a".repeat(64), Date.now());
		}
	}
	return {
		service,
		scope,
		taskId,
		before,
		target,
		input,
		apply,
		finish,
		stall,
		get,
		owner,
		close() {
			service.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

it("R01 R02 R07 links the stalled node, waits for every recovery and resumes exactly once", () => {
	const f = fixture();
	try {
		expect(() => f.apply(f.input)).toThrow();
		f.stall();
		const result = f.apply({ ...f.input, steps: [analysis("a"), analysis("b", "a"), analysis("c")] });
		const [one, two, three, a, b, c] = result.steps;
		expect(one).toEqual(f.before.steps[0]);
		expect(two!.dependsOn).toEqual([one!.stepId, a!.stepId, b!.stepId, c!.stepId]);
		expect(three!.dependsOn).toEqual([two!.stepId]);
		expect(a!.dependsOn).toContain(one!.stepId);
		expect(b!.dependsOn).toContain(a!.stepId);
		expect(result.task.planRevision).toBe(2);
		expect(result.steps.map((s) => s.status)).toEqual([
			"completed",
			"blocked",
			"pending",
			"running",
			"pending",
			"pending",
		]);
		expect(f.service.provider.modelPlanEvents(f.taskId).at(-1)?.data).toMatchObject({
			blockedStepId: two!.stepId,
			reason: f.input.reason,
			oldPlanRevision: 1,
			planRevision: 2,
			blockedRevision: two!.revision,
			addedDependencies: [a!.stepId, b!.stepId, c!.stepId],
			trigger: "repeated_operation",
		});
		expect(f.finish(a!.stepId).steps[4]?.status).toBe("running");
		expect(f.finish(b!.stepId).steps[1]?.status).toBe("blocked");
		expect(f.finish(c!.stepId).steps.map((s) => s.status)).toEqual([
			"completed",
			"running",
			"pending",
			"completed",
			"completed",
			"completed",
		]);
		expect(f.service.activeBinding?.stepId).toBe(two!.stepId);
		expect(f.finish(two!.stepId).steps[2]?.status).toBe("running");
		expect(f.finish(three!.stepId).task.status).toBe("completed");
	} finally {
		f.close();
	}
});

it("R03 R04 R05 R10 rejects invalid graphs, stale requests and limits without consuming events", () => {
	const f = fixture();
	try {
		f.stall();
		const seq = f.service.provider.getLastEventSeq(f.taskId);
		for (const bad of [
			{ steps: [analysis("x"), analysis("x")] },
			{ steps: [analysis("x", "x")] },
			{ steps: [analysis("x", "absent")] },
			{ steps: [analysis("x", randomUUID())] },
			{ steps: [analysis("x", "y"), analysis("y", "x")] },
			{ steps: [analysis("x", f.target.stepId)] },
			{ steps: [analysis("x", f.before.steps[2]!.stepId)] },
			{ blockedStepId: f.before.steps[0]!.stepId },
			{ planRevision: 2 },
			{ revision: 1 },
			{ steps: Array.from({ length: 10 }, (_, i) => analysis("x" + i)) },
			{ reason: "x".repeat(8192) },
			{ reason: " " },
		])
			expect(() => f.apply({ ...f.input, ...bad })).toThrow();
		expect(f.get()).toEqual(f.before);
		expect(f.service.provider.getLastEventSeq(f.taskId)).toBe(seq);
		const other = new TaskService(new TaskProvider(f.scope), 20);
		try {
			other.bind(f.taskId, f.target.stepId, f.owner.session, "anchor");
			const changed = f.apply(f.input, "once");
			expect(() => f.apply(f.input, "once")).toThrow();
			expect(() => updateModelPlan(other, { ...f.owner, reply: "second" }, f.input)).toThrow();
			expect(f.get()).toEqual(changed);
			expect(progressLedger(f.service, f.get()).replans).toBe(1);
		} finally {
			other.close();
		}
	} finally {
		f.close();
	}
});

it("R06 R13 rolls back a SQLite failure after insertion and reads the committed graph after restart", () => {
	const f = fixture();
	const db = new DatabaseSync(f.scope.databasePath);
	try {
		f.stall();
		db.exec(
			"CREATE TRIGGER reject_replan BEFORE INSERT ON task_events WHEN NEW.type='v2_replan' BEGIN SELECT RAISE(ABORT,'injected'); END",
		);
		expect(() => f.apply(f.input, "same")).toThrow("injected");
		const reopened = new TaskProvider(f.scope);
		try {
			expect(reopened.get(f.taskId)).toEqual(f.before);
			expect(reopened.verifyConsistency(f.taskId)).toBe(true);
			db.exec("DROP TRIGGER reject_replan");
			const committed = f.apply(f.input, "same");
			expect(reopened.get(f.taskId)).toEqual(committed);
			expect(reopened.get(f.taskId)!.steps[1]!.dependsOn).toContain(committed.steps[3]!.stepId);
			expect(reopened.verifyConsistency(f.taskId)).toBe(true);
		} finally {
			reopened.close();
		}
	} finally {
		db.close();
		f.close();
	}
});

it("R08 R09 never releases an unrelated block or a node awaiting reconciliation", () => {
	const f = fixture();
	try {
		f.stall();
		const revised = f.apply(f.input);
		const step = revised.steps[3]!;
		const id = randomUUID();
		f.service.provider.startAttempt({
			attemptId: id,
			taskId: f.taskId,
			stepId: step.stepId,
			sessionId: "session",
			toolCallId: id,
			toolName: "edit",
			state: "started",
			riskClass: "mutating",
			startedAt: Date.now(),
			inputDigest: id,
			idempotencyKey: id,
		});
		expect(() => f.finish(step.stepId)).toThrow();
		expect(f.get().steps[1]!.status).toBe("blocked");
		f.service.provider.markOpenAttemptsForReconciliation(Date.now());
		expect(() =>
			f.apply({ ...f.input, revision: f.get().task.revision, planRevision: 2, blockedStepId: step.stepId }),
		).toThrow();
		expect(f.service.provider.getAttempts(f.taskId).at(-1)?.state).toBe("needs_reconciliation");
	} finally {
		f.close();
	}
});

it("R09 keeps a manual block and refuses stall evidence from another session", () => {
	const f = fixture();
	try {
		f.stall("other");
		expect(() => f.apply(f.input)).toThrow();
		expect(f.get()).toEqual(f.before);
		f.stall();
		const next = f.apply(f.input);
		const manual = next.steps[2]!;
		f.service.transitionStep(f.taskId, manual.stepId, manual.revision, "blocked");
		expect(f.finish(next.steps[3]!.stepId).steps.map((s) => s.status)).toEqual([
			"completed",
			"running",
			"blocked",
			"completed",
		]);
	} finally {
		f.close();
	}
});

it("R07 releases a non-product recovery only after its independent review", () => {
	const f = fixture();
	try {
		f.stall();
		const next = f.apply({
			...f.input,
			steps: [{ id: "review", title: "Review", expectedOutcome: "Review the data" }],
		});
		const check = next.steps[3]!.stepId;
		expect(f.finish(check).steps[3]?.status).toBe("verifying");
		expect(() => f.finish(check)).toThrow();
		expect(f.get().steps[1]?.status).toBe("blocked");
		f.service.addEvidence({
			taskId: f.taskId,
			stepId: check,
			kind: "review",
			sourceRef: "user",
			outcome: "succeeded",
			confidenceClass: "user_attested",
			digestSource: "reviewed",
		});
		expect(f.finish(check).steps[1]?.status).toBe("running");
	} finally {
		f.close();
	}
});

it("R13 clears the old binding and pauses if rebinding fails after commit", () => {
	const f = fixture();
	try {
		f.stall();
		vi.spyOn(f.service, "bind").mockImplementationOnce(() => {
			throw Error("binding unavailable");
		});
		expect(() => f.apply(f.input)).toThrow("binding unavailable");
		expect(f.service.activeBinding).toBeUndefined();
		expect(f.get().task).toMatchObject({ status: "paused", planRevision: 2 });
		expect(f.get().steps.map((s) => s.status)).toEqual(["completed", "blocked", "pending", "running"]);
	} finally {
		f.close();
	}
});

it("R10 stops at 32 updates without changing the graph", () => {
	const f = fixture();
	try {
		for (let n = 0; n < 30; n++)
			f.apply({
				action: "advance",
				taskId: f.taskId,
				revision: f.get().task.revision,
				stepId: f.target.stepId,
				status: n % 2 ? "running" : "blocked",
			});
		const current = f.get();
		expect(() =>
			f.apply({
				action: "advance",
				taskId: f.taskId,
				revision: current.task.revision,
				stepId: f.target.stepId,
				status: "blocked",
			}),
		).toThrow(/limit/);
		expect(f.get()).toEqual(current);
	} finally {
		f.close();
	}
});
