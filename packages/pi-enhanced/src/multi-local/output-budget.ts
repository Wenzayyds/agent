import type { BudgetGatewayModel, BudgetGatewayStatus, GatewayRequestBudgetPolicy } from "../shared/budget-gateway.ts";
import type { OutputStage, StageOutputTokens } from "../shared/task-budget.ts";

// A lower configured ceiling is an explicit host choice. Otherwise keep a useful
// minimum for a structured draft, a tool call, or a short textual handoff.
const minimumOutput: StageOutputTokens = { generation: 1024, revision: 1024, edit: 512, diagnosis: 256, final: 128 };

export function stageOutputPolicy(
	stage: OutputStage,
	targets: StageOutputTokens,
	status: BudgetGatewayStatus,
	code: BudgetGatewayModel,
	needsRepair: boolean,
	legacyForecast = false,
): GatewayRequestBudgetPolicy {
	const ceiling = (s: OutputStage) => Math.min(targets[s], status.limits.maxOutputTokensPerRequest);
	const minimum = (s: OutputStage) => Math.min(minimumOutput[s], ceiling(s));
	const next: OutputStage[] =
		stage === "final" || !needsRepair ? [] : stage === "edit" ? ["final"] : ["edit", "final"];
	// Use a conservative framing + payload allowance before the first observation.
	// Test and Code have separate sessions. Future turns receive a minimum allowance; their actual inputs are checked at dispatch.
	const estimatedInput = legacyForecast
		? Math.max(8192, status.requestOutcomes.at(-1)?.reservationDiagnostics.inputTokenUpperBound ?? 0)
		: 8192;
	return {
		stage,
		maxOutputTokens: ceiling(stage),
		minOutputTokens: minimum(stage),
		future: next.map((s) => ({ modelId: code.modelId, inputTokens: estimatedInput, outputTokens: minimum(s) })),
	};
}

type Outcome = BudgetGatewayStatus["requestOutcomes"][number];

export function truncatedOutput(outcome: Outcome, stage: OutputStage): string {
	if (outcome.modelRequestedTools) return "MA1_OUTPUT_TOOL_INCOMPLETE";
	if (
		(outcome.outputTokens && outcome.reasoningTokens === outcome.outputTokens) ||
		(outcome.reasoningTokens === undefined && outcome.sawReasoning && !outcome.sawVisibleText)
	)
		return "MA1_OUTPUT_REASONING_EXHAUSTED";
	if (stage === "generation" || stage === "revision") return "MA1_OUTPUT_TEST_TRUNCATED";
	if (stage === "diagnosis") return "MA1_OUTPUT_JSON_INCOMPLETE";
	return "MA1_OUTPUT_TEXT_TRUNCATED";
}

// Provider stop can still leave unfinished JSON. Complete but invalid proposals
// continue through the existing schema and bounded quality-revision path.
export function incompleteJson(text: string): boolean {
	const value = text.trim();
	if (!value.startsWith("{") && !value.startsWith("[")) return false;
	try {
		JSON.parse(value);
		return false;
	} catch (error) {
		if (!(error instanceof SyntaxError)) return false;
		return (
			/unexpected end|unterminated/i.test(error.message) ||
			Number(/position (\d+)/.exec(error.message)?.[1]) === value.length
		);
	}
}
