import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { TaskPytestSource } from "../sandbox/task-evidence.ts";
import type {
	TaskEvidence,
	TaskRecord,
	TaskRuntimeBinding,
	TaskSnapshot,
	TaskStep,
	TaskStepInput,
} from "./contracts.ts";
import { TaskError } from "./errors.ts";
import { dependenciesComplete, normalizePlan, validText } from "./plan.ts";
import type { TaskProvider } from "./provider.ts";
import { observeWorkspace } from "./recovery.ts";

const TASK_TRANSITIONS: Readonly<Record<TaskRecord["status"], readonly TaskRecord["status"][]>> = {
	draft: ["queued", "cancelled"],
	queued: ["running", "paused", "cancelled"],
	running: ["paused", "blocked", "verifying", "failed", "needs_reconciliation"],
	paused: ["queued", "cancelled", "needs_reconciliation"],
	blocked: ["queued", "failed", "cancelled", "needs_reconciliation"],
	verifying: ["completed", "running", "failed", "needs_reconciliation"],
	completed: [],
	failed: [],
	cancelled: [],
	budget_exhausted: [],
	needs_reconciliation: ["paused", "queued", "failed", "cancelled"],
};
const STEP_TRANSITIONS: Readonly<Record<TaskStep["status"], readonly TaskStep["status"][]>> = {
	pending: ["running", "blocked", "skipped"],
	running: ["blocked", "verifying", "failed", "needs_reconciliation"],
	blocked: ["pending", "failed", "skipped", "needs_reconciliation"],
	verifying: ["completed", "running", "failed", "needs_reconciliation"],
	completed: [],
	failed: ["pending"],
	skipped: [],
	needs_reconciliation: ["pending", "failed", "skipped"],
};

export class TaskService {
	readonly provider: TaskProvider;
	readonly maximumSteps: number;
	private closed = false;
	private readonly controlledFiles: readonly string[];
	private binding?: TaskRuntimeBinding;
	readonly pytestSource?: () => TaskPytestSource | undefined;
	constructor(
		provider: TaskProvider,
		maximumSteps: number,
		pytestSource?: () => TaskPytestSource | undefined,
		controlledFiles: readonly string[] = [],
	) {
		this.controlledFiles = controlledFiles;
		this.provider = provider;
		this.maximumSteps = maximumSteps;
		this.pytestSource = pytestSource;
	}

	create(goal: string, steps: readonly TaskStepInput[], sessionId: string, branchLeafId: string | null): TaskSnapshot {
		this.assertOpen();
		const now = Date.now();

		const taskId = randomUUID();
		const task: TaskRecord = {
			taskId,
			projectId: this.provider.scope.projectId,
			goal: validText(goal, "task goal"),
			status: "draft",
			revision: 1,
			planRevision: 1,
			acceptancePolicy: "user_confirmed",
			createdAt: now,
			updatedAt: now,
		};
		return this.provider.create(task, normalizePlan(taskId, steps, this.maximumSteps), sessionId, branchLeafId);
	}
	list(): TaskRecord[] {
		this.assertOpen();
		return this.provider.list();
	}
	get(taskId: string): TaskSnapshot | null {
		this.assertOpen();
		const snapshot = this.provider.get(taskId);
		// Historical receipts stay in SQLite. Only current evidence may be shown as verified.
		if (snapshot)
			for (const step of snapshot.steps) {
				if (step.verificationStatus !== "passed") continue;
				try {
					if (this.accepts(snapshot, step)) continue;
				} catch {
					/* missing or replaced file */
				}
				step.verificationStatus = "unverified";
			}
		return snapshot;
	}
	replacePlan(taskId: string, expectedPlanRevision: number, steps: readonly TaskStepInput[]): TaskSnapshot {
		return this.provider.replacePlan(
			taskId,
			expectedPlanRevision,
			normalizePlan(taskId, steps, this.maximumSteps),
			Date.now(),
		);
	}

	transitionTask(
		taskId: string,
		expectedRevision: number,
		next: TaskRecord["status"],
		sourceRef = "user",
	): TaskSnapshot {
		const current = this.require(taskId);
		if (current.task.revision !== expectedRevision)
			throw new TaskError("TASK_REVISION_CONFLICT", "Task changed since it was read");
		if (!TASK_TRANSITIONS[current.task.status].includes(next))
			throw new TaskError("TASK_INVALID_TRANSITION", `Cannot move task from ${current.task.status} to ${next}`);
		if (next === "completed")
			return this.provider.transaction(() => {
				const live = this.require(taskId);
				if (live.task.revision !== expectedRevision) throw new TaskError("TASK_REVISION_CONFLICT", "Task changed");
				this.assertCompletable(live);
				return this.provider.setTaskStatus(taskId, expectedRevision, next, sourceRef, Date.now());
			});
		return this.provider.setTaskStatus(taskId, expectedRevision, next, sourceRef, Date.now());
	}

	transitionStep(
		taskId: string,
		stepId: string,
		expectedRevision: number,
		next: TaskStep["status"],
		sourceRef = "user",
	): TaskSnapshot {
		const snapshot = this.require(taskId);
		const step = snapshot.steps.find((item) => item.stepId === stepId);
		if (!step) throw new TaskError("TASK_NOT_FOUND", "Task step does not exist");
		if (step.revision !== expectedRevision)
			throw new TaskError("TASK_REVISION_CONFLICT", "Task step changed since it was read");
		if (!STEP_TRANSITIONS[step.status].includes(next))
			throw new TaskError("TASK_INVALID_TRANSITION", `Cannot move step from ${step.status} to ${next}`);
		if (
			(next === "running" || next === "verifying" || next === "completed") &&
			!dependenciesComplete(step, snapshot.steps)
		)
			throw new TaskError("TASK_INVALID_TRANSITION", "Step dependencies are not completed");
		if (next === "completed")
			return this.provider.transaction(() => {
				const current = this.require(taskId);
				const live = current.steps.find((s) => s.stepId === stepId);
				if (
					!live ||
					live.revision !== expectedRevision ||
					live.status !== "verifying" ||
					current.task.planRevision !== snapshot.task.planRevision ||
					!dependenciesComplete(live, current.steps)
				)
					throw new TaskError("TASK_REVISION_CONFLICT", "Step or plan changed");
				if (live.validation?.kind === "pytest" && !["running", "verifying"].includes(current.task.status))
					throw new TaskError("TASK_INVALID_TRANSITION", "Task is not ready for pytest acceptance");
				const proof = this.accepts(current, live);
				if (!proof)
					throw new TaskError(
						"TASK_INVALID_TRANSITION",
						live.validation?.kind === "pytest"
							? "No current, verified Sandbox pytest result for this step"
							: "A step needs matching evidence before completion",
					);
				return this.provider.setStepStatus(
					taskId,
					stepId,
					expectedRevision,
					next,
					typeof proof === "string" ? "evidence:" + proof : sourceRef,
					Date.now(),
				);
			});
		return this.provider.setStepStatus(taskId, stepId, expectedRevision, next, sourceRef, Date.now());
	}

	/** Called inside the completion transaction. Only the exact block written by replan may be released. */
	continuePlan(completed: TaskSnapshot, source: string): TaskSnapshot {
		const { taskId } = completed.task;
		const ready = completed.steps.filter((s) => s.status === "pending" && dependenciesComplete(s, completed.steps));
		let next: TaskStep | undefined = ready[0];
		for (const event of this.provider.modelPlanEvents(taskId).reverse()) {
			const { blockedStepId, blockedRevision, addedDependencies } = event.data;
			if (event.type !== "v2_replan" || !Array.isArray(addedDependencies)) continue;
			const target = completed.steps.find((s) => s.stepId === blockedStepId);
			if (!target || target.status !== "blocked" || target.revision !== blockedRevision) continue;
			if (
				completed.task.status !== "running" ||
				this.provider.getAttempts(taskId).some((a) => a.state === "started" || a.state === "needs_reconciliation")
			)
				throw Error("TASK_V2_RECOVERY_BLOCKED");
			if (!dependenciesComplete(target, completed.steps)) {
				next = ready.find((s) => addedDependencies.includes(s.stepId));
				break;
			}
			if (
				!addedDependencies.every(
					(id) =>
						target.dependsOn.includes(id) &&
						completed.steps.some((s) => s.stepId === id && this.accepts(completed, s)),
				)
			)
				throw Error("TASK_V2_RECOVERY_UNVERIFIED");
			const reset = this.transitionStep(taskId, target.stepId, target.revision, "pending", "host:recovery");
			next = reset.steps.find((s) => s.stepId === target.stepId);
			break;
		}
		return next ? this.transitionStep(taskId, next.stepId, next.revision, "running", source) : completed;
	}

	bindPlan(snapshot: TaskSnapshot, session: string, leaf: string | null) {
		this.unbind();
		const step = snapshot.steps.find((s) => s.status === "running" || s.status === "verifying");
		if (!step) return;
		try {
			this.bind(snapshot.task.taskId, step.stepId, session, leaf);
		} catch (error) {
			if (snapshot.task.status === "running")
				this.transitionTask(snapshot.task.taskId, snapshot.task.revision, "paused", "host:binding-failed");
			throw error;
		}
	}

	addEvidence(
		input: Omit<TaskEvidence, "evidenceId" | "observedAt" | "digest"> & { digestSource: string },
	): TaskSnapshot {
		this.require(input.taskId);
		return this.provider.addEvidence({
			evidenceId: randomUUID(),
			taskId: input.taskId,
			stepId: input.stepId,
			kind: input.kind.slice(0, 100),
			...(input.pytest ? { pytest: input.pytest } : {}),
			sourceRef: input.sourceRef.slice(0, 300),
			...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
			...(input.attemptId ? { attemptId: input.attemptId } : {}),
			outcome: input.outcome,
			confidenceClass: input.confidenceClass,
			observedAt: Date.now(),
			digest: createHash("sha256").update(input.digestSource).digest("hex"),
			...(input.inputDigest ? { inputDigest: input.inputDigest } : {}),
			...(input.resultDigest ? { resultDigest: input.resultDigest } : {}),
		});
	}

	private fileDigest(path: string) {
		const root = this.provider.scope.rootPath;
		const candidate = resolve(root, path);
		let actual: string;
		try {
			actual = realpathSync.native(candidate);
		} catch (error) {
			throw new TaskError("TASK_VALIDATION_ERROR", "Validation file does not exist", { cause: error });
		}
		const relativePath = relative(root, actual);
		if (
			actual !== candidate ||
			!relativePath ||
			relativePath.startsWith("..") ||
			resolve(root, relativePath) !== actual
		)
			throw new TaskError("TASK_VALIDATION_ERROR", "Validation file escapes the current project");
		const stat = statSync(actual);
		if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
			throw new TaskError("TASK_VALIDATION_ERROR", "Validation file is not a bounded regular file");
		return createHash("sha256").update(readFileSync(actual)).digest("hex");
	}
	fileReviewDigest(taskId: string, stepId: string): string {
		const snapshot = this.require(taskId);
		const rule = snapshot.steps.find((s) => s.stepId === stepId)?.validation;
		if (rule?.kind !== "human") throw new TaskError("TASK_VALIDATION_ERROR", "Expected a file review rule");
		return createHash("sha256")
			.update(JSON.stringify([taskId, stepId, snapshot.task.planRevision, rule, this.fileDigest(rule.relativePath)]))
			.digest("hex");
	}
	attestFile(taskId: string, stepId: string, session: string, note: string, reviewed: string) {
		if (!session || reviewed !== this.fileReviewDigest(taskId, stepId))
			throw new TaskError("TASK_INVALID_TRANSITION", "Review file changed");
		return this.addEvidence({
			taskId,
			stepId,
			kind: "file_review",
			sourceRef: "user:" + session,
			outcome: "succeeded",
			confidenceClass: "manual_attested",
			digestSource: validText(note, "review"),
			resultDigest: reviewed,
		});
	}
	validateFileStep(taskId: string, stepId: string): TaskSnapshot {
		const snapshot = this.require(taskId);
		const step = snapshot.steps.find((item) => item.stepId === stepId);
		if (!step?.validation || step.validation.kind !== "file_sha256")
			throw new TaskError("TASK_VALIDATION_ERROR", "Step has no file SHA-256 validation rule");
		const actualSha256 = this.fileDigest(step.validation.relativePath);
		if (actualSha256 !== step.validation.expectedSha256)
			throw new TaskError("TASK_INVALID_TRANSITION", "Validation file hash does not match the expected value");
		return this.addEvidence({
			taskId,
			stepId,
			kind: "file_sha256",
			sourceRef: `file:${step.validation.relativePath}`,
			outcome: "succeeded",
			confidenceClass: "validated",
			digestSource: actualSha256,
			resultDigest: actualSha256,
		});
	}

	reconcileAttempt(
		taskId: string,
		attemptId: string,
		action: "do_not_retry" | "external_success",
		note: string,
		sessionId: string,
	): TaskSnapshot {
		const normalizedNote = validText(note, "reconciliation note");
		const attempt = this.provider.reconcileAttempt(taskId, attemptId, action, `user:${sessionId}`, Date.now());
		if (action === "external_success") {
			return this.addEvidence({
				taskId,
				stepId: attempt.stepId,
				kind: "external_result_attestation",
				sourceRef: `user:${sessionId}`,
				attemptId,
				toolCallId: attempt.toolCallId,
				outcome: "succeeded",
				confidenceClass: "manual_attested",
				digestSource: normalizedNote,
				inputDigest: attempt.inputDigest,
				...(attempt.resultDigest ? { resultDigest: attempt.resultDigest } : {}),
			});
		}
		const snapshot = this.get(taskId);
		if (!snapshot) throw new TaskError("TASK_NOT_FOUND", "Task does not exist after reconciliation");
		return snapshot;
	}

	bind(taskId: string, stepId: string, sessionId: string, branchLeafId: string | null): TaskRuntimeBinding {
		const snapshot = this.require(taskId);
		if (snapshot.task.status === "budget_exhausted")
			throw new TaskError("TASK_INVALID_TRANSITION", "The run exhausted its budget");
		if (snapshot.lastCheckpoint && this.provider.checkpointIntegrity(snapshot.lastCheckpoint) === "invalid")
			throw new TaskError("TASK_INVALID_TRANSITION", "Inspect the invalid checkpoint before binding another step");
		if (!snapshot.steps.some((step) => step.stepId === stepId))
			throw new TaskError("TASK_NOT_FOUND", "Task step does not exist");
		this.provider.bindSession(taskId, sessionId, branchLeafId, "explicit-execution-binding", Date.now());
		this.binding = { taskId, stepId, sessionId, branchLeafId };
		return this.binding;
	}
	unbind(): void {
		this.binding = undefined;
	}
	get activeBinding(): TaskRuntimeBinding | undefined {
		return this.binding ? { ...this.binding } : undefined;
	}

	close(): void {
		if (!this.closed) {
			this.closed = true;
			this.binding = undefined;
			this.provider.close();
		}
	}

	private require(taskId: string): TaskSnapshot {
		this.assertOpen();
		const value = this.provider.get(taskId);
		if (!value) throw new TaskError("TASK_NOT_FOUND", "Task does not exist in the current project");
		return value;
	}
	commandObservation(snapshot: TaskSnapshot, step: TaskStep, attemptId: string) {
		const observation = observeWorkspace(this.provider.scope.rootPath, this.controlledFiles);
		if (observation.observationLimited) return;
		return JSON.stringify([
			snapshot.task.taskId,
			snapshot.task.planRevision,
			step.stepId,
			step.validation,
			attemptId,
			observation,
		]);
	}
	private accepts(snapshot: TaskSnapshot, step: TaskStep): boolean | string {
		const rule = step.validation;
		const records = snapshot.evidence.filter((e) => e.stepId === step.stepId);
		const all = this.provider.getAttempts(snapshot.task.taskId);
		const attempts = all.filter((a) => a.stepId === step.stepId);
		if (attempts.some((a) => a.state === "started" || a.state === "needs_reconciliation")) return false;
		if (!rule) return hasTrustedEvidence(records);
		if (rule.kind === "none")
			return (
				attempts.every((a) => a.riskClass === "read_only") &&
				records.some((e) => e.kind === "model_plan_proposal" && e.confidenceClass === "model_claim")
			);
		if (rule.kind === "prepare_pytest") return false;
		if (rule.kind === "command_exit") {
			const last = attempts.findLast((a) => a.toolName === rule.toolName);
			if (!last) return false;
			const position = all.indexOf(last);
			const stale = all.some(
				(a, index) =>
					a !== last &&
					a.riskClass !== "read_only" &&
					(a.state === "started" ||
						a.state === "needs_reconciliation" ||
						index > position ||
						!a.endedAt ||
						a.endedAt > last.startedAt),
			);
			if (stale) return false;
			const observation = this.commandObservation(snapshot, step, last.attemptId);
			if (!observation) return false;
			return (
				last?.state === "succeeded" &&
				last.toolName === rule.toolName &&
				last.inputDigest === rule.inputDigest &&
				records.some(
					(e) =>
						e.kind === "validated_command" &&
						e.digest === createHash("sha256").update(observation).digest("hex") &&
						e.confidenceClass === "validated" &&
						e.outcome === "succeeded" &&
						e.attemptId === last.attemptId &&
						e.toolCallId === last.toolCallId &&
						e.inputDigest === rule.inputDigest,
				)
			);
		}
		if (rule.kind === "human") {
			const fingerprint = this.fileReviewDigest(snapshot.task.taskId, step.stepId);
			return records.some(
				(e) =>
					e.kind === "file_review" &&
					e.confidenceClass === "manual_attested" &&
					e.outcome === "succeeded" &&
					e.sourceRef.startsWith("user:") &&
					e.resultDigest === fingerprint,
			);
		}
		if (rule.kind === "file_sha256") {
			if (
				!records.some(
					(e) =>
						e.kind === "file_sha256" &&
						e.outcome === "succeeded" &&
						e.confidenceClass === "validated" &&
						e.resultDigest === rule.expectedSha256 &&
						e.sourceRef === "file:" + rule.relativePath,
				)
			)
				return false;
			return this.fileDigest(rule.relativePath) === rule.expectedSha256;
		}
		const last = attempts.findLast((a) => a.toolName === "run_tests");
		const cut = this.provider.modelPlanEvents(snapshot.task.taskId).findLast((e) => e.type === "v2_replan")
			?.data.attemptCount;
		if (typeof cut === "number" && (!last || all.indexOf(last) < cut)) return false;
		const evidence = records.find(
			(e) => e.kind === "sandbox_pytest" && e.attemptId === last?.attemptId && e.confidenceClass === "validated",
		);
		const receipt = evidence?.pytest,
			live = this.pytestSource?.()?.current(rule.target);
		return (
			!!live &&
			!!receipt &&
			!!evidence &&
			last?.state === "succeeded" &&
			evidence.outcome === "succeeded" &&
			evidence.toolCallId === last.toolCallId &&
			(!rule.suiteId ||
				(rule.planRevision === snapshot.task.planRevision &&
					rule.policyHash === live.policyHash &&
					rule.sessionId === last.sessionId &&
					receipt.runId === snapshot.task.taskId)) &&
			!this.provider
				.getAttempts(snapshot.task.taskId)
				.some(
					(a) => (a.state === "started" || a.state === "needs_reconciliation") && a.riskClass !== "read_only",
				) &&
			receipt.target === rule.target &&
			receipt.testHash === rule.expectedSha256 &&
			receipt.status === "passed" &&
			receipt.exitCode === 0 &&
			(receipt.completedPasses ?? 0) > 0 &&
			live.testHash === receipt.testHash &&
			live.policyHash === receipt.policyHash &&
			live.workspaceId === receipt.workspaceId &&
			live.patchHash === receipt.patchHash &&
			evidence.evidenceId
		);
	}
	private assertCompletable(snapshot: TaskSnapshot): void {
		if (!snapshot.steps.length || !snapshot.steps.every((step) => step.status === "completed"))
			throw new TaskError("TASK_INVALID_TRANSITION", "Every task step must be completed");
		for (const step of snapshot.steps)
			if (!this.accepts(snapshot, step))
				throw new TaskError("TASK_INVALID_TRANSITION", `Step ${step.stepId} lacks trusted evidence`);
	}
	private assertOpen(): void {
		if (this.closed) throw new TaskError("TASK_RUNTIME_UNAVAILABLE", "Task service is closed");
	}
}

function hasTrustedEvidence(evidence: readonly TaskEvidence[]): boolean {
	return evidence.some(
		(item) =>
			item.outcome === "succeeded" &&
			(item.confidenceClass === "validated" ||
				item.confidenceClass === "manual_attested" ||
				item.confidenceClass === "user_attested"),
	);
}
