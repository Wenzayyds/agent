import type { ContextEvent } from "@earendil-works/pi-coding-agent";

export type ContextMessage = ContextEvent["messages"][number];
/** Request-local evidence for selection and dispatch; never read from message details or JSONL. */
export interface ToolOutputProtection {
	toolCallId: string;
	toolName: string;
	textDigest: string;
	reference?: string;
	entryId?: string;
	taskId?: string;
	hostRestore?: boolean;
	carrier?: "checkpoint" | "catalog";
	taskRevision?: number;
}

export interface ToolOutputState {
	representation: "original" | "offloaded" | "truncated";
	retention: "required" | "recoverable" | "optional";
	recoveryAvailable: boolean;
	catalogEligible?: boolean;
	originalCharacters?: number;
	protection?: ToolOutputProtection;
}
export type ContextMode = "observe" | "select";
export type ContextRuntimeState = "disabled" | "blocked" | "ready" | "error";

export interface ContextBudgetConfig {
	maximumEstimatedTokens: number;
	reserveEstimatedTokens: number;
	recentMessagesToKeep: number;
}

export interface ContextToolOutputConfig {
	enabled: boolean;
	maximumTextCharacters: number;
	offload?: boolean;
	deduplicateReads?: boolean;
	referenceCatalogEntries?: number;
	referenceCatalogCharacters?: number;
}

export interface ContextMemoryInjectionConfig {
	periodRounds?: number;
	maximumPeriodicQueries?: number;
	cooldownRounds?: number;
	enabled: boolean;
	judgeEvidence?: boolean;
	maximumRecords: number;
	maximumTextCharacters: number;
	readerTimeoutMs: number;
}

export interface ContextPythonScoringConfig {
	enabled: boolean;
}

export interface ContextTaskInjectionConfig {
	enabled: boolean;
	maximumTextCharacters: number;
	readerTimeoutMs: number;
}

export interface ContextModuleConfig {
	enabled: boolean;
	mode: ContextMode;
	budget: ContextBudgetConfig;
	toolOutput: ContextToolOutputConfig;
	compaction?: { enabled: boolean };
	memoryInjection: ContextMemoryInjectionConfig;
	taskInjection: ContextTaskInjectionConfig;
	pythonScoring: ContextPythonScoringConfig;
}

export interface ContextDiagnostics {
	runtimeState: ContextRuntimeState;
	mode: ContextMode;
	estimated: true;
	contextWindow: number | null;
	targetEstimatedTokens: number | null;
	beforeEstimatedTokens: number;
	afterEstimatedTokens: number;
	removedMessages: number;
	truncatedToolResults: number;
	offloadedToolResults: number;
	preservedUnsafeGroups: number;
	injectedMemoryIds: readonly string[];
	memoryState: "disabled" | "ready" | "unavailable" | "skipped";
	taskState: "disabled" | "ready" | "unavailable" | "skipped" | "over-budget";
	injectedTaskId?: string;
	pythonScoring: "disabled" | "not-implemented";
	fallbackReason?: string;
	generation: number;
}

export interface ContextSelectionResult {
	messages: ContextMessage[];
	beforeEstimatedTokens: number;
	afterEstimatedTokens: number;
	targetEstimatedTokens: number | null;
	removedMessages: number;
	truncatedToolResults: number;
	preservedUnsafeGroups: number;
}
