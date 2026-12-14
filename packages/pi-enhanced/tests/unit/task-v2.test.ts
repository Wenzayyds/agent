import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { loadTaskManagerConfig } from "../../src/task-manager/config.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import { TaskService } from "../../src/task-manager/service.ts";
import { progressLedger, updateModelPlan } from "../../src/task-manager/v2.ts";

it("advances a dependent plan only after evidence, rejects replays and preserves reconciliation", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-task-v2-"));
	const scope = createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root);
	let service = new TaskService(new TaskProvider(scope), 20);
	const session = "fixture-session";
	const apply = (reply: string, input: Parameters<typeof updateModelPlan>[2]) =>
		updateModelPlan(service, { session, reply, branch: [] }, input);
	try {
		const plan = apply("reply1", {
			action: "create",
			goal: "Repair two files",
			steps: [
				{ id: "first", title: "Inspect", expectedOutcome: "Known source" },
				{ id: "second", title: "Repair", expectedOutcome: "Working export", dependsOn: ["first"] },
			],
		});
		expect(plan.task.status).toBe("running");
		expect(plan.steps.map((s) => s.status)).toEqual(["running", "pending"]);
		expect(() =>
			apply("reply1", {
				action: "create",
				goal: "Duplicate",
				steps: [{ id: "x", title: "x", expectedOutcome: "x" }],
			}),
		).toThrow();
		const first = plan.steps[0]!;
		const checked = apply("reply2", {
			action: "advance",
			taskId: plan.task.taskId,
			revision: plan.task.revision,
			stepId: first.stepId,
			status: "completed",
		});
		expect(checked.steps[0]?.status).toBe("verifying");
		expect(() =>
			apply("reply3", {
				action: "advance",
				taskId: plan.task.taskId,
				revision: checked.task.revision,
				stepId: checked.steps[1]!.stepId,
				status: "running",
			}),
		).toThrow();
		const evidence = service.addEvidence({
			taskId: plan.task.taskId,
			stepId: first.stepId,
			kind: "test",
			sourceRef: "user",
			outcome: "succeeded",
			confidenceClass: "user_attested",
			digestSource: "verified",
		});
		const complete = apply("reply4", {
			action: "advance",
			taskId: plan.task.taskId,
			revision: evidence.task.revision,
			stepId: first.stepId,
			status: "completed",
		});
		expect(complete.steps[0]?.status).toBe("completed");
		expect(progressLedger(service, complete).currentStepId).toBe(complete.steps[1]?.stepId);
		service.provider.startAttempt({
			attemptId: "attempt1",
			taskId: plan.task.taskId,
			stepId: complete.steps[1]!.stepId,
			sessionId: session,
			toolCallId: "call1",
			toolName: "edit",
			state: "started",
			riskClass: "mutating",
			idempotencyKey: "a".repeat(64),
			inputDigest: "b".repeat(64),
			startedAt: Date.now(),
		});
		service.close();
		service = new TaskService(new TaskProvider(scope), 20);
		service.provider.markOpenAttemptsForReconciliation(Date.now());
		const recovered = service.get(plan.task.taskId)!;
		expect(progressLedger(service, recovered).state).toBe("blocked");
		expect(() =>
			apply("reply5", {
				action: "advance",
				taskId: recovered.task.taskId,
				revision: recovered.task.revision,
				stepId: recovered.steps[1]!.stepId,
				status: "running",
			}),
		).toThrow();
		expect(service.provider.getAttempts(plan.task.taskId)).toHaveLength(1);
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("persists the replan ceiling and denies other sessions or branches", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-task-v2-replan-"));
	const scope = createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root);
	let service = new TaskService(new TaskProvider(scope), 20);
	try {
		const owner = { session: "session1", reply: "reply-create", branch: ["anchor"] };
		const steps = [{ id: "step", title: "Try a different approach", expectedOutcome: "New evidence" }];
		let snapshot = updateModelPlan(service, owner, { action: "create", goal: "Bound recovery", steps });
		const taskId = snapshot.task.taskId;
		expect(() =>
			updateModelPlan(
				service,
				{ ...owner, reply: "stale-revision" },
				{
					action: "advance",
					taskId,
					revision: snapshot.task.revision - 1,
					stepId: snapshot.steps[0]!.stepId,
					status: "blocked",
				},
			),
		).toThrow("TASK_V2_SCOPE_OR_REVISION_INVALID");
		for (let index = 0; index < 3; index++) {
			const id = `changing-result-${index}`;
			service.provider.startAttempt({
				attemptId: id,
				taskId,
				stepId: snapshot.steps[0]!.stepId,
				sessionId: owner.session,
				toolCallId: id,
				toolName: "read",
				state: "started",
				riskClass: "read_only",
				idempotencyKey: id,
				inputDigest: "a".repeat(64),
				startedAt: Date.now(),
			});
			service.provider.endAttempt(taskId, id, "succeeded", String(index).repeat(64), Date.now());
		}
		expect(progressLedger(service, snapshot).state).toBe("observing");
		const request = (round: number) => ({
			action: "replan" as const,
			planRevision: snapshot.task.planRevision,
			blockedStepId: snapshot.steps.find((s) => s.status === "running")!.stepId,
			reason: "Repeated read",
			taskId,
			revision: snapshot.task.revision,
			steps: steps.map((step) => ({ ...step, id: `next${round}` })),
		});
		for (let round = 0; round < 3; round++) {
			const stepId = snapshot.steps.find((step) => step.status === "running")!.stepId;
			for (let index = 0; index < 3; index++) {
				const id = `attempt${round}-${index}`;
				service.provider.startAttempt({
					attemptId: id,
					taskId,
					stepId,
					sessionId: owner.session,
					toolCallId: id,
					toolName: "read",
					state: "started",
					riskClass: "read_only",
					idempotencyKey: id,
					inputDigest: "a".repeat(64),
					startedAt: Date.now(),
				});
				service.provider.endAttempt(taskId, id, "succeeded", "b".repeat(64), Date.now());
			}
			expect(progressLedger(service, snapshot)).toMatchObject({
				state: round === 2 ? "blocked" : "replan_requested",
				reason: "repeated_operation",
				replans: round,
			});
			if (round === 2) break;
			const next = { ...owner, reply: `reply-${round}` };
			expect(() => updateModelPlan(service, { ...next, session: "other" }, request(round))).toThrow();
			expect(() => updateModelPlan(service, { ...next, branch: ["other"] }, request(round))).toThrow();
			snapshot = updateModelPlan(service, next, request(round));
			const active = snapshot.steps.find((step) => step.status === "running")!;
			expect(service.activeBinding?.stepId).toBe(active.stepId);
			expect(active.stepId).not.toBe(stepId);
			expect(snapshot.steps.find((step) => step.stepId === stepId)?.status).toBe("blocked");
		}
		service.close();
		service = new TaskService(new TaskProvider(scope), 20);
		const recovered = service.get(taskId)!;
		expect(progressLedger(service, recovered)).toMatchObject({ state: "blocked", replans: 2 });
		expect(() => updateModelPlan(service, { ...owner, reply: "after-restart" }, request(3))).toThrow(
			"TASK_V2_RECONCILIATION_OR_LIMIT",
		);
		expect(service.provider.getAttempts(taskId)).toHaveLength(12);
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("requires an explicit host config for V2 writes and keeps the legacy toggle", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-task-v2-config-"));
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		mkdirSync(join(root, ".pi"));
		const config = (path: string, task: object) =>
			writeFileSync(join(path, "pi-enhanced.json"), JSON.stringify({ modules: { "task-manager": task } }));
		const load = () => loadTaskManagerConfig({ agentDir, cwd: root, projectTrusted: true });
		config(agentDir, { enabled: true });
		expect(load().config).toMatchObject({ mode: "v1", hostV2Writes: false });
		config(join(root, ".pi"), { mode: "v2", modelPlanTool: true });
		expect(load().config.enabled).toBe(false);
		config(agentDir, { mode: "v2", modelPlanTool: true });
		expect(load().config).toMatchObject({ mode: "v2", hostV2Writes: true });
		expect(load().errors).toEqual([]);
		config(join(root, ".pi"), { mode: "v2", modelProfile: "flash-high" });
		expect(load().config.enabled).toBe(false);
		config(agentDir, { mode: "v2", modelPlanTool: true, multiAgentTokenBudget: true, modelProfile: "flash-high" });
		config(join(root, ".pi"), { mode: "v2" });
		expect(load().config).toMatchObject({ modelProfile: "flash-high", hostV2Writes: true });
		config(join(root, ".pi"), { mode: "v2", multiAgentTokenBudget: true });
		expect(load().config.enabled).toBe(false);
		config(join(root, ".pi"), { mode: "v2" });
		config(agentDir, { mode: "v2", modelPlanTool: true, multiAgentTokenBudget: "true" });
		expect(load().config.enabled).toBe(false);
		config(agentDir, { mode: "v2", modelPlanTool: true, multiAgentTokenBudget: true });
		expect(load().config).toMatchObject({ hostV2Writes: true, multiAgentTokenBudget: true });
		config(join(root, ".pi"), { mode: "off" });
		expect(load().config).toMatchObject({ mode: "off", enabled: false, hostV2Writes: false });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("releases analysis dependencies without manufacturing a pass, and blocks unprepared Python work", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-progress-"));
	const scope = createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root);
	const service = new TaskService(new TaskProvider(scope), 12);
	const owner = { session: "s", branch: ["a"], reply: "1" };
	try {
		const plan = updateModelPlan(service, owner, {
			action: "create",
			goal: "Inspect and fix",
			steps: [
				{ id: "read", title: "Read", expectedOutcome: "Explain", verification: "none" },
				{ id: "code", title: "Implement", expectedOutcome: "Fix", verification: "pytest", dependsOn: ["read"] },
			],
		});
		const done = updateModelPlan(
			service,
			{ ...owner, reply: "2" },
			{
				action: "advance",
				taskId: plan.task.taskId,
				revision: plan.task.revision,
				stepId: plan.steps[0]!.stepId,
				status: "completed",
			},
		);
		expect(done.steps.map((s) => [s.status, s.verificationStatus])).toEqual([
			["completed", "not_required"],
			["running", "unverified"],
		]);
		expect(done.evidence.map((e) => e.confidenceClass)).toEqual(["model_claim"]);
		expect(() =>
			updateModelPlan(
				service,
				{ ...owner, reply: "3" },
				{
					action: "advance",
					taskId: done.task.taskId,
					revision: done.task.revision,
					stepId: done.steps[1]!.stepId,
					status: "completed",
				},
			),
		).toThrow(/PREPARE/);
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("folds only independent Python file reading into the first product check without certifying it", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reading-"));
	const service = new TaskService(
		new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root)), 20,
	);
	const read = { id: "read", title: "阅读 calc.py", expectedOutcome: "Find the signature", verification: "none" as const };
	const fix = {
		id: "fix", title: "Add a function", expectedOutcome: "Return a sum", verification: "pytest" as const,
		timing: "after" as const, testSource: "generated" as const,
	};
	let i = 0;
	function create(steps: [typeof read, typeof fix & { dependsOn?: string[] }]) {
		const initial = service.create("Sum", [{ title: "Draft", expectedOutcome: "Draft" }], "current", null);
		return updateModelPlan(service, {
			session: "current", branch: [], reply: "create-" + ++i, productTaskId: initial.task.taskId,
		}, { action: "create", goal: "Sum", steps });
	}
	try {
		const one = create([read, fix]);
		expect(one.steps).toHaveLength(1);
		expect(one.steps[0]).toMatchObject({
			status: "running", verificationStatus: "unverified", title: fix.title,
			validation: { kind: "prepare_pytest", source: "generated", timing: "after" },
		});
		for (const text of [read.title, read.expectedOutcome, fix.expectedOutcome])
			expect(one.steps[0]!.expectedOutcome).toContain(text);
		expect(one.evidence).toHaveLength(0);
		const linked = create([read, { ...fix, dependsOn: ["read"] }]);
		expect(linked.steps[1]?.dependsOn).toEqual([linked.steps[0]?.stepId]);
		expect(create([{ ...read, title: "Design the public API" }, fix]).steps).toHaveLength(2);
		expect(() => create([read, { ...fix, id: read.id }])).toThrow("TASK_V2_STEP_IDS_INVALID");
		expect(() => create([{ ...read, title: "  " }, fix])).toThrow();
		expect(() => create([Object.assign({ timing: "before" as const }, read), fix])).toThrow("TASK_V2_RULE_CONFLICT");
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("rejects a dependent before/after bug split atomically and accepts a corrected create", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bug-plan-"));
	const service = new TaskService(
		new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root)), 20,
	);
	const read = { id: "read", title: "查看源码", expectedOutcome: "了解接口", verification: "none" as const };
	const first = { id: "baseline", title: "检查边界", expectedOutcome: "Reproduce", verification: "pytest" as const };
	const last = { ...first, id: "repair", title: "Fix", timing: "after" as const, dependsOn: ["baseline"] };
	const initial = () => service.create("Repair", [{ title: "Draft", expectedOutcome: "Draft" }], "session", null);
	const owner = { session: "session", branch: [], reply: "create" };
	const change = { action: "create" as const, goal: "Repair", steps: [first, last] };
	try {
		const draft = service.get(initial().task.taskId)!;
		const product = { ...owner, productTaskId: draft.task.taskId, productIntent: "bug" as const };
		const seq = service.provider.getLastEventSeq(draft.task.taskId);
		for (const proposal of [
			change,
			{ ...change, steps: [read, { ...first, timing: "before" as const }, { ...last, dependsOn: ["read", "baseline"] }] },
		]) {
			expect(() => updateModelPlan(service, product, proposal)).toThrow(/TASK_V2_BUG_PHASE_SPLIT.*baseline.*repair.*timing=before/);
			expect(service.get(draft.task.taskId)).toEqual(draft);
			expect(service.provider.getLastEventSeq(draft.task.taskId)).toBe(seq);
			expect(service.provider.modelPlanEvents(draft.task.taskId)).toHaveLength(0);
		}
		expect(() => updateModelPlan(service, product, {
			...change, steps: [first, { ...last, dependsOn: ["unknown"] }],
		})).toThrow("TASK_V2_PRODUCT_REQUIRES_PYTEST");
		const fixed = updateModelPlan(service, { ...product, reply: "corrected" }, { ...change, steps: [first] });
		expect(fixed.steps).toHaveLength(1);
		expect(fixed.steps[0]).toMatchObject({ status: "running", verificationStatus: "unverified" });
		expect(fixed.evidence).toHaveLength(0);
		for (const productIntent of ["feature", "coverage", "bug"] as const) {
			const next = { ...owner, productTaskId: initial().task.taskId, productIntent, reply: productIntent };
			const steps = productIntent === "bug" ? [first, { ...last, timing: "before" as const }] : change.steps;
			const plan = updateModelPlan(service, next, { ...change, steps });
			expect(plan.steps[1]?.dependsOn).toEqual([plan.steps[0]?.stepId]);
		}
		expect(updateModelPlan(service, owner, change).steps).toHaveLength(2);
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("rejects an unaffordable product plan before consuming any test runs", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-plan-cap-"));
	const service = new TaskService(
		new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: root, agentDir: root }), root)),
		20,
	);
	try {
		const initial = service.create("Repair", [{ title: "Initial", expectedOutcome: "Initial" }], "current", null);
		expect(() =>
			updateModelPlan(
				service,
				{ session: "current", branch: [], reply: "create", productTaskId: initial.task.taskId },
				{
					action: "create",
					goal: "Repair",
					steps: ["a", "b", "c"].map((id) => ({
						id,
						title: id,
						expectedOutcome: id,
						verification: "pytest" as const,
					})),
				},
			),
		).toThrow("TASK_V2_TEST_BUDGET");
		expect(service.get(initial.task.taskId)?.task.status).toBe("draft");
		expect(service.provider.modelPlanEvents(initial.task.taskId)).toHaveLength(0);
	} finally {
		service.close();
		rmSync(root, { recursive: true, force: true });
	}
});
