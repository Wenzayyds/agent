import { createHash } from "node:crypto";
import type { PytestReceipt, PytestSnapshot } from "../sandbox/task-evidence.ts";
import type { TaskAttempt } from "../task-manager/contracts.ts";
import type { TaskBudgetSettings } from "../shared/task-budget.ts";
import type { RoleModelSelection } from "./model-config.ts";

export const CODE_TOOLS = ["read", "edit"] as const;
export const TEST_TOOLS = ["read"] as const;
export type AgentRole = "code" | "test";

export interface AgentIdentity {
	role: AgentRole;
	sessionId: string;
	sessionFile: string;
}

export interface MultiLocalRequest {
	goal: string;
	target?: string;
	testSource?: "provided" | "existing" | "generated" | "auto";
	intent?: "bug" | "feature" | "coverage";
	editFiles: string[];
	diagnose?: boolean;
	maxDiagnosisRequests?: number;
}

export interface DelegatedTask {
	schemaVersion: 1;
	parentTaskId: string;
	subtaskId: string;
	operationId: string;
	attemptId: string;
	agent: AgentIdentity;
	workspaceRevision: string;
	scope: { projectId: string; workspaceId: string };
	allowedTools: readonly string[];
	budgetAllocation: "parent";
	deadline: number;
}

export interface TestReport {
	operationId: string;
	subtaskId: string;
	sessionId: string;
	workspaceRevision: string;
	preexistingOnly?: true;
	comparison?: import("../sandbox/pytest.ts").PytestEvidence["comparison"];
	approvedTarget: string;
	executedTarget: string;
	receipt: PytestReceipt;
	diagnostic?: string;
	output: string;
	outputTruncated: boolean;
	failureKind: "assertion" | "test-failure" | "none";
	remoteA2ATaskId?: string;
	remoteDiagnosis?: Diagnosis;
}

export interface Diagnosis {
	cause: "implementation" | "test-environment" | "unknown";
	recommendation: "inspect-implementation" | "review-contract" | "check-fixture";
	file: string | null;
}

export function samePytestSnapshot(a: PytestSnapshot | undefined, b: PytestSnapshot): boolean {
	return a?.patchHash === b.patchHash && a.workspaceId === b.workspaceId && a.testHash === b.testHash && a.policyHash === b.policyHash;
}

export function assertFailedFeedback(report: TestReport, live: PytestSnapshot, target: string, attempt?: TaskAttempt) {
	const { receipt } = report;
	if (!samePytestSnapshot(live, receipt) || receipt.status !== "failed" || receipt.target !== target ||
		report.workspaceRevision !== live.patchHash || report.approvedTarget !== target || report.executedTarget !== target ||
		attempt?.toolCallId !== report.operationId || attempt.toolName !== "run_tests" || attempt.state !== "failed" ||
		attempt.sessionId !== report.sessionId || attempt.stepId !== report.subtaskId || attempt.resultDigest !== digest(receipt))
		throw Error("MA1_STALE_REPORT");
}

export function parseDiagnosis(text: string, files: readonly string[]): Diagnosis {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("MA1_DIAGNOSIS_INVALID");
	}
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3)
		throw new Error("MA1_DIAGNOSIS_INVALID");
	const d = value as Partial<Diagnosis>;
	if (
		(d.cause !== "implementation" && d.cause !== "test-environment" && d.cause !== "unknown") ||
		(d.recommendation !== "inspect-implementation" &&
			d.recommendation !== "review-contract" &&
			d.recommendation !== "check-fixture") ||
		(d.file !== null && (typeof d.file !== "string" || !files.includes(d.file)))
	)
		throw new Error("MA1_DIAGNOSIS_INVALID");
	return { cause: d.cause, recommendation: d.recommendation, file: d.file };
}

export type Phase = "prepare" | "edit" | "testing" | "diagnose" | "finalize" | "completed" | "paused";

// The executor authenticates the result marker, but exception messages and pytest
// parameter IDs can contain arbitrary repository data. Reconstruct a small public subset.
export function publicPytestDiagnostic(
	value: string | undefined,
	targets: readonly string[],
	files: readonly { path: string; content: string }[],
): string | undefined {
	if (!value || Buffer.byteLength(value) > 1024 || /[\r\n\x00-\x1f]/u.test(value)) return undefined;
	const match = /^([^\s:[\]]+\.py)(?:::(test_[A-Za-z0-9_]{1,80}))?(?:\[[^\]]*\])? (.+)$/u.exec(value);
	if (!match) return undefined;
	const [, path, name, message] = match;
	if (!targets.some(target => target.split("::")[0] === path)) return undefined;
	const source = files.find(file => file.path === path);
	const declared = name && source && new RegExp("^\\s*(?:async\\s+)?def\\s+" + name + "\\s*\\(", "mu").test(source.content);
	const location = declared ? path + "::" + name : path;
	const assertion = /^(?:AssertionError: )?assert ((?:-?\d{1,4}|True|False|None) (?:==|!=|<=|>=|<|>|is|is not) (?:-?\d{1,4}|True|False|None))$/u.exec(message!);
	const exception = /^(AssertionError|TypeError|ValueError|KeyError|IndexError|ImportError|ModuleNotFoundError|AttributeError|RuntimeError|ZeroDivisionError)(?::|$)/u.exec(message!);
	const detail = assertion ? "assert " + assertion[1] : exception?.[1] ?? (message!.startsWith("assert ") ? "AssertionError" : "failure");
	return location && Buffer.byteLength(location) <= 320 ? location + " " + detail : undefined;
}

export interface DelegationState {
	testContext?: true;
	schemaVersion: 1;
	preparation?: import("./suite-preparation.ts").SuitePreparation;
	route?: {
		state: import("../ccr/repair-progress.ts").RepairState;
		modelId?: string;
		reason?: string;
		declined?: boolean;
	};
	phase: Phase;
	deadline: number;
	budget: TaskBudgetSettings & { maxTotalTokens?: number; minimumRepairReserve?: true };
	roleModels?: RoleModelSelection;
	retrieval: { memory: boolean; knowledge: boolean };
	scope: DelegatedTask["scope"];
	target: string;
	testHash: string;
	policyHash: string;
	editFiles: string[];
	diagnose: boolean;
	maxDiagnosisRequests: number;
	sessions: Record<AgentRole, AgentIdentity>;
	revision: string;
	originalFiles: [string, string][];
	completedFiles?: string[];
	cancelledTests?: number;
	protectedWrites: string[];
	iteration: number;
	operation?: DelegatedTask;
	remoteTest?: { origin: string; principalId: string };
	remoteTestTaskId?: string;
	report?: TestReport;
	diagnosis?: Diagnosis;
	requests: Record<AgentRole, number>;
	reason?: string;
	resumePhase?: Exclude<Phase, "paused" | "completed">;
}

export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
