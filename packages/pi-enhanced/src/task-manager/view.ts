import { stripVTControlCharacters } from "node:util";
import { redactMemoryOutput } from "../memory/output-safety.ts";
import { storedBudgetSnapshot } from "../shared/budget-persistence.ts";
import type { TaskSnapshot } from "./contracts.ts";
import type { TaskService } from "./service.ts";

export const MAX_REPLANS = 2;

export function taskText(text: string, limit = 140) {
	return redactMemoryOutput(stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, " ")).slice(0, limit);
}

export function announcePlan(send: ((message: string) => void) | undefined, snapshot: TaskSnapshot, replan = false) {
	if (!send) return;
	const { task, steps } = snapshot;
	const current = steps.find((s) => s.status === "running" || s.status === "verifying");
	const blocked = steps.filter((s) => s.status === "blocked");
	try {
		send(
			[
				replan ? "重规划" : "任务进度",
				task.taskId.slice(0, 8),
				"v" + task.planRevision,
				steps.filter((s) => s.status === "completed").length + "/" + steps.length,
				...(current
					? [taskText(current.title), current.status, current.verificationStatus ?? "unknown"]
					: [task.status === "completed" ? "已完成" : blocked.length ? "等待处理阻塞" : "等待最终验收"]),
				...blocked.map((s) => taskText(s.title, 48) + " blocked"),
			].join(" "),
		);
	} catch {
		/* Display failures cannot roll back committed work. */
	}
}

function budgetView(service: TaskService, id: string) {
	const ledger = storedBudgetSnapshot({ databasePath: service.provider.scope.databasePath, id });
	if (!ledger) return null;
	const { status: s, deadlineAt: deadline } = ledger;
	return {
		requests: s.requestsStarted,
		requestLimit: s.limits.maxRequests,
		tokens: s.actualTotalTokens,
		tokenLimit: s.limits.maxTotalTokens,
		costUsd: s.actualCostUsd,
		costLimitUsd: s.limits.maxTotalCostUsd,
		committedTokenUpperBound: s.committedTokenUpperBound,
		committedCostUpperBoundUsd: s.committedCostUpperBoundUsd,
		reservedTokens: s.reservedTokens,
		reservedCostUsd: s.reservedCostUsd,
		unknownUsage: s.requestOutcomes.some((o) => !o.usageSeen),
		deadline,
		lastError: s.lastError && taskText(s.lastError),
	};
}

export function hasUnfrozenPreparation(
	snapshot: TaskSnapshot,
	events: ReturnType<TaskService["provider"]["modelPlanEvents"]>,
) {
	return snapshot.steps.some(
		(step) =>
			step.validation?.kind === "prepare_pytest" &&
			events.some((e) => e.type === "v2_preparation" && e.data.stepId === step.stepId),
	);
}

export function taskView(service: TaskService, id: string) {
	const snapshot = service.get(id);
	if (!snapshot) return null;
	const { task, lastCheckpoint: check, evidence } = snapshot;
	const events = service.provider.modelPlanEvents(id);
	const replans = events
		.filter((e) => e.type === "v2_replan")
		.map(({ data: d }) => {
			const original = snapshot.steps.find((s) => s.stepId === d.blockedStepId);
			return {
				reason: taskText(String(d.reason ?? "unknown")),
				trigger: d.trigger,
				oldPlanRevision: d.oldPlanRevision,
				planRevision: d.planRevision,
				blockedStepId: d.blockedStepId,
				addedDependencies: Array.isArray(d.addedDependencies)
					? d.addedDependencies.filter((x) => typeof x === "string").slice(0, 12)
					: [],
				resumed:
					!!original &&
					original.revision > Number(d.blockedRevision) &&
					["running", "verifying", "completed"].includes(original.status),
			};
		});
	const budget = budgetView(service, id);
	const attempts = service.provider.getAttempts(id);
	const unknown =
		task.status === "needs_reconciliation" ||
		attempts.some(
			(a) => a.state === "needs_reconciliation" || (a.state === "started" && a.riskClass !== "read_only"),
		);
	const steps = snapshot.steps.map((s) => {
		const rule = s.validation;
		const last = evidence.findLast(
			(e) =>
				e.stepId === s.stepId &&
				(e.confidenceClass === "validated" ||
					(e.kind === "sandbox_pytest" && e.outcome === "failed") ||
					(rule?.kind === "human" && e.kind === "file_review" && e.confidenceClass === "manual_attested")),
		);
		const receipt = last?.pytest;
		const reason =
			s.status === "blocked"
				? replans.some((r) => r.blockedStepId === s.stepId && !r.resumed)
					? "waiting_for_recovery"
					: "blocked"
				: receipt && receipt.status !== "passed"
					? receipt.status
					: attempts.findLast((a) => a.stepId === s.stepId)?.state === "failed"
						? "tool_failed"
						: null;
		return {
			stepId: s.stepId,
			title: taskText(s.title),
			dependsOn: s.dependsOn,
			status: s.status,
			revision: s.revision,
			verificationStatus: s.verificationStatus ?? "unknown",
			recovery: replans.some((r) => r.addedDependencies.includes(s.stepId)),
			reason,
			validation: rule?.kind ?? "unknown",
			...(rule?.kind === "pytest"
				? { target: taskText(rule.target, 240), suiteId: rule.suiteId }
				: rule?.kind === "command_exit"
					? { profile: rule.toolName }
					: rule && "relativePath" in rule
						? { artifact: taskText(rule.relativePath) }
						: {}),
			receipt: last
				? {
						status: receipt?.status ?? last.outcome,
						passed: receipt?.passed,
						failed: receipt?.failed,
						historical: last.outcome === "succeeded" && s.verificationStatus !== "passed",
					}
				: { status: "not_run" },
		};
	});
	const required = steps.filter((s) => s.verificationStatus !== "not_required");
	const finalVerification = !steps.length
		? "not_run"
		: !required.length
			? "not_required"
			: required.some((s) => s.verificationStatus === "failed" || s.receipt.status === "failed")
				? "failed"
				: required.some((s) => s.receipt.historical)
					? "unverified"
					: task.status === "completed" && required.every((s) => s.verificationStatus === "passed")
						? "passed"
						: "not_run";
	const blockedReason = unknown
		? "needs_reconciliation"
		: task.status === "budget_exhausted"
			? (budget?.lastError ?? task.status)
			: task.status === "completed"
				? null
				: (events.findLast((e) => e.type === "v2_blocked" && e.data.revision === task.revision)?.data.reason ??
					steps.find((s) => s.status === "blocked")?.reason ??
					(["blocked", "paused", "failed", "needs_reconciliation"].includes(task.status) ? task.status : null));
	const unfinished = hasUnfrozenPreparation(snapshot, events);
	const candidate =
		!!check &&
		!unfinished &&
		!unknown &&
		(!budget || steps.some((s) => s.status === "running")) &&
		["running", "paused"].includes(task.status) &&
		check.taskRevision === task.revision &&
		check.planRevision === task.planRevision &&
		service.provider.checkpointIntegrity(check) === "verified" &&
		(!budget || budget.deadline > Date.now());
	return {
		task: { ...task, goal: taskText(task.goal, 320), shortId: id.slice(0, 8) },
		progress: {
			completed: steps.filter((s) => s.status === "completed").length,
			total: steps.length,
			currentStepId: steps.find((s) => s.status === "running" || s.status === "verifying")?.stepId ?? null,
			planRevision: task.planRevision,
			replans: replans.length,
			remainingReplans: Math.max(0, MAX_REPLANS - replans.length),
			blockedReason,
			finalVerification,
		},
		steps,
		replans,
		budget,
		recovery: {
			candidate,
			checkpoint: check?.checkpointId ?? null,
			guidance: unknown
				? "先核对未确认的工具副作用，禁止自动重放"
				: task.status === "budget_exhausted"
					? "预算已耗尽，不能继续本次任务"
					: unfinished
						? "测试准备未冻结，请人工审查原始失败原因，禁止重放"
						: candidate
							? budget
								? "使用原参数和 resume 提交 /enhanced-task-run，仍需核验工作区、会话和预算"
								: "先执行 /enhanced-task-recovery-list"
							: finalVerification === "unverified"
								? "历史收据已过期，需重新验证"
								: "无可直接恢复的检查点",
		},
	};
}
