export const TASK_TOKEN_TIERS = { economy: 20_000, standard: 30_000, premium: 50_000 } as const;
// Older checkpoints stored only the tier name. Preserve the limit granted when they were created.
export const LEGACY_TASK_TOKEN_TIERS = { economy: 20_000, standard: 25_000, premium: 30_000 } as const;
export type TaskBudgetTier = keyof typeof TASK_TOKEN_TIERS;
export function multiAgentTokenLimit(tier: TaskBudgetTier, profile: boolean | "flash-high" = false): number {
	if (profile === "flash-high") {
		if (tier !== "premium") throw Error("GATEWAY_BUDGET_TIER_INVALID");
		return 240_000;
	}
	return profile ? 3 * TASK_TOKEN_TIERS[tier] : { economy: 30_000, standard: 50_000, premium: 100_000 }[tier];
}

export const DEFAULT_TASK_BUDGET_TIER: TaskBudgetTier = "standard";
export const TASK_BUDGET_DEFAULTS = {
	maxRequests: 8,
	timeoutMs: 180_000,
	maxTotalCostUsd: 0.03,
	maxOutputTokensPerRequest: 512,
} as const;

// Explicit host opt-in for DeepSeek Flash high, independent of existing premium grants.
export const FLASH_HIGH_DEFAULTS = {
	maxRequests: 18,
	timeoutMs: 600_000,
	maxTotalCostUsd: 0.11,
	maxOutputTokensPerRequest: 8192,
} as const;

// Shared by Code and Test under one parent task. Stage limits also count against total.
export const MULTI_AGENT_REQUEST_LIMITS = { total: 24, generation: 12, diagnosis: 9 } as const;

export const MULTI_AGENT_OUTPUT_TOKENS = {
	generation: 8192,
	revision: 8192,
	edit: 8192,
	diagnosis: 4096,
	final: 2048,
};
export type OutputStage = keyof typeof MULTI_AGENT_OUTPUT_TOKENS;
export type StageOutputTokens = Record<OutputStage, number>;

export function taskBudgetTier(input: string): TaskBudgetTier {
	const token = input.toLowerCase();
	if (!Object.hasOwn(TASK_TOKEN_TIERS, token)) throw new Error("GATEWAY_BUDGET_TIER_INVALID");
	return token as TaskBudgetTier;
}

export interface TaskBudgetSettings {
	outputTokensByStage?: StageOutputTokens;
	tier: TaskBudgetTier;
	maxRequests: number;
	timeoutMs: number;
	maxTotalCostUsd: number;
	maxOutputTokensPerRequest: number;
}
