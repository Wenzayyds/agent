import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext, ToolExecutionEndEvent, ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import type { ProjectScope } from "../memory/contracts.ts";
import type { PytestAttempt, TaskPytestSource } from "../sandbox/task-evidence.ts";
import type { TaskManagerConfig } from "./config.ts";
import type { ScopedTaskReader, ScopedTaskSummary } from "./contracts.ts";
import { TaskError } from "./errors.ts";
import { createTaskStorageScope, TaskProvider } from "./provider.ts";
import { classifyToolRisk } from "./risk.ts";
import { TaskService } from "./service.ts";

export type TaskRuntimeState = "disabled" | "blocked" | "ready" | "error";

export class TaskRuntime {
	readonly state: TaskRuntimeState;
	readonly config: TaskManagerConfig;
	readonly scope?: ProjectScope;
	readonly error?: string;
	readonly service?: TaskService;
	readonly reader?: ScopedTaskReader;
	private closed = false;
	constructor(
		state: TaskRuntimeState,
		config: TaskManagerConfig,
		scope?: ProjectScope,
		error?: string,
		service?: TaskService,
	) {
		this.state = state;
		this.config = config;
		this.scope = scope;
		this.error = error;
		this.service = service;
		if (service) {
			const getActiveNow = () => {
				const taskId = service.activeBinding?.taskId;
				return taskId ? this.summary(taskId) : null;
			};
			this.reader = {
				get: async (taskId) => this.summary(taskId),
				getActive: async () => getActiveNow(),
				getActiveNow,
			};
		}
	}

	static start(options: {
		config: TaskManagerConfig;
		trusted: boolean;
		scope?: ProjectScope;
		agentDir: string;
		pytestSource?: () => TaskPytestSource | undefined;
	}): TaskRuntime {
		if (!options.config.enabled) return new TaskRuntime("disabled", options.config);
		if (!options.trusted) return new TaskRuntime("blocked", options.config);
		if (!options.scope) return new TaskRuntime("error", options.config, undefined, "Project scope is unavailable");
		try {
			const provider = new TaskProvider(createTaskStorageScope(options.scope, options.agentDir), {
				maximumTasks: options.config.maximumTasks,
				maximumEvents: options.config.maximumEvents,
			});
			provider.markOpenAttemptsForReconciliation(Date.now());
			return new TaskRuntime(
				"ready",
				options.config,
				options.scope,
				undefined,
				new TaskService(
					provider,
					options.config.maximumSteps,
					options.pytestSource,
					options.config.controlledFiles,
				),
			);
		} catch (error) {
			return new TaskRuntime(
				"error",
				options.config,
				options.scope,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	onToolStart(event: ToolExecutionStartEvent, ctx: ExtensionContext): void {
		const binding = this.activeBinding(ctx);
		if (!binding || !this.service) return;
		const riskClass = classifyToolRisk(event.toolName, event.args);
		const now = Date.now();
		const inputDigest = digestToolInput(event.args);
		this.service.provider.startAttempt({
			attemptId: randomUUID(),
			taskId: binding.taskId,
			stepId: binding.stepId,
			sessionId: binding.sessionId,
			toolCallId: event.toolCallId,
			...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
			toolName: event.toolName.slice(0, 100),
			state: "started",
			riskClass,
			idempotencyKey: createHash("sha256")
				.update(`${binding.taskId}\0${binding.stepId}\0${event.toolCallId}`)
				.digest("hex"),
			inputDigest,
			startedAt: now,
		});
	}

	/** Called by the host Sandbox at tool entry, before it creates the Docker snapshot. */
	openPytestAttempt(workspace: string, toolCallId: string): PytestAttempt | undefined {
		const service = this.service;
		const binding = service?.activeBinding;
		if (!service || !binding || this.closed || workspace !== this.scope?.rootPath) return;
		const { taskId, stepId, sessionId } = binding;
		const snapshot = service.get(taskId);
		const step = snapshot?.steps.find((s) => s.stepId === stepId);
		const rule = step?.validation;
		if (
			snapshot?.task.status !== "running" ||
			!step ||
			!["running", "verifying"].includes(step.status) ||
			rule?.kind !== "pytest"
		)
			return;
		const attempt = service.provider.getAttempts(taskId).find((a) => a.toolCallId === toolCallId);
		if (
			!attempt ||
			attempt.sessionId !== sessionId ||
			attempt.stepId !== stepId ||
			attempt.toolName !== "run_tests" ||
			attempt.state !== "started"
		)
			return;
		const record: PytestAttempt["record"] = (receipt, targets) => {
			const current = service.activeBinding;
			if (this.closed || current?.taskId !== taskId || current.stepId !== stepId || current.sessionId !== sessionId)
				return;
			const verified =
				attempt.inputDigest === digestToolInput(receipt.usedDefaultTargets ? {} : { targets }) &&
				receipt.status === "passed" &&
				receipt.exitCode === 0 &&
				(receipt.completedPasses ?? 0) > 0 &&
				receipt.target === rule.target &&
				receipt.testHash === rule.expectedSha256;
			service.addEvidence({
				taskId,
				stepId,
				toolCallId,
				attemptId: attempt.attemptId,
				kind: "sandbox_pytest",
				sourceRef: `tool:${toolCallId}`,
				pytest: receipt,
				confidenceClass: verified ? "validated" : "observed",
				outcome: verified ? "succeeded" : "failed",
				digestSource: JSON.stringify(receipt),
				inputDigest: attempt.inputDigest,
				resultDigest: receipt.patchHash,
			});
		};
		return { target: rule.target, record };
	}

	onToolEnd(event: ToolExecutionEndEvent, ctx: ExtensionContext): void {
		const binding = this.activeBinding(ctx);
		if (!binding || !this.service) return;
		const metadata = resultMetadata(event.result);
		const state = event.isError ? "failed" : "succeeded";
		let resultDigest = createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
		if (this.config.mode === "v2") {
			const serialized = JSON.stringify(event.result) ?? "";
			// Hash bounded observations without retaining tool output. Oversized results cannot prove repetition.
			resultDigest =
				Buffer.byteLength(serialized) <= 1024 * 1024
					? createHash("sha256").update(serialized).digest("hex")
					: "unknown";
		}
		const attempt = this.service.provider.endAttempt(
			binding.taskId,
			event.toolCallId,
			state,
			resultDigest,
			Date.now(),
		);
		if (!attempt) return;
		const snapshot = this.service.get(binding.taskId);
		const step = snapshot?.steps.find((item) => item.stepId === binding.stepId);
		const validated =
			!event.isError &&
			step?.validation?.kind === "command_exit" &&
			step.validation.toolName === event.toolName &&
			step.validation.inputDigest === attempt.inputDigest &&
			step.validation.expectedExitCode === metadata.exitCode;
		const observation =
			validated && snapshot && step ? this.service.commandObservation(snapshot, step, attempt.attemptId) : undefined;
		this.service.addEvidence({
			taskId: binding.taskId,
			stepId: binding.stepId,
			kind: observation ? "validated_command" : "tool_result",
			sourceRef: `tool:${event.toolCallId}`,
			toolCallId: event.toolCallId,
			attemptId: attempt.attemptId,
			outcome: event.isError ? "failed" : "succeeded",
			confidenceClass: event.isError ? "failed" : observation ? "validated" : "observed",
			digestSource: observation ?? JSON.stringify(metadata),
			inputDigest: attempt.inputDigest,
			...(attempt.resultDigest ? { resultDigest: attempt.resultDigest } : {}),
		});
	}

	close(): void {
		if (!this.closed) {
			this.closed = true;
			this.service?.close();
		}
	}
	private activeBinding(ctx: ExtensionContext) {
		if (this.closed || this.state !== "ready" || !this.service) return undefined;
		const binding = this.service.activeBinding;
		return binding?.sessionId === ctx.sessionManager.getSessionId() ? binding : undefined;
	}
	private summary(taskId: string): ScopedTaskSummary | null {
		if (this.closed || !this.service) throw new TaskError("TASK_RUNTIME_UNAVAILABLE", "Task reader is closed");
		const binding = this.service.activeBinding;
		if (!binding || binding.taskId !== taskId) return null;
		const value = this.service.get(taskId);
		if (!value) return null;
		const events = this.config.mode === "v2" ? this.service.provider.modelPlanEvents(taskId) : [];
		const modelPlanSession = events.find((e) => e.type === "v2_create")?.data.session;
		const replans = events.filter((e) => e.type === "v2_replan");
		return {
			taskId,
			...(typeof modelPlanSession === "string" ? { modelPlanSession } : {}),
			projectId: value.task.projectId,
			sessionId: binding.sessionId,
			branchLeafId: binding.branchLeafId,
			goal: value.task.goal,
			status: value.task.status,
			revision: value.task.revision,
			planRevision: value.task.planRevision,
			...(value.lastCheckpoint
				? {
						checkpointId: value.lastCheckpoint.checkpointId,
						checkpointRevision: value.lastCheckpoint.taskRevision,
						...(binding.sessionId === value.lastCheckpoint.sessionId &&
						value.lastCheckpoint.observation &&
						this.service.provider.checkpointIntegrity(value.lastCheckpoint) === "verified"
							? { checkpointContextReferences: value.lastCheckpoint.observation.contextReferences }
							: {}),
					}
				: {}),
			reconciliationCount: this.service.provider
				.getAttempts(taskId)
				.filter((attempt) => attempt.state === "needs_reconciliation").length,
			observedAt: Date.now(),
			steps: value.steps.map(
				({ stepId, title, status, verificationStatus, expectedOutcome, dependsOn, validation }) => ({
					...(validation?.kind === "pytest" && { testTarget: validation.target }),
					...(replans.some(
						(e) => Array.isArray(e.data.addedDependencies) && e.data.addedDependencies.includes(stepId),
					) && { recovery: true }),
					...(status === "blocked" && {
						blockedReason: replans.some((e) => e.data.blockedStepId === stepId)
							? "waiting_for_recovery"
							: "blocked",
					}),
					verificationStatus,
					stepId,
					title,
					status,
					expectedOutcome,
					dependsOn,
				}),
			),
		};
	}
}

export function digestToolInput(input: unknown): string {
	return createHash("sha256").update(stableJson(input)).digest("hex");
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right, "en-US"))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function resultMetadata(result: unknown): { isObject: boolean; exitCode?: number; testCount?: number } {
	if (!result || typeof result !== "object") return { isObject: false };
	const value = result as Record<string, unknown>;
	const details =
		value.details && typeof value.details === "object" ? (value.details as Record<string, unknown>) : undefined;
	// Pi shell tools publish exit_code in structuredContent. Reject conflicting legacy metadata.
	const structured = value.structuredContent;
	const codes = [
		structured && typeof structured === "object" && "exit_code" in structured ? structured.exit_code : undefined,
		details?.exitCode,
		value.exitCode,
	].filter((code) => code !== undefined);
	const first = codes[0];
	const exitCode =
		typeof first === "number" && Number.isSafeInteger(first) && codes.every((code) => code === first)
			? first
			: undefined;
	const testCount = typeof details?.testCount === "number" ? details.testCount : undefined;
	return {
		isObject: true,
		...(exitCode === undefined ? {} : { exitCode }),
		...(testCount === undefined ? {} : { testCount }),
	};
}

export function branchLeaf(ctx: ExtensionContext): string | null {
	return ctx.sessionManager.getLeafId();
}
