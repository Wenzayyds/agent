import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BudgetGatewayPricing, BudgetGatewayStatus } from "../../benchmarks/real-agent/budget-gateway.ts";

const channel = "pi-enhanced:ccr-repair-budget";
type Stage = "beforeEdit" | "afterEdit";
type Resources = { requests: number; tokens: number; costUsd: number; timeMs: number };
type Decision = { allowed: boolean; reason: string; remaining?: Resources; required?: Resources };
interface Query {
	ctx: ExtensionContext;
	model: string;
	verificationMs: number;
	stage: Stage;
	reply(decision: Decision): void;
}
const unavailable = { allowed: false, reason: "budget_unavailable" };

export function registerRepairBudget(pi: ExtensionAPI, inspect: (query: Query) => Decision): void {
	pi.events.on(channel, (data) => {
		const query = data as Query;
		if (typeof query?.reply !== "function") return;
		try {
			query.reply(inspect(query));
		} catch {
			query.reply(unavailable);
		}
	});
}

export function readRepairBudget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: string,
	verificationMs: number,
	stage: Stage = "beforeEdit",
): Decision {
	let decision = unavailable;
	pi.events.emit(channel, {
		ctx,
		model,
		verificationMs,
		stage,
		reply: (result: Decision) => {
			decision = result;
		},
	});
	return decision;
}

/** Estimate the remaining serial turns from the most recent accounted request in this scope. */
export function assessRepairBudget(
	record: BudgetGatewayStatus,
	deadlineAt: number,
	pricing: BudgetGatewayPricing,
	verificationMs: number,
	stage: Stage,
): Decision {
	const expired = Date.now() >= deadlineAt;
	const last = record.requestOutcomes.findLast((outcome) => outcome.inputTokens !== null);
	if ((!expired && record.state !== "ready") || !last || !Number.isSafeInteger(verificationMs) || verificationMs <= 0)
		return unavailable;
	const turns = stage === "afterEdit" ? 2 : 3;
	const limits = record.limits;
	const input = last.reservationDiagnostics.inputTokenUpperBound;
	const output = last.reservationDiagnostics.minimumOutputTokens;
	// Prior turns settle before the next reservation. Keep enough room for one full input
	// reservation plus the estimated committed usage of the preceding turns.
	const requiredInput = input + (turns - 1) * last.inputTokens!;
	const requiredOutput = turns * output;
	const remaining: Resources = {
		requests: limits.maxRequests - record.requestsStarted,
		tokens: limits.maxTotalTokens - record.committedTokenUpperBound - record.reservedTokens,
		costUsd: limits.maxTotalCostUsd - record.committedCostUpperBoundUsd - record.reservedCostUsd,
		timeMs: deadlineAt - Date.now(),
	};
	const required: Resources = {
		requests: turns,
		tokens: requiredInput + requiredOutput,
		costUsd: (requiredInput * pricing.inputUsdPerMillion + requiredOutput * pricing.outputUsdPerMillion) / 1_000_000,
		timeMs: verificationMs + turns * limits.requestTimeoutMs,
	};
	if (![...Object.values(remaining), ...Object.values(required)].every(Number.isFinite)) return unavailable;
	if (expired) return { allowed: false, reason: "budget_deadline", remaining, required };
	if (remaining.requests < required.requests)
		return { allowed: false, reason: "budget_requests", remaining, required };
	if (remaining.timeMs < required.timeMs) return { allowed: false, reason: "budget_deadline", remaining, required };
	if (remaining.tokens < required.tokens) return { allowed: false, reason: "budget_tokens", remaining, required };
	if (remaining.costUsd < required.costUsd) return { allowed: false, reason: "budget_cost", remaining, required };
	return { allowed: true, reason: "budget_available", remaining, required };
}
