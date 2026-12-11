import { createHash } from "node:crypto";
import type { ScopedTaskSummary } from "../task-manager/contracts.ts";

export const PERIODIC_MEMORY_ENTRY = "pi-enhanced.periodic-memory.v1";

interface BranchEntry {
	id: string;
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role: string; toolName?: string; isError?: boolean };
}

interface TriggerRecord {
	taskId: string;
	round: number;
	status: string;
	stepState: string;
	queryHash: string;
	trigger: "period" | "transition";
	recordIds?: readonly string[];
}

export function periodicTaskState(task: Pick<ScopedTaskSummary, "status" | "steps">) {
	const steps = task.steps.filter((step) => step.status === "running" || step.status === "verifying");
	return { status: task.status, stepState: JSON.stringify(steps.map((step) => [step.stepId, step.status])) };
}

export function planPeriodicMemory(options: {
	task: Pick<ScopedTaskSummary, "taskId" | "goal" | "status" | "sessionId" | "branchLeafId" | "steps">;
	sessionId: string;
	branch: readonly BranchEntry[];
	periodRounds: number;
	cooldownRounds: number;
	maximumQueries?: number;
}) {
	const { task, branch, sessionId } = options;
	if (task.sessionId !== sessionId || (task.branchLeafId && !branch.some((e) => e.id === task.branchLeafId))) return;
	if (task.status !== "running" && task.status !== "verifying") return;
	let round = 0;
	let execution = "";
	let last: TriggerRecord | undefined;
	let started = 0;
	let initial: { status: string; stepState: string } | undefined;
	const priorRecordIds = new Set<string>();
	let active = task.branchLeafId === null;
	let counted = false;
	let anchorRound = 0;
	for (const entry of branch) {
		if (!active && entry.id === task.branchLeafId) {
			active = true;
			anchorRound = round;
			execution = "";
		}
		if (entry.type === "message" && entry.message?.role === "assistant") counted = false;
		if (entry.type === "message" && entry.message?.role === "toolResult") {
			if (!counted) round++;
			counted = true;
			if (active)
				execution = (entry.message.toolName ?? "tool") + (entry.message.isError ? " failed" : " completed");
		}
		if (entry.type === "custom" && entry.customType === PERIODIC_MEMORY_ENTRY + ".automatic") {
			const data = entry.data as
				| { taskId?: string; recordIds?: string[]; status: string; stepState: string }
				| undefined;
			if (active && data?.taskId === task.taskId) {
				initial ??= data;
				for (const id of data.recordIds ?? []) priorRecordIds.add(id);
			}
		}
		if (entry.type !== "custom" || entry.customType !== PERIODIC_MEMORY_ENTRY) continue;
		const data = entry.data as TriggerRecord | undefined;
		if (data?.taskId !== task.taskId) continue;
		last = data;
		if (!data.recordIds) started++;
		for (const id of data.recordIds ?? []) priorRecordIds.add(id);
	}
	if (started >= (options.maximumQueries ?? 4)) return;
	const steps = task.steps.filter((step) => step.status === "running" || step.status === "verifying");
	const { stepState } = periodicTaskState(task);
	const prior = last ?? initial;
	const transition = prior && (prior.status !== task.status || prior.stepState !== stepState);
	if (
		round - Math.max(anchorRound, last?.round ?? 0) <
		(transition ? options.cooldownRounds : Math.max(options.periodRounds, options.cooldownRounds))
	)
		return;
	const query = [
		task.goal.slice(0, 300),
		task.status,
		...steps.slice(0, 2).map((step) => step.title.slice(0, 70)),
		execution,
	]
		.filter(Boolean)
		.join(" ");
	const queryHash = createHash("sha256").update(query).digest("hex");
	if (last?.queryHash === queryHash && !transition) return;
	const record: TriggerRecord = {
		taskId: task.taskId,
		round,
		status: task.status,
		stepState,
		queryHash,
		trigger: transition ? "transition" : "period",
	};
	return { query, record, priorRecordIds: [...priorRecordIds] };
}
