import { createHash, randomUUID } from "node:crypto";
import { type Static, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_PYTEST_RUNS } from "../sandbox/pytest.ts";
import type { TaskSnapshot, TaskStepInput } from "./contracts.ts";
import { TaskError } from "./errors.ts";
import { dependenciesComplete, normalizePlan, validateDag } from "./plan.ts";
import { createCheckpoint, observeWorkspace } from "./recovery.ts";
import { advanceTestedStep, reviewEvidence } from "./reflection.ts";
import type { TaskRuntime } from "./runtime.ts";
import type { TaskService } from "./service.ts";

import { announcePlan, MAX_REPLANS, taskText } from "./view.ts";
export const TASK_V2_TOOL = "enhanced_task_plan_update";
const STALL_THRESHOLD = 3;
const MAX_UPDATES = 32;
const MAX_STEPS = 12;
const MAX_INPUT_BYTES = 8192;
const id = Type.String({ minLength: 1, maxLength: 100 });
const text = Type.String({ minLength: 1, maxLength: 480 });
const stepSchema = Type.Object(
	{
		id,
		title: text,
		expectedOutcome: text,
		verification: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("pytest")])),
		testSource: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("existing"), Type.Literal("generated")]),
		),
		timing: Type.Optional(Type.Union([Type.Literal("before"), Type.Literal("after")])),
		pytestTarget: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
		dependsOn: Type.Optional(Type.Array(id, { maxItems: MAX_STEPS })),
	},
	{ additionalProperties: false },
);
const stepsSchema = Type.Array(stepSchema, { minItems: 1, maxItems: MAX_STEPS });
const schema = Type.Union([
	Type.Object({ action: Type.Literal("create"), goal: text, steps: stepsSchema }, { additionalProperties: false }),
	Type.Object(
		{
			action: Type.Literal("advance"),
			taskId: id,
			revision: Type.Integer({ minimum: 1 }),
			stepId: id,
			status: Type.Union([Type.Literal("running"), Type.Literal("blocked"), Type.Literal("completed")]),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("replan"),
			taskId: id,
			revision: Type.Integer({ minimum: 1 }),
			planRevision: Type.Integer({ minimum: 1 }),
			blockedStepId: id,
			reason: text,
			steps: stepsSchema,
		},
		{ additionalProperties: false },
	),
]);
type Input = Static<typeof schema>;
export type ProductIntent = "bug" | "feature" | "coverage";
type Owner = {
	productTaskId?: string;
	productIntent?: ProductIntent;
	session: string;
	reply: string;
	branch: readonly string[];
	guard?: (snapshot: TaskSnapshot, addedChecks?: number) => void;
	checkpoint?: (snapshot: TaskSnapshot) => void;
};
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

function prepareSteps(
	service: TaskService,
	steps: Static<typeof stepsSchema>,
	existing: readonly string[] = [],
): TaskStepInput[] {
	if (steps.length < 1 || steps.length + existing.length > MAX_STEPS) throw new Error("TASK_V2_STEP_LIMIT");
	const ids = new Map(steps.map((step) => [step.id, randomUUID()]));
	if (ids.size !== steps.length || steps.some((s) => !/^[a-zA-Z0-9_-]{1,48}$/u.test(s.id) || existing.includes(s.id)))
		throw new Error("TASK_V2_STEP_IDS_INVALID");
	const source = service.pytestSource?.();
	return steps.map((step) => {
		const target = step.pytestTarget;
		if (
			(target && step.verification === "none") ||
			(step.verification !== "pytest" && (step.timing || step.testSource))
		)
			throw Error("TASK_V2_RULE_CONFLICT");
		const current = target && source?.targets?.includes(target) ? source.current(target) : undefined;
		if (target && !current) throw new Error("TASK_V2_PYTEST_TARGET_UNAVAILABLE");
		return {
			stepId: ids.get(step.id),
			title: step.title,
			expectedOutcome: step.expectedOutcome,
			dependsOn: (step.dependsOn ?? []).map((dep) => ids.get(dep) ?? dep),
			...(target && current
				? { validation: { kind: "pytest" as const, target, expectedSha256: current.testHash } }
				: step.verification === "none"
					? { validation: { kind: "none" as const } }
					: step.verification === "pytest"
						? {
								validation: {
									kind: "prepare_pytest" as const,
									source: step.testSource ?? "auto",
									timing: step.timing ?? "before",
								},
							}
						: {}),
		};
	});
}

export function progressLedger(service: TaskService, snapshot: TaskSnapshot) {
	const taskId = snapshot.task.taskId;
	const events = service.provider.modelPlanEvents(taskId);
	const replans = events.filter((event) => event.type === "v2_replan");
	const attempts = service.provider.getAttempts(taskId);
	const after = Number(replans.at(-1)?.data.attemptCount ?? 0);
	const recent = attempts.slice(after);
	const latest = recent.at(-1);
	const tail = recent.slice(-STALL_THRESHOLD);
	const knownStall =
		latest &&
		latest.sessionId === events.find((e) => e.type === "v2_create")?.data.session &&
		latest.stepId === snapshot.steps.find((s) => s.status === "running")?.stepId &&
		tail.length === STALL_THRESHOLD &&
		tail.every(
			(attempt) =>
				attempt.stepId === latest.stepId &&
				attempt.sessionId === latest.sessionId &&
				attempt.riskClass === "read_only" &&
				attempt.state === "succeeded" &&
				typeof attempt.resultDigest === "string" &&
				/^[a-f0-9]{64}$/u.test(attempt.resultDigest) &&
				attempt.resultDigest === latest.resultDigest &&
				attempt.toolName === latest.toolName &&
				attempt.inputDigest === latest.inputDigest,
		);
	const unknown = attempts.some((a) => a.state === "needs_reconciliation" || a.state === "started");
	const active = snapshot.steps.find((s) => s.status === "running" || s.status === "verifying");
	const ready = snapshot.steps.find((s) => s.status === "pending" && dependenciesComplete(s, snapshot.steps));
	const dependencyBlocked = !active && !ready && snapshot.steps.some((s) => s.status === "pending");
	const checkpoint = snapshot.lastCheckpoint;
	const invalidCheckpoint = checkpoint && service.provider.checkpointIntegrity(checkpoint) === "invalid";
	const reason = unknown
		? "unknown_attempt"
		: invalidCheckpoint
			? "invalid_checkpoint"
			: knownStall
				? "repeated_operation"
				: dependencyBlocked
					? "dependencies_unavailable"
					: null;
	const state =
		unknown || invalidCheckpoint || (reason && replans.length >= MAX_REPLANS)
			? "blocked"
			: knownStall
				? "replan_requested"
				: "observing";
	let workspaceChanged: boolean | "unknown" = "unknown";
	let trackedChanges: number | "unknown" = "unknown";
	if (checkpoint?.workspaceObservation.gitStatusDigest || latest?.riskClass === "mutating") {
		const now = observeWorkspace(service.provider.scope.rootPath);
		if (now.gitStatusDigest && now.gitHead && !now.observationLimited) {
			trackedChanges = now.gitStatusEntries;
			const previous = checkpoint?.workspaceObservation;
			if (
				previous &&
				!previous.observationLimited &&
				(now.gitStatusDigest !== previous.gitStatusDigest ||
					now.gitHead !== previous.gitHead ||
					now.trackedFiles.some((file) =>
						previous.trackedFiles.some(
							(old) =>
								old.relativePath === file.relativePath &&
								old.sha256 &&
								file.sha256 &&
								old.sha256 !== file.sha256,
						),
					))
			)
				workspaceChanged = true;
		}
	}
	return {
		version: 2,
		state,
		reason,
		currentStepId: active?.stepId ?? ready?.stepId ?? null,
		latestTool: latest
			? {
					toolCallId: latest.toolCallId,
					state: latest.state,
					toolName: latest.toolName,
					confidence: "tool_observed",
					at: latest.endedAt ?? null,
				}
			: null,
		recentError:
			recent
				.slice(-8)
				.reverse()
				.find((a) => a.state === "failed")?.toolCallId ?? null,
		workspaceChanged,
		trackedChanges,
		stallCount: knownStall ? tail.length : 0,
		planUpdates: events.filter((e) => ["v2_create", "v2_advance", "v2_replan"].includes(e.type)).length,
		replans: replans.length,
		attemptCount: attempts.length,
		revision: snapshot.task.revision,
		planRevision: snapshot.task.planRevision,
		additionalModelRequests: 0,
		additionalModelTokens: null,
	};
}

export function ownsModelPlan(
	service: TaskService,
	taskId: string,
	session: string,
	branch: readonly string[],
): boolean {
	const creation = service.provider.modelPlanEvents(taskId).find((event) => event.type === "v2_create");
	return (
		creation?.data.session === session &&
		(creation.data.anchor === null ||
			(typeof creation.data.anchor === "string" && branch.includes(creation.data.anchor)))
	);
}

export function updateModelPlan(service: TaskService, owner: Owner, input: Input): TaskSnapshot {
	if (!owner.session || !owner.reply || Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES)
		throw new Error("TASK_V2_SCOPE_OR_INPUT_INVALID");
	const source = `model:${digest([owner.session, owner.reply])}`;
	const anchor = owner.branch.at(-1) ?? null;
	const data: Record<string, unknown> = { session: owner.session, anchor, confidence: "model_proposed" };
	const type = input.action === "create" ? "v2_create" : input.action === "replan" ? "v2_replan" : "v2_advance";
	const result = service.provider.mutateModelPlan(
		source,
		type,
		data,
		() => {
			if (input.action === "create") {
				if (
					owner.productTaskId &&
					(input.steps.at(-1)?.verification !== "pytest" ||
						input.steps.some(
							(s, i) =>
								s.pytestTarget ||
								!s.verification ||
								s.dependsOn?.some((dep) => !input.steps.slice(0, i).some((x) => x.id === dep)),
						))
				)
					throw Error("TASK_V2_PRODUCT_REQUIRES_PYTEST");
				// Each mandatory step needs one run. The last also rechecks all earlier suites.
				const checks = input.steps.filter((s) => s.verification === "pytest").length;
				if (owner.productTaskId && 2 * checks - 1 > MAX_PYTEST_RUNS)
					throw Error(
						"TASK_V2_TEST_BUDGET: group related checks into fewer pytest steps, including final regression.",
					);
				let prepared = prepareSteps(service, input.steps);
				// A bug step only finishes after its failing baseline turns green.
				// Ask for a corrected proposal before persisting a second reproduction.
				if (owner.productTaskId && (owner.productIntent ?? "bug") === "bug") {
					for (const [i, step] of prepared.entries()) {
						if (step.validation?.kind !== "prepare_pytest" || step.validation.timing !== "after") continue;
						const prior = prepared.findIndex((s) =>
							s.validation?.kind === "prepare_pytest" && s.validation.timing === "before" &&
							step.dependsOn?.includes(s.stepId!),
						);
						if (prior >= 0)
							throw Error(
								`TASK_V2_BUG_PHASE_SPLIT: ${input.steps[prior]!.id} must pass before ${input.steps[i]!.id} starts. ` +
								"Resubmit create. Keep all requirements and external dependencies. For one bug use one pytest step with timing=before: run_tests, fix, run_tests. For distinct bugs use separate timing=before steps.",
							);
					}
				}
				// A proposed file read needs no separate completion claim. Never
				// rewrite dependencies, persisted plans or recovery steps.
				const [read, work] = prepared;
				if (
					owner.productTaskId &&
					prepared.length === 2 &&
					read?.validation?.kind === "none" &&
					work?.validation?.kind === "prepare_pytest" &&
					!read.dependsOn?.length &&
					!work.dependsOn?.length &&
					/^(?:read\b|inspect\b|阅读|读取|查看).*\.py(?!\w)/iu.test(read.title.trim())
				) {
					// Validate the full proposal before combining it, including the host step limit.
					normalizePlan(owner.productTaskId, prepared, service.maximumSteps);
					prepared = [
						{
							...work,
							expectedOutcome: [read.title, read.expectedOutcome, work.expectedOutcome].join("\n"),
						},
					];
				}
				const draft = owner.productTaskId
					? service.replacePlan(owner.productTaskId, 1, prepared)
					: service.create(input.goal, prepared, owner.session, anchor);
				const queued = service.transitionTask(draft.task.taskId, draft.task.revision, "queued", source);
				const running = service.transitionTask(queued.task.taskId, queued.task.revision, "running", source);
				const first = running.steps.find((s) => s.dependsOn.length === 0)!;
				return service.transitionStep(running.task.taskId, first.stepId, first.revision, "running", source);
			}
			const current = service.get(input.taskId);
			if (
				!current ||
				!ownsModelPlan(service, input.taskId, owner.session, owner.branch) ||
				current.task.revision !== input.revision
			)
				throw new Error("TASK_V2_SCOPE_OR_REVISION_INVALID");
			const progress = progressLedger(service, current);
			if (current.task.status !== "running" || progress.planUpdates >= MAX_UPDATES || progress.state === "blocked")
				throw new Error("TASK_V2_RECONCILIATION_OR_LIMIT");
			if (input.action === "replan") {
				if (progress.state !== "replan_requested" || progress.reason !== "repeated_operation")
					throw Error("TASK_V2_REPLAN_NOT_REQUESTED");
				const target = current.steps.find((s) => s.stepId === input.blockedStepId);
				const binding = service.activeBinding;
				if (
					!target ||
					target.status !== "running" ||
					!dependenciesComplete(target, current.steps) ||
					current.steps.some((s) => s.stepId !== target.stepId && ["running", "verifying"].includes(s.status)) ||
					input.planRevision !== current.task.planRevision ||
					binding?.taskId !== input.taskId ||
					binding.stepId !== target.stepId ||
					binding.sessionId !== owner.session ||
					(binding.branchLeafId && !owner.branch.includes(binding.branchLeafId)) ||
					!input.reason?.trim() ||
					input.reason.length > 480 ||
					!service.provider.verifyConsistency(input.taskId)
				)
					throw Error("TASK_V2_REPLAN_STALE");
				if (owner.productTaskId) {
					if (
						owner.productTaskId !== input.taskId ||
						!owner.guard ||
						input.steps.some((s) => !s.verification || s.pytestTarget)
					)
						throw Error("TASK_V2_PRODUCT_PLAN_LOCKED");
					owner.guard(current, input.steps.filter((s) => s.verification === "pytest").length);
				}
				const existing = current.steps.map((s) => s.stepId);
				const appended = prepareSteps(service, input.steps, existing).map((s) => ({
					...s,
					dependsOn: [...new Set([...target.dependsOn, ...(s.dependsOn ?? [])])],
				}));
				// Normalize only the new rows. The original rules, ordinals and revisions stay intact.
				const added = normalizePlan(
					input.taskId,
					appended,
					Math.min(MAX_STEPS, service.maximumSteps),
					current.steps,
				);
				const ids = added.map((s) => s.stepId);
				validateDag([
					...current.steps.map((s) => (s === target ? { ...s, dependsOn: [...s.dependsOn, ...ids] } : s)),
					...added,
				]);
				if (
					added.some((s) =>
						s.dependsOn.some(
							(dep) =>
								existing.includes(dep) &&
								!current.steps.some((old) => old.stepId === dep && old.status === "completed"),
						),
					)
				)
					throw Error("TASK_V2_REPLAN_UNAVAILABLE_DEPENDENCY");
				const next = added.find((s) => dependenciesComplete(s, current.steps));
				if (!next) throw Error("TASK_V2_REPLAN_NO_READY_STEP");
				Object.assign(data, {
					attemptCount: progress.attemptCount,
					trigger: progress.reason,
					reason: input.reason.trim(),
					attemptIds: service.provider
						.getAttempts(input.taskId)
						.slice(-STALL_THRESHOLD)
						.map((a) => a.attemptId),
					blockedStepId: target.stepId,
					blockedRevision: target.revision + 1,
					addedDependencies: ids,
					oldPlanRevision: input.planRevision,
					planRevision: input.planRevision + 1,
				});
				service.provider.insertRecovery(current, target, added);
				return service.transitionStep(input.taskId, next.stepId, next.revision, "running", source);
			}
			const step = current.steps.find((s) => s.stepId === input.stepId);
			if (!step) throw new Error("TASK_V2_STEP_INVALID");
			if (owner.productTaskId && step.validation?.kind !== "none" && input.status === "completed")
				throw Error("TASK_V2_HOST_VERIFICATION_REQUIRED");
			data.stepId = step.stepId;
			data.proposedStatus = input.status;
			if (
				input.status === "running" &&
				current.steps.some((s) => s.stepId !== step.stepId && (s.status === "running" || s.status === "verifying"))
			)
				throw new Error("TASK_V2_ACTIVE_STEP_EXISTS");
			if (input.status === "completed" && step.status === "running") {
				service.addEvidence({
					taskId: input.taskId,
					stepId: step.stepId,
					kind: "model_plan_proposal",
					sourceRef: source,
					outcome: "unknown",
					confidenceClass: "model_claim",
					digestSource: digest([step.stepId, input.status]),
				});
				if (step.validation?.kind === "prepare_pytest") throw Error("TASK_V2_PREPARE_TESTS_REQUIRED");
				const checked = service.transitionStep(input.taskId, step.stepId, step.revision, "verifying", source);
				if (step.validation?.kind !== "none") return checked;
				const completed = service.transitionStep(
					input.taskId,
					step.stepId,
					checked.steps[step.ordinal]!.revision,
					"completed",
					source,
				);
				if (completed.steps.some((s) => s.status === "blocked")) owner.guard?.(completed);
				const resumed = service.continuePlan(completed, source);
				if (resumed !== completed) return resumed;
				if (!completed.steps.every((s) => s.validation?.kind === "none" && s.status === "completed"))
					return completed;
				const final = service.transitionTask(input.taskId, completed.task.revision, "verifying", source);
				return service.transitionTask(input.taskId, final.task.revision, "completed", source);
			}
			if (input.status === "running" && step.status === "blocked") {
				if (
					service.provider
						.modelPlanEvents(input.taskId)
						.some(
							(e) =>
								e.type === "v2_replan" &&
								e.data.blockedStepId === step.stepId &&
								e.data.blockedRevision === step.revision,
						)
				)
					throw Error("TASK_V2_WAITING_FOR_RECOVERY");
				const reset = service.transitionStep(input.taskId, step.stepId, step.revision, "pending", source);
				const pending = reset.steps.find((value) => value.stepId === step.stepId)!;
				return service.transitionStep(input.taskId, step.stepId, pending.revision, "running", source);
			}
			const updated = service.transitionStep(input.taskId, step.stepId, step.revision, input.status, source);
			return input.status === "completed" && updated.steps.some((s) => s.status === "blocked")
				? service.continuePlan(updated, source)
				: updated;
		},
		input.action === "create" ? undefined : owner.checkpoint,
	);
	service.bindPlan(result, owner.session, anchor);
	return result;
}

function nextStepMessage(snapshot: TaskSnapshot, product = false): string {
	const active = snapshot.steps.find((step) => step.status === "running" || step.status === "verifying");
	const position = JSON.stringify({
		taskId: snapshot.task.taskId,
		revision: snapshot.task.revision,
		steps: snapshot.steps.map((s) => ({ id: s.stepId, status: s.status })),
	});
	const next =
		active?.validation?.kind === "pytest"
			? "Continue the active step in the ordinary tool loop. Run run_tests with " +
				JSON.stringify(product ? {} : { targets: [active.validation.target] }) +
				" against the finished code. The host advances this step. Do not send another plan update."
			: "Use the current step states and revision for further work.";
	return "Current plan: " + position + ". " + next;
}

export interface ProductTurnControl {
	observe(): { version: string; remaining: number; error?: string };
	pause(reason: string): void;
}

// The tool result alone does not establish progress. A successful read must
// expose new material and a plan update must actually change the active plan.
function turnMonitor() {
	let previous = "";
	let idle = 0;
	let prompted = false;
	const reads = new Set<string>();
	return (snapshot: TaskSnapshot, control: ProductTurnControl, readKeys: string[], stopped: boolean) => {
		const { version, remaining, error } = control.observe();
		const step = snapshot.steps.find((s) => s.status === "running");
		const key = JSON.stringify([
			snapshot.task.planRevision,
			step?.stepId,
			step?.validation?.kind,
			version,
			snapshot.steps.map((s) => [s.status, s.verificationStatus]),
		]);
		const changed = key !== previous;
		if (changed) {
			reads.clear();
			prompted = false;
		}
		const fresh = readKeys.some((id) => !reads.has(id));
		for (const id of readKeys) reads.add(id);
		previous = key;
		idle = changed || fresh ? 0 : idle + 1;
		if (snapshot.task.status !== "running" || !step || remaining <= 0) return;
		if (idle >= 5) {
			control.pause("TASK_NO_PROGRESS");
			return;
		}
		if (stopped && prompted) {
			control.pause("TASK_INCOMPLETE_STEP");
			return;
		}
		if (!stopped && idle < 2) return;
		if (stopped) prompted = true;
		const code = stopped ? "TASK_CONTINUE_STEP" : "TASK_NO_PROGRESS";
		const action =
			step.validation?.kind === "prepare_pytest"
				? step.validation.timing === "after"
					? "Implement before run_tests {}."
					: "Run run_tests {} before editing."
				: step.validation?.kind === "pytest"
					? "Repair based on evidence, then run_tests {}. The host advances verified steps."
					: "Complete this read-only step via a plan advance if its goal is met.";
		return JSON.stringify({
			code,
			idle,
			remainingRequests: remaining,
			stepId: step.stepId,
			planRevision: snapshot.task.planRevision,
			verification: step.verificationStatus,
			lastError: error,
			next: idle === 2 && !stopped ? "Do not repeat unchanged reads or rejected updates." : action,
			...(remaining <= 4 && { budget: "Preserve remaining calls for verification and final review." }),
		});
	};
}

export function registerTaskV2(
	pi: ExtensionAPI,
	getRuntime: () => TaskRuntime | undefined,
	planReflection: boolean | "review-only" = true,
	product?: {
		intent: ProductIntent;
		turnControl?: ProductTurnControl;
		onReview?: () => void;
		onProgress?: (message: string) => void;
		taskId: string;
		files: readonly string[];
		guard: NonNullable<Owner["guard"]>;
	},
) {
	const productTaskId = product?.taskId;
	const monitor = turnMonitor();
	const display = (ctx: ExtensionContext) =>
		product?.onProgress ?? (ctx.hasUI ? (message: string) => ctx.ui.notify(message, "info") : undefined);
	function recordBoundary(service: TaskService, ctx: ExtensionContext) {
		if (!product) return;
		return (snapshot: TaskSnapshot) => {
			if (snapshot.steps.some((s) => s.status === "running"))
				createCheckpoint(
					service.provider,
					snapshot,
					ctx.sessionManager.getSessionId(),
					ctx.sessionManager.getLeafId(),
					product.files,
				);
		};
	}
	let reply: { session: string; leaf: string; toolId: string } | undefined;
	let run: { session: string; taskId?: string; reviewing: boolean } | undefined;
	let sentRevision = "";
	const available = () => {
		const runtime = getRuntime();
		return runtime?.state === "ready" &&
			runtime.config.mode === "v2" &&
			runtime.config.hostV2Writes &&
			runtime.config.modelPlanTool
			? runtime
			: undefined;
	};
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		reply = undefined;
		if (!available() || !ctx.isProjectTrusted()) return;
		const calls = event.message.content.filter((block) => block.type === "toolCall" && block.name === TASK_V2_TOOL);
		const leaf = ctx.sessionManager.getLeafId();
		if (calls.length === 1 && calls[0]?.type === "toolCall" && leaf)
			reply = { session: ctx.sessionManager.getSessionId(), leaf, toolId: calls[0].id };
	});
	const reset = () => {
		reply = undefined;
		sentRevision = "";
		run = undefined;
	};
	pi.on("session_tree", reset);
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("before_agent_start", (event, ctx) => {
		run = undefined;
		const runtime = available();
		if (
			!planReflection ||
			event.messageType !== "user" ||
			!runtime ||
			!ctx.isProjectTrusted() ||
			!pi.getActiveTools().includes(TASK_V2_TOOL)
		)
			return;
		const session = ctx.sessionManager.getSessionId();
		if (!session) return;
		const binding = runtime.service?.activeBinding;
		run = {
			session,
			reviewing: false,
			...(productTaskId &&
				binding?.sessionId === session &&
				runtime.service &&
				ownsModelPlan(
					runtime.service,
					binding.taskId,
					session,
					ctx.sessionManager.getBranch().map((e) => e.id),
				) && { taskId: binding.taskId }),
		};
		// A host can supply its own initial instructions while retaining the final review.
		if (!productTaskId && planReflection === "review-only") return;
		const targets = runtime.service?.pytestSource?.()?.targets ?? [];
		return {
			systemPrompt: [
				event.systemPrompt,
				productTaskId
					? run.taskId
						? "Resume the active plan. Do not create another plan."
						: "First call enhanced_task_plan_update with change.action=create, even for a simple task. Wait for the plan before run_tests or edit. Use testSource=auto so the host discovers or generates tests. Do not specify pytestTarget. " +
							(product?.intent === "bug"
								? "For each bug use one pytest step with timing=before. Run tests to reproduce, fix in that step and rerun until green. Only passing tests complete the step. Never split reproduction and repair."
								: "For a new module use timing=after. For feature refactoring, protect existing behavior with timing=before. If acceptance requires new public APIs or files, use timing=after and verify both existing and new behavior together.")
					: "For complex work first create a short plan with enhanced_task_plan_update. Simple requests need no plan.",
				"Use verification=none only for read-only analysis or design. Advance these steps with status completed. Progress is not independent verification.",
				"For Python behavior use verification=pytest. Never claim a missing, blocked or stale check passed.",
				...(productTaskId
					? [
							"Default to one pytest step for one deliverable, even across files. Keep reading, editing, repair and verification together. Split only when a prerequisite must be verified before the next step. Put it first and declare dependsOn.",
							"Group related checks into at most " +
								Math.floor((MAX_PYTEST_RUNS + 1) / 2) +
								" pytest steps to reserve final regression runs.",
						]
					: []),
				...(!productTaskId && targets.length && pi.getActiveTools().includes("run_tests")
					? [
							"Choose a matching pytestTarget and use run_tests for the active step. The host advances tested steps. Approved pytest targets: " +
								JSON.stringify(targets),
						]
					: []),
			].join("\n"),
		};
	});
	if (productTaskId) {
		// The read-only review needs the full transcript, but cannot invoke any tools.
		// Omit their schemas before the Gateway measures and reserves the actual request.
		pi.on("before_provider_request", ({ payload, acceptsPayload }, ctx) => {
			if (!run?.reviewing || run.session !== ctx.sessionManager.getSessionId()) return;
			if (!payload || typeof payload !== "object" || !("tools" in payload) || !Array.isArray(payload.tools)) return;
			const review: Record<string, unknown> = { ...payload };
			delete review.tools;
			delete review.tool_choice;
			delete review.parallel_tool_calls;
			return acceptsPayload?.(review) === false ? undefined : review;
		});
	}
	pi.on("tool_call", (_event, ctx) => {
		if (run?.reviewing && run.session === ctx.sessionManager.getSessionId()) {
			ctx.abort();
			return { block: true, reason: "The final review is read-only and allows one response." };
		}
	});
	pi.on("agent_settled", () => {
		run = undefined;
	});
	pi.on("turn_end", (event, ctx) => {
		const service = available()?.service;
		if (
			!service ||
			!run?.taskId ||
			run.reviewing ||
			!ctx.isProjectTrusted() ||
			run.session !== ctx.sessionManager.getSessionId() ||
			event.outcome !== "completed" ||
			event.message.role !== "assistant" ||
			!["toolUse", "stop"].includes(event.message.stopReason) ||
			!ownsModelPlan(
				service,
				run.taskId,
				run.session,
				ctx.sessionManager.getBranch().map((e) => e.id),
			)
		)
			return;
		let snapshot = service.get(run.taskId);
		if (!snapshot) return;
		const binding = service.activeBinding;
		const result = event.toolResults.findLast((r) => !r.isError && r.toolName === "run_tests");
		let advanced: TaskSnapshot | undefined;
		if (binding?.taskId === run.taskId && binding.sessionId === run.session && result) {
			try {
				advanced = advanceTestedStep(
					service,
					binding,
					result.toolCallId,
					product && {
						check: product.guard,
						checkpoint: recordBoundary(service, ctx),
					},
				);
			} catch (error) {
				ctx.ui.notify(
					error instanceof Error ? taskText(error.message) : "Task step verification failed",
					"warning",
				);
			}
		}
		if (advanced) announcePlan(display(ctx), advanced);
		snapshot = advanced ?? snapshot;
		const complete = snapshot.steps.length > 0 && snapshot.steps.every((s) => s.status === "completed");
		if (!complete && product?.turnControl) {
			if (event.context.pendingMessages.length) return;
			const blocks = event.message.content;
			const reads = event.toolResults
				.filter((r) => r.toolName === "read" && !r.isError)
				.map((r) => {
					const call = blocks.find((c) => c.type === "toolCall" && c.id === r.toolCallId);
					// Changing the requested limit without exposing new content is still a repeat.
					const path = call?.type === "toolCall" ? call.arguments.path : undefined;
					return createHash("sha256")
						.update(JSON.stringify([path, r.content]))
						.digest("hex");
				});
			const stopped = event.message.stopReason === "stop";
			const hint = monitor(snapshot, product.turnControl, reads, stopped);
			if (hint)
				return {
					continue: true,
					entries: [{ type: "custom_message", customType: "enhanced-task-step", content: hint, display: false }],
				};
			if (stopped) return;
		}
		if (!complete && event.message.stopReason !== "stop") {
			if (advanced?.steps.some((s) => s.status === "running"))
				return {
					entries: [
						{
							type: "custom_message",
							customType: "enhanced-task-step",
							content: nextStepMessage(advanced, !!productTaskId),
							display: true,
						},
					],
				};
			return;
		}
		if (event.context.pendingMessages.length) return;
		run.reviewing = true;
		product?.onReview?.();
		const evidence = reviewEvidence(service, snapshot);
		return {
			continue: true,
			entries: [
				{
					type: "custom_message",
					customType: "enhanced-task-reflection",
					display: true,
					details: { taskId: run.taskId, ...evidence },
					content: [
						"Final review. Use the original user request, recorded plan, actual edits and pytest results already in this conversation.",
						productTaskId
							? "Answer in the user's language in at most three short sentences. State the change, observed test counts and any missing, stale or blocked requirements. Behavioral passes alone do not verify structural delegation. Report unverified structure when requested. No code, tables, speculation or tool calls."
							: "Give the user a final answer in their language. Compare each requirement with the concrete change and observed tests. Identify omissions, stale or missing checks and remaining limitations. Distinguish observed passes from untested inferences. Do not call tools.",
						"Host evidence (step ordinals start at zero): " + JSON.stringify(evidence),
					].join("\n"),
				},
			],
		};
	});
	pi.on("tool_execution_end", (_event, ctx) => {
		const service = available()?.service;
		const binding = service?.activeBinding;
		if (!service || !binding || binding.sessionId !== ctx.sessionManager.getSessionId()) return;
		const snapshot = service.get(binding.taskId);
		if (!snapshot) return;
		const progress = progressLedger(service, snapshot);
		const key = `${binding.taskId}:${progress.replans}:${progress.state}`;
		if (progress.state === "observing" || key === sentRevision) return;
		sentRevision = key;
		pi.sendMessage(
			{
				customType: "enhanced-task-progress",
				content: JSON.stringify({
					taskId: binding.taskId,
					...progress,
					...(progress.state === "replan_requested" && {
						instruction:
							"If an unmet prerequisite is confirmed, replan using the current taskId, revision, planRevision, blockedStepId=currentStepId, reason and prerequisite steps. Preserve the original goal.",
					}),
				}),
				display: false,
				details: {
					state: progress.state,
					reason: progress.reason,
					revision: progress.revision,
					replans: progress.replans,
					stallCount: progress.stallCount,
				},
			},
			{ deliverAs: "steer", triggerTurn: false },
		);
	});
	let registered = false;
	return () => {
		const runtime = available();
		if (!runtime && !registered) return;
		registered = true;
		pi.registerTool({
			name: TASK_V2_TOOL,
			label: "Maintain task plan",
			exposure: runtime ? "direct" : "hidden",
			description: productTaskId
				? "A plan is required before run_tests or edit. Retry create only if rejected. One update per assistant reply. Use verification=pytest for implementation. The host advances tested steps."
				: "For complex work, create or advance a scoped task plan. Skip simple tasks. One update per assistant reply. Use verification=none only for read-only steps; code requires host evidence. Replan only when progress requests it.",
			parameters: Type.Object({ change: schema }, { additionalProperties: false }),
			execute: async (toolId, input, _signal, _update, ctx: ExtensionContext) => {
				const service = available()?.service;
				const session = ctx.sessionManager.getSessionId();
				const branch = ctx.sessionManager.getBranch().map((entry) => entry.id);
				if (
					!service ||
					!ctx.isProjectTrusted() ||
					reply?.session !== session ||
					reply.toolId !== toolId ||
					!branch.includes(reply.leaf)
				)
					throw new TaskError("TASK_RUNTIME_UNAVAILABLE", "Task plan write not authorized");
				const entry = reply.leaf;
				reply = undefined;
				if (run?.taskId && input.change.action === "create") throw new Error("TASK_V2_PLAN_ALREADY_ACTIVE");
				const change = input.change;
				if (productTaskId && change.action !== "create" && change.taskId !== productTaskId)
					throw Error("TASK_V2_PRODUCT_PLAN_LOCKED");
				// Reject a stale write, but give its owner a way forward without guessing revisions.
				if (
					change.action !== "create" &&
					run?.taskId === change.taskId &&
					ownsModelPlan(service, change.taskId, session, branch)
				) {
					const current = service.get(change.taskId);
					if (current && current.task.revision !== change.revision)
						throw new Error("TASK_V2_SCOPE_OR_REVISION_INVALID. " + nextStepMessage(current, !!productTaskId));
				}
				const snapshot = updateModelPlan(
					service,
					{
						session,
						reply: entry,
						branch,
						productTaskId,
						productIntent: product?.intent,
						guard: product?.guard,
						checkpoint: recordBoundary(service, ctx),
					},
					change,
				);
				announcePlan(display(ctx), snapshot, change.action === "replan");
				if (run?.session === session) run.taskId = snapshot.task.taskId;
				const progress = progressLedger(service, snapshot);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								task: snapshot.task,
								steps: snapshot.steps,
								progress,
							}).slice(0, 12_000),
						},
					],
					details: { taskId: snapshot.task.taskId, taskV2: progress },
				};
			},
		});
	};
}
