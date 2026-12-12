export interface ReservationDiagnostics {
	formulaVersion: "utf8_max_in_out_plus4096_v2";
	requestBodyBytes: number;
	inputEstimateBytes: number;
	inputSafetyMarginTokens: number;
	defaultOutputTokenLimit: number;
	minimumOutputTokens: number;
	outputLimitReduced: boolean;
	requestedOutputTokens: number;
	outputTokenLimit: number;
	inputTokenUpperBound: number;
	candidateReservedTokens: number;
	candidateReservedCostUsd: number;
	maxTotalTokens: number;
	remainingTokenHeadroom: number;
	maxTotalCostUsd: number;
	remainingCostHeadroomUsd: number;
	futureReservedRequests?: number;
	stage?: "generation" | "revision" | "edit" | "diagnosis" | "final";
	futureReservedTokens?: number;
	futureReservedCostUsd?: number;
}
export interface ReservationSettlement {
	committedTokens: number;
	committedCostUsd: number;
	releasedTokens: number;
	releasedCostUsd: number;
}

export interface ProviderObservation {
	runId: string;
	requestSequence: number;
	startedAt: number;
	endedAt: number;
	upstreamForwarded: boolean;
	outcome: string;
	usageSeen: boolean;
	doneSeen: boolean;
	inputTokens: number | null;
	outputTokens: number | null;
	actualMaxTokens?: number;
	modelStopReason?: string;
	modelRequestedTools?: boolean;
	reasoningTokens?: number;
	nonReasoningCompletionTokens?: number;
	sawReasoning?: boolean;
	sawVisibleText?: boolean;
	visibleTextTokens?: number;
	totalTokens: number | null;
	conservativeCostUsd: number | null;
	reservedTokenUpperBound: number | null;
	reservedCostUpperBoundUsd: number | null;
	responseIds: string[];
	pricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number };
	reservationDiagnostics?: ReservationDiagnostics | null;
	settlement?: ReservationSettlement;
	budgetSnapshot?: {
		requestsStarted: number;
		actualTotalTokens: number;
		committedTokenUpperBound: number;
		committedCostUpperBoundUsd: number;
	};
}

export interface BudgetObserver {
	provider(value: ProviderObservation): void;
}
