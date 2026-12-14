import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { assessRepairBudget } from "../ccr/repair-budget.ts";
import { assessPytest } from "../ccr/repair-progress.ts";
import { testDraftHash } from "../context/test-stage.ts";
import { createProjectScope } from "../memory/project-scope.ts";
import { type A2AConnection, remoteSuiteArtifact, testIntent, validateConnection } from "../multi-a2a/contract.ts";
import { removeRunContainers } from "../sandbox/cleanup.ts";
import { assertSandboxWorkspaceIdentity, type SandboxConfig } from "../sandbox/config.ts";
import { isPytestSupportFile, type PytestConfig, pytestFileVersions } from "../sandbox/pytest.ts";
import { readSnapshotFile } from "../sandbox/snapshot-file.ts";
import { createTaskPytestEvidence } from "../sandbox/task-evidence.ts";
import type { BudgetGatewayModel } from "../shared/budget-gateway.ts";
import {
	type BudgetGatewayPricing,
	type BudgetGatewayStatus,
	type GatewayDispatchCheck,
	type GatewayRequestBudgetPolicy,
	type RunningBudgetGateway,
	startBudgetGateway,
} from "../shared/budget-gateway.ts";
import { storedBudget } from "../shared/budget-persistence.ts";
import { loadTaskBudget } from "../shared/config.ts";
import {
	LEGACY_TASK_TOKEN_TIERS,
	MULTI_AGENT_REQUEST_LIMITS,
	multiAgentTokenLimit,
	TASK_TOKEN_TIERS,
} from "../shared/task-budget.ts";
import type { ScopedTaskSummary, TaskAttempt, TaskSnapshot } from "../task-manager/contracts.ts";
import { createTaskStorageScope, TaskProvider } from "../task-manager/provider.ts";
import { TaskService } from "../task-manager/service.ts";
import { verifyFrozenSuite } from "./frozen-suite.ts";
import {
	type RoleModelOverrides,
	type RoleModelSelection,
	restoreRoleModels,
	selectRoleModels,
} from "./model-config.ts";
import { incompleteJson, stageOutputPolicy, truncatedOutput } from "./output-budget.ts";
import {
	type AgentRole,
	assertFailedFeedback,
	type DelegatedTask,
	type DelegationState,
	digest,
	type MultiLocalRequest,
	parseDiagnosis,
	type TestReport,
} from "./protocol.ts";
import {
	allowedRoleTools,
	closeRole,
	createRoleIdentity,
	FINISH_REPAIR,
	openRole,
	type RoleDispatchObservation,
	roleCanPageKnowledge,
} from "./roles.ts";
import { loadSuiteCheckpoint, saveSuiteCheckpoint } from "./suite-checkpoint.ts";
import { planSuite, prepareSuite } from "./suite-preparation.ts";
import { createTestExecution, pytestPassed, samePytestSnapshot } from "./test-execution.ts";
import { isMultiAgentPytestPolicy } from "./test-source.ts";

const source = "ma1-coordinator";
const repair = "repair";
const verify = "verify";
const maximumTestRuns = 3;
const terminalPhases = new Set(["completed", "paused"]);

export interface MultiLocalDispatchObservation extends RoleDispatchObservation {
	taskId: string;
	phase: DelegationState["phase"];
	stage: NonNullable<GatewayRequestBudgetPolicy["stage"]>;
	testContextEnabled: boolean;
	budget: DelegationState["budget"];
}

export interface MultiLocalOptions {
	/** Trusted synchronous host check immediately before the upstream HTTP request. Throw to deny. */
	beforeUpstream?: (observation: MultiLocalDispatchObservation) => void;
	agentDir: string;
	sandbox: SandboxConfig;
	pytest: PytestConfig;
	provider: { baseUrl: string; apiKey: string; modelId: string; pricing: BudgetGatewayPricing };
	roleModels?: RoleModelOverrides;
	/** Keep the original single-task allowance for a frozen evaluation. */
	frozenTokenBudget?: true;
	/** Reproduce the previous multi-agent tiers and future-input forecast for controlled comparisons. */
	legacyMultiAgentBudget?: true;
	/** Fixed Standard 90K comparison arm with the current minimum-loop forecast. */
	candidateStandard90k?: true;
	minimumRepairReserve?: true;
	testContext?: true;
	generationRequests?: number;

	baselineRuns?: number;
	upgrade?: { model: BudgetGatewayModel; confirm: (reason: string) => Promise<boolean> };
	signal?: AbortSignal;
	onCheckpoint?: (checkpoint: string, taskId: string) => void;
	onTool?: (role: AgentRole, name: string, denied: boolean) => void;
	remoteTest?: A2AConnection;
	a2aFetch?: typeof fetch;
}

export interface MultiLocalResult {
	task: TaskSnapshot;
	state: Omit<DelegationState, "report"> & { report?: Omit<TestReport, "output"> };
	budget: BudgetGatewayStatus | undefined;
	modifiedFiles: string[];
	modifiedFilesKnown: boolean;
}

export async function runMultiLocal(
	input: MultiLocalOptions,
	request: MultiLocalRequest | { resume: string },
): Promise<MultiLocalResult> {
	const options = {
		...input,
		provider: { ...input.provider, pricing: { ...input.provider.pricing } },
		sandbox: { ...input.sandbox },
		pytest: structuredClone(input.pytest),
		remoteTest: input.remoteTest ? { ...input.remoteTest } : undefined,
	};
	const run = new Coordinator(options);
	try {
		if ("resume" in request) run.restore(request.resume);
		else run.initialize(request);
		return await run.execute();
	} finally {
		await run.close();
	}
}

class Coordinator {
	private readonly provider: TaskProvider;
	private readonly service: TaskService;
	private pytest?: ReturnType<typeof createTestExecution>;
	private evidence: ReturnType<typeof createTaskPytestEvidence>;
	private readonly permitPolicies = new Map<string, GatewayRequestBudgetPolicy>();
	private readonly permits = new Map<string, GatewayDispatchCheck>();
	private readonly hostToken = randomUUID();
	private gateway?: RunningBudgetGateway;
	private deadline?: AbortSignal;
	private taskId!: string;
	private state!: DelegationState;
	private roleModels!: RoleModelSelection;
	private seq = 0;
	private readonly excludedReads = new Set<string>();
	private readonly options: MultiLocalOptions;
	private readonly hostPolicy: PytestConfig;

	constructor(options: MultiLocalOptions) {
		this.options = options;
		this.hostPolicy = options.pytest;
		if (options.remoteTest) validateConnection(options.remoteTest);
		const { agentDir, sandbox, pytest } = options;
		if (!sandbox.enabled || !sandbox.trusted || !isMultiAgentPytestPolicy(pytest) || pytest.candidateImport)
			throw new Error("MA1_SANDBOX_POLICY_DENIED");
		assertSandboxWorkspaceIdentity(sandbox);
		const fromWorkspace = relative(sandbox.workspace, resolve(agentDir));
		if (!fromWorkspace || (!isAbsolute(fromWorkspace) && !fromWorkspace.split(/[\\/]/u).includes("..")))
			throw new Error("MA1_SESSION_STORAGE_INSIDE_WORKSPACE");
		const scope = createProjectScope({ cwd: sandbox.workspace, agentDir });
		this.evidence = createTaskPytestEvidence(sandbox, pytest, () => true);
		this.provider = new TaskProvider(createTaskStorageScope(scope, agentDir));
		this.service = new TaskService(this.provider, 2, () => this.evidence.source);
	}

	initialize(request: MultiLocalRequest): void {
		const { sandbox, agentDir } = this.options;
		const prep = request.testSource
			? planSuite(
					sandbox.workspace,
					this.options.pytest,
					request,
					this.options.generationRequests ??
						(this.options.frozenTokenBudget ? 4 : MULTI_AGENT_REQUEST_LIMITS.generation),
					this.options.baselineRuns,
				)
			: undefined;

		const target = request.target ?? prep?.targets[0] ?? "";
		const versions = pytestFileVersions(sandbox, this.options.pytest);
		const initial = prep
			? {
					workspaceId: digest([sandbox.workspace, sandbox.workspaceDevice, sandbox.workspaceInode]),
					patchHash: digest([...versions]),
					testHash: "",
					policyHash: prep.hostPolicy,
				}
			: this.evidence.source.current(target);
		if (
			!initial ||
			!this.allowedEdits(request.editFiles) ||
			(prep && request.editFiles.some((f) => isPytestSupportFile(f, prep.targets))) ||
			(request.diagnose !== undefined && typeof request.diagnose !== "boolean")
		)
			throw new Error("MA1_REQUEST_DENIED");
		const budget = loadTaskBudget(
			{ agentDir, cwd: sandbox.workspace, projectTrusted: true },
			this.options.frozenTokenBudget ? undefined : MULTI_AGENT_REQUEST_LIMITS.total,
			!this.options.frozenTokenBudget,
		);
		this.roleModels = selectRoleModels(this.options.provider, this.options.roleModels);
		if (
			prep &&
			this.options.upgrade &&
			(!["deepseek-flash", "DeepSeek/deepseek-flash"].includes(this.roleModels.code.modelId) ||
				!["deepseek-v4-pro", "DeepSeek/deepseek-v4-pro"].includes(this.options.upgrade.model.modelId))
		)
			throw Error("MA5_CCR_MODEL_INVALID");
		const maxDiagnosisRequests =
			request.maxDiagnosisRequests ??
			Math.min(this.options.frozenTokenBudget ? 3 : MULTI_AGENT_REQUEST_LIMITS.diagnosis, budget.maxRequests);
		if (
			!Number.isInteger(maxDiagnosisRequests) ||
			maxDiagnosisRequests < 1 ||
			maxDiagnosisRequests > budget.maxRequests
		)
			throw new Error("MA1_REQUEST_DENIED");
		const original = pytestFileVersions(sandbox, this.options.pytest);
		this.provider.transaction(() => {
			const workInProgress = this.provider.list().some((task) => {
				const previous = this.provider.delegationEvents(task.taskId).at(-1)?.data as DelegationState | undefined;
				return (
					previous &&
					(["running", "verifying", "needs_reconciliation"].includes(task.status) || previous.resumePhase)
				);
			});
			if (workInProgress) throw new Error("MA1_WORKSPACE_ALREADY_ASSIGNED");
			const { task } = this.service.create(
				request.goal,
				[
					{ title: "Repair approved files", expectedOutcome: "Verified patch", riskClass: "mutating" },
					{
						title: "Execute approved pytest",
						expectedOutcome: "Current Docker pytest receipt",
						riskClass: "read_only",
						...(!prep && { validation: { kind: "pytest" as const, target, expectedSha256: initial.testHash } }),
					},
				],
				randomUUID(),
				null,
			);
			this.taskId = task.taskId;
			const directory = this.sessionDirectory();
			this.taskStatus("queued");
			this.taskStatus("running");
			this.stepStatus(repair, "running");
			this.stepStatus(verify, "running");
			this.save(
				{
					schemaVersion: 1,
					...(prep && !this.options.remoteTest && this.options.testContext && { testContext: true as const }),
					phase: prep ? "prepare" : "edit",
					preparation: prep,
					deadline: Date.now() + budget.timeoutMs,
					budget: {
						...budget,
						maxTotalTokens: this.options.frozenTokenBudget
							? TASK_TOKEN_TIERS[budget.tier]
							: multiAgentTokenLimit(
									budget.tier,
									this.options.legacyMultiAgentBudget ||
										(budget.tier === "standard" && this.options.candidateStandard90k),
								),
						...(budget.tier === "standard" &&
							(this.options.candidateStandard90k || this.options.minimumRepairReserve) && {
								minimumRepairReserve: true as const,
							}),
					},
					roleModels: this.roleModels,
					retrieval: this.retrieval(),
					scope: { projectId: task.projectId, workspaceId: initial.workspaceId },
					target,
					testHash: initial.testHash,
					policyHash: initial.policyHash,
					editFiles: [...request.editFiles],
					diagnose: request.diagnose ?? !this.options.remoteTest,
					...(this.remoteSettings() ? { remoteTest: this.remoteSettings() } : {}),
					maxDiagnosisRequests,
					sessions: {
						code: createRoleIdentity(sandbox.workspace, directory, "code"),
						test: createRoleIdentity(sandbox.workspace, directory, "test"),
					},
					revision: initial.patchHash,
					originalFiles: request.editFiles.map((path) => [path, original.get(path)!]),
					protectedWrites: [],
					iteration: 1,
					requests: { code: 0, test: 0 },
				},
				"initialized",
			);
		});
		this.checkpoint("initialized");
	}

	restore(taskId: string): void {
		if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(taskId)) throw new Error("MA1_TASK_ID_INVALID");
		this.taskId = taskId;
		const last = this.provider.delegationEvents(taskId).at(-1);
		if (!last) throw new Error("MA1_TASK_NOT_FOUND");
		const state = loadSuiteCheckpoint(this.sessionDirectory(), last.data as DelegationState);
		if (
			!state ||
			state.schemaVersion !== 1 ||
			!["prepare", "edit", "testing", "diagnose", "finalize", "completed", "paused"].includes(state.phase) ||
			state.scope?.projectId !== this.provider.scope.projectId ||
			digest(state.remoteTest ?? null) !== digest(this.remoteSettings() ?? null) ||
			!this.allowedEdits(state.editFiles) ||
			!state.retrieval ||
			digest(state.retrieval) !== digest(this.retrieval()) ||
			!Array.isArray(state.protectedWrites) ||
			!state.protectedWrites.every((path) => state.editFiles.includes(path)) ||
			!Object.hasOwn(TASK_TOKEN_TIERS, state.budget?.tier) ||
			!Number.isSafeInteger(state.deadline) ||
			(state.cancelledTests !== undefined &&
				(!Number.isSafeInteger(state.cancelledTests) ||
					state.cancelledTests < 0 ||
					state.cancelledTests > maximumTestRuns)) ||
			!Number.isInteger(state.iteration) ||
			!Number.isInteger(state.maxDiagnosisRequests) ||
			state.maxDiagnosisRequests < 1 ||
			state.maxDiagnosisRequests > state.budget.maxRequests ||
			state.iteration < 1 ||
			state.iteration > maximumTestRuns ||
			state.sessions?.code?.role !== "code" ||
			state.sessions?.test?.role !== "test" ||
			state.sessions.test.sessionId === state.sessions.code.sessionId
		)
			throw new Error("MA1_DELEGATION_STATE_INVALID");
		const parent = this.task();
		if (
			(state.phase === "completed" && parent.task.status !== "completed") ||
			(state.resumePhase &&
				(state.phase !== "paused" ||
					parent.task.status !== "paused" ||
					!["prepare", "edit", "testing", "diagnose", "finalize"].includes(state.resumePhase))) ||
			(!terminalPhases.has(state.phase) && parent.task.status !== "running")
		)
			throw new Error("MA1_PARENT_STATE_CONFLICT");
		this.state = state;
		if (state.preparation) {
			if (digest(this.hostPolicy) !== state.preparation.hostPolicy) throw Error("MA4_HOST_POLICY_CHANGED");
			if (state.preparation.suite) this.attachSuite();
		}
		this.roleModels =
			state.roleModels === undefined
				? selectRoleModels(this.options.provider)
				: restoreRoleModels(state.roleModels, this.options.provider.baseUrl);
		this.seq = last.seq;
	}

	async execute(): Promise<MultiLocalResult> {
		const legacy = this.state;
		if (
			!legacy.remoteTest &&
			legacy.phase === "paused" &&
			!legacy.operation &&
			legacy.cancelledTests === undefined &&
			legacy.report?.receipt.status === "execution_error" &&
			legacy.iteration < maximumTestRuns &&
			Date.now() < legacy.deadline &&
			(legacy.reason === "MA1_PYTEST_EXECUTION_ERROR" ||
				(legacy.reason === "MA1_CANCELLED" && legacy.resumePhase === "diagnose"))
		) {
			const interrupted = this.provider.delegationEvents(this.taskId).some((event) => {
				const state = event.data as DelegationState;
				return (
					event.source === "paused" &&
					state.reason === "MA1_CANCELLED" &&
					state.resumePhase === "diagnose" &&
					state.report?.operationId === legacy.report!.operationId
				);
			});
			if (interrupted)
				this.provider.transaction(() =>
					this.save({ ...legacy, resumePhase: "testing", cancelledTests: 1 }, "interrupted_test_recovered"),
				);
		}
		if (terminalPhases.has(this.state.phase) && !this.state.resumePhase) {
			if (this.state.phase === "paused" && this.task().task.status === "paused" && this.unconfirmedWrite())
				this.pause("MA1_INCOMPLETE_DELEGATION", true);
			return this.result();
		}
		const prior = this.storedBudget();
		const settings = this.state.budget;
		const { provider } = this.options;
		const { code, test, strict } = this.roleModels;
		const models =
			(this.state.diagnose || this.state.preparation) && code.modelId !== test.modelId ? [code, test] : [code];
		const upgrade = this.options.upgrade?.model;
		if (upgrade && this.state.preparation && !models.some((m) => m.modelId === upgrade.modelId)) models.push(upgrade);
		if (!prior && this.state.operation) throw new Error("MA1_LEDGER_MISSING");
		try {
			this.gateway = await startBudgetGateway({
				runId: this.taskId,
				multiAgentTokenBudget:
					settings.maxTotalTokens === multiAgentTokenLimit(settings.tier, true)
						? "legacy"
						: settings.maxTotalTokens === multiAgentTokenLimit(settings.tier),
				upstreamBaseUrl: this.roleModels.upstreamBaseUrl,
				upstreamApiKey: provider.apiKey,
				allowedModel: code.modelId,
				pricing: code.pricing,
				...(strict || settings.outputTokensByStage || (upgrade && this.state.preparation) ? { models } : {}),
				clientToken: this.hostToken,
				adminToken: randomUUID(),
				limits: prior?.limits ?? {
					tier: settings.tier,
					maxTotalTokens: settings.maxTotalTokens ?? LEGACY_TASK_TOKEN_TIERS[settings.tier],
					maxRequests: settings.maxRequests,
					maxOutputTokensPerRequest: settings.maxOutputTokensPerRequest,
					maxTotalCostUsd: settings.maxTotalCostUsd,
					minOutputTokensPerRequest: Math.min(128, settings.maxOutputTokensPerRequest),
					maxConcurrency: 1,
					maxRequestBytes: 96_000,
					requestTimeoutMs: Math.min(20_000, settings.timeoutMs),
				},
				runDeadlineAt: this.state.deadline,
				guardedClientRetry: true,
				...(settings.outputTokensByStage && {
					requestBudgetPolicy: (permit: string | undefined) => {
						const policy = permit && this.permitPolicies.get(permit);
						if (!policy) throw Error("GATEWAY_STAGE_POLICY_MISSING");
						return policy;
					},
				}),
				dispatchCheck: (permit) => (permit ? this.permits.get(permit) : undefined),
				persistence: {
					databasePath: this.provider.scope.databasePath,
					id: this.taskId,
					...(prior ? { mode: "resume" as const } : { mode: "create" as const, deadlineAt: this.state.deadline }),
				},
			});
		} catch (error) {
			if (!["GATEWAY_RUN_TIMEOUT", "GATEWAY_BUDGET_UNCERTAIN_USAGE"].includes(errorCode(error))) throw error;
			this.pause(errorCode(error), Boolean(this.state.operation));
			return this.result();
		}
		// Another owner may have advanced the state between our initial read and ledger acquisition.
		const latest = this.provider.delegationEvents(this.taskId).at(-1);
		if (latest?.seq !== this.seq) this.restore(this.taskId);
		if (terminalPhases.has(this.state.phase) && !this.state.resumePhase) return this.result();
		const deadline = AbortSignal.timeout(Math.max(0, this.gateway.deadlineAt! - Date.now()));
		this.deadline = this.options.signal ? AbortSignal.any([deadline, this.options.signal]) : deadline;
		try {
			if (prior && !removeRunContainers(this.taskId)) throw new Error("MA1_RECOVERY_CLEANUP_FAILED");
			if (this.state.operation && !this.resumableRemoteTest()) {
				this.pause("MA1_INCOMPLETE_DELEGATION", this.state.phase === "edit");
				return this.result();
			}
			if (this.state.resumePhase) {
				this.provider.transaction(() => {
					this.taskStatus("queued");
					this.taskStatus("running");
					this.save(
						{ ...this.state, phase: this.state.resumePhase!, resumePhase: undefined, reason: undefined },
						"resumed",
					);
				});
			}
			for (const task of this.provider.list()) {
				const last = this.provider.delegationEvents(task.taskId).at(-1)?.data as DelegationState | undefined;
				for (const path of last?.protectedWrites ?? []) this.excludedReads.add(path);
			}
			if (this.state.phase === "prepare") await this.prepare();
			if (!this.options.remoteTest)
				this.pytest = createTestExecution(
					this.sandbox(),
					this.options.pytest,
					this.state.preparation?.suite ? { suite: this.state.preparation.suite, taskId: this.taskId } : false,
				);
			await this.runGraph();
		} catch (error) {
			const code = errorCode(error);
			if (code === "MA2_TRANSPORT_UNAVAILABLE" && this.resumableRemoteTest() && Date.now() < this.state.deadline) {
				this.provider.transaction(() => {
					this.taskStatus("paused");
					this.save({ ...this.state, phase: "paused", resumePhase: "testing", reason: code }, "a2a_disconnected");
				});
				return this.result();
			}
			const reconcile = this.unconfirmedWrite();
			this.pause(reconcile && code === "MA1_CANCELLED" ? "MA1_INCOMPLETE_DELEGATION" : code, reconcile);
		}
		return this.result();
	}

	private attachSuite() {
		const suite = this.state.preparation!.suite!;
		if (!verifyFrozenSuite(suite, this.taskId, pytestFileVersions(this.options.sandbox, suite.policy), suite.policy))
			throw Error("MA4_FROZEN_SUITE_CHANGED");
		this.options.pytest = suite.policy;
		this.evidence = createTaskPytestEvidence(this.options.sandbox, suite.policy, () => true);
	}
	private async prepare() {
		const raw = this.options.pytest;
		const assertOriginal = () => {
			if (digest([...pytestFileVersions(this.sandbox(), raw)]) !== this.state.revision)
				throw Error("MA4_BASELINE_CHANGED");
		};
		assertOriginal();
		const { state, suite } = await prepareSuite({
			state: this.state.preparation!,
			testContext: this.state.testContext,
			taskId: this.taskId,
			goal: this.task().task.goal,
			policy: raw,
			sandbox: this.sandbox(),
			sourceFiles: this.state.editFiles,
			signal: this.deadline,
			assertOriginal,
			save: (preparation, event) => {
				this.save({ ...this.state, preparation, operation: undefined }, event);
				this.checkpoint(event);
			},
			ask: (prompt) => this.prompt("test", prompt, this.begin("test", verify)),
		});
		const target = suite.policy.tests[0]!;
		this.options.pytest = suite.policy;
		this.evidence = createTaskPytestEvidence(this.options.sandbox, suite.policy, () => true);
		const initial = this.evidence.source.current(target);
		assertOriginal();
		if (!initial) throw Error("MA4_BASELINE_CHANGED");
		this.provider.transaction(() => {
			const step = this.step(verify);
			this.provider.bindFrozenPytest(this.taskId, step.stepId, step.revision, target, initial.testHash);
			this.save(
				{
					...this.state,
					preparation: { ...state, generationUsed: this.state.requests.test },
					target,
					testHash: initial.testHash,
					policyHash: initial.policyHash,
					revision: initial.patchHash,
					operation: undefined,
					phase: suite.intent === "coverage" && suite.baseline.status === "passed" ? "testing" : "edit",
					route: {
						state: {
							failures: 0,
							target,
							failedVersions: [initial.patchHash],
							previousVersion: initial.patchHash,
							previous: {
								scope: suite.baseline.scope,
								complete: true,
								tests: suite.baseline.collection,
								failures: suite.baseline.failures,
							},
						},
					},
				},
				"suite_frozen",
			);
		});
		this.checkpoint("suite_frozen");
	}

	private async runGraph(): Promise<void> {
		type Phase = DelegationState["phase"];
		type ActivePhase = Exclude<Phase, "completed" | "paused">;
		// SQLite commits the operation, receipt and next phase together. The graph only carries the routing key.
		const schema = Annotation.Root({ phase: Annotation<Phase>() });
		const route = ({ phase }: typeof schema.State) => (phase === "paused" || phase === "completed" ? END : phase);
		const node = (expected: ActivePhase, execute: () => Promise<void> | void) => async () => {
			this.assertActive();
			if (this.state.phase !== expected || this.task().task.status !== "running")
				throw new Error("MA1_PARENT_STATE_CONFLICT");
			if (this.currentVersion().patchHash !== this.state.revision) throw new Error("MA1_STALE_WORKSPACE");
			await execute();
			return { phase: this.state.phase };
		};
		const graph = new StateGraph(schema)
			.addNode(
				"edit",
				node("edit", () => this.edit()),
			)
			.addNode(
				"testing",
				node("testing", () => this.test()),
			)
			.addNode(
				"diagnose",
				node("diagnose", () => this.diagnose()),
			)
			.addNode(
				"finalize",
				node("finalize", () => this.finalize()),
			)
			.addConditionalEdges(START, route, ["edit", "testing", "diagnose", "finalize", END])
			.addEdge("edit", "testing")
			.addConditionalEdges("testing", route, ["diagnose", "finalize", END])
			.addEdge("diagnose", "edit")
			.addEdge("finalize", END)
			.compile();
		await graph.invoke({ phase: this.state.phase }, { recursionLimit: maximumTestRuns * 3 + 3 });
	}

	async close(): Promise<void> {
		try {
			await this.gateway?.close();
		} finally {
			this.service.close();
		}
	}

	private async edit(): Promise<void> {
		const report = this.state.report;
		if (report) this.checkFeedback(report);
		if (this.state.preparation && this.state.route?.reason) {
			const model = this.state.route.modelId ? this.options.upgrade?.model : this.roleModels.code;
			if (!model || (this.state.route.modelId && model.modelId !== this.state.route.modelId))
				throw Error("MA5_MODEL_CONFIG_CHANGED");
			const budget = assessRepairBudget(
				this.gateway!.status(),
				this.state.deadline,
				model.pricing,
				this.options.pytest.timeoutMs ?? 30000,
				"beforeEdit",
			);
			if (!budget.allowed) throw Error("MA5_" + budget.reason.toUpperCase());
		}
		const suite = this.state.preparation?.suite;
		if (
			suite &&
			(maximumTestRuns - this.state.preparation!.runs < this.state.iteration ||
				90_000 - (this.state.preparation!.spentMs ?? 0) < 100)
		)
			throw Error("MA4_PYTEST_BUDGET");
		const operation = this.begin("code", repair);
		const result = await this.prompt(
			"code",
			JSON.stringify({
				goal: this.task().task.goal,
				workspaceRevision: this.state.revision,
				editFiles: this.state.editFiles,
				...(suite && { publicTests: suite.policy.tests, criteria: suite.criteria }),
				instruction: this.hostVerification("code")
					? "Inspect the allowed source and make all necessary edits. When the repair round is ready for pytest, call finish_repair alone. The host verifies and reports the result."
					: "Inspect the allowed source and make the necessary edit. End with a short summary.",
				...(report ? { failedTest: this.modelFeedback(report), diagnosis: this.state.diagnosis } : {}),
			}),
			operation,
		);
		this.assertActive();
		const revision = this.hostVerification("code")
			? this.verifiedRepairRevision(operation)
			: this.currentVersion().patchHash;
		if (revision === operation.workspaceRevision && !result) throw new Error("MA1_CODE_RESPONSE_MISSING");
		if (
			revision === operation.workspaceRevision ||
			!this.provider
				.getAttempts(this.taskId)
				.some(
					(attempt) =>
						attempt.parentToolCallId === operation.operationId &&
						attempt.toolName === "edit" &&
						attempt.state === "succeeded",
				)
		)
			throw new Error("MA1_PATCH_MISSING");
		this.save(
			{ ...this.state, phase: "testing", revision, operation: undefined, report: undefined, diagnosis: undefined },
			"edit_committed",
		);
		this.checkpoint("edit_committed");
	}

	private async test(): Promise<void> {
		const taskId = this.taskId;
		const operation = this.state.operation ?? this.begin("test", verify);
		const target = this.state.target;
		const expected = this.currentVersion();
		const prep = this.state.preparation;
		const availableMs = 90000 - (prep?.spentMs ?? 0);
		const started = performance.now();
		if (prep && availableMs < 100) throw Error("MA4_PYTEST_TIME_LIMIT");
		if (
			this.state.preparation &&
			this.state.iteration + (this.state.cancelledTests ?? 0) + this.state.preparation.runs > maximumTestRuns
		)
			throw Error("MA1_REPAIR_LIMIT");
		const attempt = this.attempt(operation, operation.operationId, "run_tests", target);
		const existing = this.provider.getAttempts(taskId).find((item) => item.attemptId === attempt.attemptId);
		if (!existing) this.provider.startAttempt(attempt);
		else if (!this.options.remoteTest || existing.state !== "started" || existing.inputDigest !== attempt.inputDigest)
			throw new Error("MA2_ATTEMPT_CONFLICT");

		const record = (report: TestReport) => {
			const receipt = report.receipt;
			if (
				receipt.target !== target ||
				!samePytestSnapshot(receipt, expected) ||
				!samePytestSnapshot(this.currentVersion(), expected) ||
				report.subtaskId !== operation.subtaskId ||
				report.sessionId !== operation.agent.sessionId ||
				report.operationId !== operation.operationId
			)
				throw new Error("MA1_RECEIPT_INVALID");
			const suite = this.state.preparation?.suite;
			if (
				suite &&
				(!report.comparison?.complete ||
					report.comparison.scope !== suite.baseline.scope ||
					digest([...report.comparison.tests].sort()) !== digest(suite.baseline.collection))
			)
				throw Error("MA4_FROZEN_COLLECTION_CHANGED");
			const passed = pytestPassed(receipt);
			const cancelled =
				!this.options.remoteTest && this.options.signal?.aborted && receipt.status === "execution_error";
			const cancelledTests = (this.state.cancelledTests ?? 0) + 1;
			const retry =
				cancelled && cancelledTests + this.state.iteration <= maximumTestRuns && Date.now() < this.state.deadline;
			this.provider.transaction(() => {
				this.provider.endAttempt(
					taskId,
					attempt.toolCallId,
					passed ? "succeeded" : "failed",
					digest(receipt),
					Date.now(),
				);
				this.service.addEvidence({
					taskId,
					stepId: attempt.stepId,
					toolCallId: attempt.toolCallId,
					attemptId: attempt.attemptId,
					kind: "sandbox_pytest",
					sourceRef: `tool:${attempt.toolCallId}`,
					pytest: receipt,
					outcome: passed ? "succeeded" : "failed",
					confidenceClass: passed ? "validated" : "observed",
					digestSource: JSON.stringify(receipt),
					resultDigest: receipt.patchHash,
				});
				if (cancelled || report.preexistingOnly) this.taskStatus("paused");
				this.save(
					{
						...this.state,
						phase: cancelled || report.preexistingOnly ? "paused" : passed ? "finalize" : "diagnose",
						...(report.preexistingOnly && { reason: "MA5_PREEXISTING_FAILURES" }),
						...(cancelled
							? {
									cancelledTests,
									resumePhase: retry ? ("testing" as const) : undefined,
									reason: retry
										? "MA1_CANCELLED"
										: Date.now() >= this.state.deadline
											? "GATEWAY_RUN_TIMEOUT"
											: "MA1_REPAIR_LIMIT",
								}
							: {}),
						report,
						...(prep && {
							preparation: { ...prep, spentMs: (prep.spentMs ?? 0) + Math.ceil(performance.now() - started) },
						}),
						operation: undefined,
						remoteTestTaskId: undefined,
					},
					"pytest_receipt",
				);
			});
			this.checkpoint("pytest_receipt");
		};

		if (!this.options.remoteTest) {
			await this.pytest!.run(
				operation,
				operation.agent.sessionId,
				target,
				expected,
				prep ? AbortSignal.any([this.deadline!, AbortSignal.timeout(availableMs)]) : this.deadline,
				record,
			);
			return;
		}
		if (!existing) this.checkpoint("a2a_intent_saved");
		const { executeRemoteTest } = await import("../multi-a2a/client.ts");
		const result = await executeRemoteTest(
			this.options.remoteTest,
			this.provider.scope.databasePath,
			testIntent(operation, expected, target, prep?.suite),
			prep ? AbortSignal.any([this.deadline!, AbortSignal.timeout(availableMs)]) : this.deadline!,
			this.state.remoteTestTaskId,
			(id) => {
				this.save({ ...this.state, remoteTestTaskId: id }, "a2a_task_mapped");
				this.checkpoint("a2a_task_mapped");
			},
			this.options.a2aFetch,
		);
		this.assertActive();
		if (
			prep?.suite &&
			(!result.suiteArtifact || digest(result.suiteArtifact) !== digest(remoteSuiteArtifact(prep.suite)))
		)
			throw Error("MA6_SUITE_ARTIFACT_INVALID");
		record({
			...result.report,
			output: "",
			remoteA2ATaskId: result.remoteA2ATaskId,
			...(result.diagnosis ? { remoteDiagnosis: result.diagnosis } : {}),
		});
	}

	private async diagnose(): Promise<void> {
		const report = this.state.report;
		if (!report || report.workspaceRevision !== this.state.revision) throw new Error("MA1_STALE_REPORT");
		if (report.receipt.status !== "failed") throw new Error(`MA1_PYTEST_${report.receipt.status.toUpperCase()}`);
		if (
			this.state.iteration + (this.state.cancelledTests ?? 0) + (this.state.preparation?.runs ?? 0) >=
			maximumTestRuns
		)
			throw new Error("MA1_REPAIR_LIMIT");
		this.checkFeedback(report);
		const preparation = this.state.preparation;
		if (preparation) {
			const verificationMs = preparation.suite!.policy.timeoutMs ?? 30000;
			if (90000 - (preparation.spentMs ?? 0) < verificationMs) throw Error("MA4_PYTEST_TIME_LIMIT");
			const model = this.state.route?.modelId ? this.options.upgrade?.model : this.roleModels.code;
			if (!model) throw Error("MA5_MODEL_CONFIG_CHANGED");
			const budget = assessRepairBudget(
				this.gateway!.status(),
				this.state.deadline,
				model.pricing,
				verificationMs,
				"beforeEdit",
			);
			if (!budget.allowed) throw Error("MA5_" + budget.reason.toUpperCase());
		}
		if (!this.state.diagnosis) {
			const diagnosis = this.state.diagnose
				? parseDiagnosis(
						await this.prompt(
							"test",
							JSON.stringify({
								goal: this.task().task.goal,
								evidence: this.modelFeedback(report),
								...(this.state.testContext &&
									this.state.preparation?.suite && {
										criteria: this.state.preparation.suite.criteria,
										criteriaVersion: this.state.preparation.suite.criteriaVersion,
										suiteId: this.state.preparation.suite.suiteId,
									}),
								files: this.state.editFiles,
								instruction:
									'Return only JSON containing cause ("implementation", "test-environment", "unknown"), recommendation ("inspect-implementation", "review-contract", "check-fixture"), and file (approved path or null).',
							}),
							this.begin("test", verify),
						),
						this.state.editFiles,
					)
				: (report.remoteDiagnosis ?? {
						cause: "unknown" as const,
						recommendation: "inspect-implementation" as const,
						file: null,
					});
			this.checkFeedback(report);
			this.save({ ...this.state, diagnosis, operation: undefined }, "diagnosis_delivered");
			this.checkpoint("diagnosis_delivered");
		}
		if (preparation) await this.routeRepair(report);
		else this.save({ ...this.state, phase: "edit", iteration: this.state.iteration + 1 }, "repair_ready");
	}

	private checkFeedback(report: TestReport) {
		const attempt = this.provider.getAttempts(this.taskId).find((item) => item.toolCallId === report.operationId);
		assertFailedFeedback(report, this.currentVersion(), this.state.target, attempt);
	}

	private modelFeedback(report: TestReport) {
		return {
			receipt: report.receipt,
			approvedTarget: report.approvedTarget,
			executedTarget: report.executedTarget,
			operationId: report.operationId,
			workspaceRevision: report.workspaceRevision,
			failureKind: report.failureKind,
			...(!this.options.remoteTest &&
				report.diagnostic && { diagnostic: report.diagnostic, diagnosticIsUntrusted: true }),
		};
	}

	private async routeRepair(report: TestReport) {
		const route = this.state.route!,
			suite = this.state.preparation!.suite!;
		const remainingRuns =
			maximumTestRuns - this.state.preparation!.runs - this.state.iteration - (this.state.cancelledTests ?? 0);
		const decision = assessPytest(
			route.state,
			{
				remainingMs: 90000 - (this.state.preparation!.spentMs ?? 0),
				verificationMs: suite.policy.timeoutMs ?? 30000,
				status: report.receipt.status,
				comparison: report.comparison,
				remainingRuns,
				canRunAgain: remainingRuns > 0,
			},
			report.workspaceRevision,
			this.state.target,
			true,
		);
		if (decision.reason === "pytest_limit") throw Error("MA4_PYTEST_TIME_LIMIT");
		const current = this.roleModels.code,
			upgrade = this.options.upgrade;
		const eligible = decision.eligible && !route.declined && !route.modelId && !!upgrade;
		const model = eligible || route.modelId ? upgrade?.model : current;
		if (!model || (route.modelId && model.modelId !== route.modelId)) throw Error("MA5_MODEL_CONFIG_CHANGED");
		const check = () => {
			const budget = assessRepairBudget(
				this.gateway!.status(),
				this.state.deadline,
				model.pricing,
				suite.policy.timeoutMs ?? 30000,
				"beforeEdit",
			);
			if (!budget.allowed) throw Error("MA5_" + budget.reason.toUpperCase());
		};
		check();
		const approved = eligible && (await upgrade!.confirm(decision.reason));
		this.checkFeedback(report);
		this.assertActive();
		check();
		this.save(
			{
				...this.state,
				phase: "edit",
				iteration: this.state.iteration + 1,
				route: {
					state: decision.state,
					reason: decision.reason,
					modelId: approved ? model.modelId : route.modelId,
					declined: route.declined || (eligible && !approved),
				},
			},
			"route_checked",
		);
	}

	private finalize(): void {
		const report = this.state.report;
		const files = pytestFileVersions(this.options.sandbox, this.options.pytest);
		const completedFiles = this.modifiedFiles(files);
		if (
			!report ||
			!samePytestSnapshot(this.evidence.snapshot(this.state.target, files), report.receipt) ||
			report.workspaceRevision !== this.state.revision ||
			(!completedFiles.length && this.state.preparation?.intent !== "coverage")
		)
			throw new Error("MA1_STALE_REPORT");
		this.provider.transaction(() => {
			this.service.addEvidence({
				taskId: this.taskId,
				stepId: this.step(repair).stepId,
				kind: "ma1_verified_patch",
				sourceRef: report.operationId,
				outcome: "succeeded",
				confidenceClass: "validated",
				digestSource: report.workspaceRevision,
			});
			this.stepStatus(repair, "verifying");
			this.stepStatus(verify, "verifying");
			this.stepStatus(verify, "completed");
			this.stepStatus(repair, "completed");
			this.taskStatus("verifying");
			this.taskStatus("completed");
			this.save({ ...this.state, completedFiles, phase: "completed" }, "completed");
		});
	}

	private hostVerification(role: AgentRole): boolean {
		return role === "code" && !!this.state.preparation?.suite && !this.options.remoteTest;
	}

	private verifiedRepairRevision(operation: DelegatedTask): string {
		const revision = this.currentVersion().patchHash;
		const attempts = this.provider
			.getAttempts(this.taskId)
			.filter((attempt) => attempt.parentToolCallId === operation.operationId && attempt.toolName === "edit");
		if (
			attempts.some(
				(attempt) =>
					attempt.sessionId !== operation.agent.sessionId ||
					attempt.stepId !== operation.subtaskId ||
					!["succeeded", "failed"].includes(attempt.state) ||
					attempt.endedAt === undefined ||
					!attempt.resultDigest,
			)
		)
			throw Error("MA51_EDIT_UNCERTAIN");
		const lastWrite = attempts
			.filter((attempt) => attempt.state === "succeeded")
			.sort((a, b) => b.endedAt! - a.endedAt! || b.startedAt - a.startedAt)[0];
		if (!lastWrite || revision === operation.workspaceRevision) throw Error("MA1_PATCH_MISSING");
		if (revision !== lastWrite.resultDigest) throw Error("MA51_EDIT_STALE");
		return revision;
	}

	private async prompt(role: AgentRole, prompt: string, operation: DelegatedTask): Promise<string> {
		const gateway = this.gateway!;
		const prior = gateway.status();
		let diagnosisLimitReached = false;
		let invalidToolArguments = false;
		let repairHandoff: { id: string; revision: string; sequence: number } | undefined;
		const hostVerification = this.hostVerification(role);
		let expectedWriteRevision = operation.workspaceRevision;
		const targets = this.state.budget.outputTokensByStage;
		const stage =
			role === "code"
				? "edit"
				: this.state.phase !== "prepare"
					? "diagnosis"
					: (this.state.preparation?.attempt ?? 1) > 1
						? "revision"
						: "generation";
		const lastTruncation = () => {
			if (invalidToolArguments) return "MA1_OUTPUT_TOOL_INCOMPLETE";
			const outcome = gateway.status().requestOutcomes.at(-1);
			if (!targets || !outcome || outcome.requestSequence <= prior.requestAttempts) return;
			if (outcome.modelStopReason === "length")
				return truncatedOutput(outcome, outcome.reservationDiagnostics.stage ?? stage);
		};
		const check = this.options.beforeUpstream;
		const expectedAgent = { ...operation.agent };
		const session = await openRole({
			beforeUpstream:
				check &&
				((observation) => {
					const result: unknown = check({
						...observation,
						taskId: this.taskId,
						phase: this.state.phase,
						stage: observation.policy?.stage ?? stage,
						testContextEnabled: this.state.testContext === true,
						budget: structuredClone(this.state.budget),
					});
					if (result && typeof (result as PromiseLike<unknown>).then === "function") {
						void Promise.resolve(result).catch(() => {});
						throw Error("MA4_DISPATCH_CHECK_MUST_BE_SYNCHRONOUS");
					}
				}),
			identity: operation.agent,
			directory: this.sessionDirectory(),
			agentDir: this.options.agentDir,
			sandbox: this.sandbox(),
			reads: [
				...this.options.pytest.files,
				...(role === "test" &&
				this.state.testContext &&
				stage === "revision" &&
				this.state.preparation?.revisionDraft
					? [this.state.preparation.revisionDraft.path]
					: []),
			],
			...(role === "test" &&
				this.state.testContext && {
					testContext: {
						stage: stage as "generation" | "revision" | "diagnosis",
						sourceFiles: this.state.editFiles,
						prompt,
						draftHash: stage === "revision" ? this.state.preparation?.revisionDraft?.replyHash : undefined,
					},
					checkTestSources: () => {
						if (this.state.phase === "prepare") {
							if (digest([...pytestFileVersions(this.sandbox(), this.options.pytest)]) !== this.state.revision)
								throw Error("MA4_BASELINE_CHANGED");
							const draft = this.state.preparation?.revisionDraft;
							if (
								draft &&
								testDraftHash(readSnapshotFile(this.options.sandbox.workspace, draft.path).toString("utf8")) !==
									draft.replyHash
							)
								throw Error("MA4_CONTEXT_DRAFT_CHANGED");
						} else if (this.currentVersion().patchHash !== this.state.revision) throw Error("MA1_STALE_REPORT");
					},
				}),
			...(this.state.phase === "prepare" && { testPhase: "generate" as const }),
			protectedPaths: this.state.preparation
				? this.options.pytest.files.filter((p) => !this.state.editFiles.includes(p))
				: undefined,
			edits: this.state.editFiles,
			task: () => this.taskSummary(role),
			gateway,
			hostToken: this.hostToken,
			modelId:
				role === "code" && this.state.route?.modelId ? this.state.route.modelId : this.roleModels[role].modelId,
			capabilities:
				role === "code" && this.state.route?.modelId
					? this.options.upgrade?.model
					: this.roleModels.strict
						? this.roleModels[role]
						: undefined,
			...(targets && {
				permitPolicies: this.permitPolicies,
				onInvalidToolArguments: () => {
					invalidToolArguments = true;
				},
				outputPolicy: (postEdit: boolean) =>
					stageOutputPolicy(
						postEdit && role === "code" && !hostVerification ? "final" : stage,
						targets,
						gateway.status(),
						this.state.route?.modelId && this.options.upgrade ? this.options.upgrade.model : this.roleModels.code,
						stage === "edit" || stage === "diagnosis" || this.state.preparation?.intent !== "coverage",
						!this.state.budget.minimumRepairReserve &&
							this.state.budget.maxTotalTokens === multiAgentTokenLimit(this.state.budget.tier, true),
					),
			}),
			...(hostVerification && {
				finishRepair: (id: string) => {
					this.assertActive();
					const after = gateway.status();
					const outcome = after.requestOutcomes.at(-1);
					if (
						invalidToolArguments ||
						after.requestsRejected !== prior.requestsRejected ||
						!outcome ||
						outcome.requestSequence <= prior.requestAttempts ||
						!outcome.doneSeen ||
						!outcome.usageSeen ||
						outcome.modelStopReason !== "tool_calls"
					)
						throw Error("MA51_HANDOFF_UNVERIFIED");
					repairHandoff = {
						id,
						revision: this.verifiedRepairRevision(operation),
						sequence: outcome.requestSequence,
					};
				},
			}),
			permits: this.permits,
			assertActive: () => {
				this.assertActive();
				const activeAgent = this.state.sessions[role];
				if (
					this.gateway !== gateway ||
					gateway.runId !== this.taskId ||
					activeAgent.role !== expectedAgent.role ||
					activeAgent.sessionId !== expectedAgent.sessionId ||
					activeAgent.sessionFile !== expectedAgent.sessionFile
				) {
					throw Error("MA1_GATEWAY_ROLE_BINDING_CHANGED");
				}
			},
			assertBudget: () => {
				this.assertActive();
				const truncation = lastTruncation();
				if (truncation) throw Error(truncation);
				const requests = this.requestsAfter(role, prior.requestsStarted);
				if (
					role === "test" &&
					requests.test >=
						(this.state.phase === "prepare"
							? this.state.preparation!.generationLimit
							: this.state.maxDiagnosisRequests + (this.state.preparation?.generationUsed ?? 0))
				) {
					diagnosisLimitReached = true;
					throw new Error("MA1_DIAGNOSIS_REQUEST_LIMIT");
				}
			},
			canRead: (path) => !this.excludedReads.has(path),
			startWrite: (id, data) => {
				this.assertActive();
				if (this.state.preparation?.suite) {
					const current = this.currentVersion().patchHash;
					if (hostVerification && current !== expectedWriteRevision) throw Error("MA51_EDIT_STALE");
				}
				const attempt = this.attempt(operation, id, "edit", data);
				if (
					this.provider
						.getAttempts(this.taskId)
						.some((previous) => previous.toolCallId === id || previous.idempotencyKey === attempt.idempotencyKey)
				)
					return false;
				const path = (data as { path: string }).path;
				this.provider.transaction(() => {
					this.provider.startAttempt(attempt);
					// A generated patch can persist material that was authorized when the model created it.
					// The Sandbox receipt stays usable. A later model cannot read those bytes without provenance.
					if (
						(this.state.retrieval.memory || this.state.retrieval.knowledge) &&
						!this.state.protectedWrites.includes(path)
					) {
						this.save(
							{ ...this.state, protectedWrites: [...this.state.protectedWrites, path] },
							"write_source_guard",
						);
						this.excludedReads.add(path);
					}
				});
				return true;
			},
			finishWrite: (id, ok) => {
				const attempt = this.provider.endAttempt(
					this.taskId,
					id,
					ok ? "succeeded" : "failed",
					this.currentVersion().patchHash,
					Date.now(),
				);
				if (ok && attempt) {
					expectedWriteRevision = attempt.resultDigest!;
					this.checkpoint("write_returned");
				}
			},
			onTool: (name, denied) => this.options.onTool?.(role, name, denied),
		});
		const abort = () => {
			void session.abort();
		};
		this.deadline!.addEventListener("abort", abort, { once: true });
		try {
			this.assertActive();
			await session.prompt(prompt, { expandPromptTemplates: false });
			const truncation = lastTruncation();
			if (truncation) throw Error(truncation);
			if (diagnosisLimitReached) throw new Error("MA1_DIAGNOSIS_REQUEST_LIMIT");
			const last = session.messages.findLast((message) => message.role === "assistant");
			const after = gateway.status();
			const finalDispatch = after.requestOutcomes.at(-1);
			if (
				finalDispatch &&
				finalDispatch.requestSequence > prior.requestAttempts &&
				finalDispatch.outcome === "GATEWAY_DISPATCH_AUTHORIZATION_CHANGED"
			)
				throw Error(finalDispatch.outcome);
			if (after.requestsRejected > prior.requestsRejected) {
				const denial = after.lastError ?? after.denials.at(-1)?.code;
				if (denial) throw new Error(denial);
			}
			if (this.deadline?.aborted) this.assertActive();
			if (repairHandoff) {
				const tail = session.messages.at(-1);
				if (
					last?.stopReason !== "toolUse" ||
					tail?.role !== "toolResult" ||
					tail.toolName !== FINISH_REPAIR ||
					tail.toolCallId !== repairHandoff.id ||
					tail.isError ||
					after.requestOutcomes.at(-1)?.requestSequence !== repairHandoff.sequence ||
					this.verifiedRepairRevision(operation) !== repairHandoff.revision
				)
					throw Error("MA51_HANDOFF_UNVERIFIED");
				return "";
			}
			if (!last || last.stopReason !== "stop") throw new Error("MA1_ROLE_RESPONSE_INCOMPLETE");
			if (hostVerification) {
				const outcome = after.requestOutcomes.at(-1);
				if (
					!outcome ||
					outcome.requestSequence <= prior.requestAttempts ||
					outcome.modelStopReason !== "stop" ||
					!outcome.doneSeen ||
					!outcome.usageSeen ||
					outcome.modelRequestedTools ||
					last.content.some((block) => block.type === "toolCall")
				)
					throw Error("MA51_STOP_UNVERIFIED");
			}
			const text = last.content
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("");
			if (targets && role === "test" && incompleteJson(text)) throw Error("MA1_OUTPUT_JSON_INCOMPLETE");
			return text;
		} finally {
			this.deadline!.removeEventListener("abort", abort);
			await closeRole(session);
			if (this.state.operation)
				this.save({ ...this.state, requests: this.requestsAfter(role, prior.requestsStarted) }, "role_accounted");
		}
	}

	private begin(role: AgentRole, stepId: string): DelegatedTask {
		if (this.state.operation) throw new Error("MA1_OPERATION_ALREADY_STARTED");
		const identity = [this.taskId, this.state.iteration, this.state.phase, this.state.revision];
		if (this.state.phase === "prepare") identity.push(this.state.preparation!.attempt);
		if (role === "test" && this.state.phase === "testing" && this.state.cancelledTests)
			identity.push("retest", this.state.cancelledTests);
		const operationId = digest(identity);
		const operation: DelegatedTask = {
			schemaVersion: 1,
			parentTaskId: this.taskId,
			subtaskId: this.step(stepId).stepId,
			operationId,
			attemptId: digest([operationId, "attempt"]),
			agent: this.state.sessions[role],
			workspaceRevision: this.state.revision,
			scope: this.state.scope,
			allowedTools: allowedRoleTools(
				role,
				this.options.sandbox,
				this.hostVerification(role),
				roleCanPageKnowledge(role, this.options.sandbox, this.options.agentDir),
			),
			budgetAllocation: "parent",
			deadline: this.state.deadline,
		};
		this.save({ ...this.state, operation }, `${this.state.phase}_assigned`);
		return operation;
	}

	private attempt(operation: DelegatedTask, id: string, tool: "edit" | "run_tests", input: unknown): TaskAttempt {
		return {
			attemptId: tool === "run_tests" ? operation.attemptId : digest([operation.operationId, id]),
			taskId: this.taskId,
			stepId: operation.subtaskId,
			sessionId: operation.agent.sessionId,
			toolCallId: id,
			parentToolCallId: operation.operationId,
			toolName: tool,
			state: "started",
			riskClass: tool === "edit" ? "mutating" : "read_only",
			idempotencyKey: digest([operation.operationId, input]),
			inputDigest: digest(input),
			startedAt: Date.now(),
		};
	}

	private allowedEdits(paths: string[]): boolean {
		const policy = this.options.pytest;
		return (
			Array.isArray(paths) &&
			paths.length > 0 &&
			paths.length <= 12 &&
			new Set(paths).size === paths.length &&
			paths.every(
				(path) =>
					typeof path === "string" &&
					path.length <= 128 &&
					policy.files.includes(path) &&
					!policy.tests.some((target) => target.split("::")[0] === path),
			)
		);
	}

	private currentVersion() {
		const suite = this.state.preparation?.suite;
		if (
			suite &&
			!verifyFrozenSuite(
				suite,
				this.taskId,
				pytestFileVersions(this.sandbox(), this.options.pytest),
				this.options.pytest,
			)
		)
			throw Error("MA4_FROZEN_SUITE_CHANGED");
		const current = this.evidence.source.current(this.state.target);
		if (
			!current ||
			current.workspaceId !== this.state.scope.workspaceId ||
			current.testHash !== this.state.testHash ||
			current.policyHash !== this.state.policyHash
		)
			throw new Error("MA1_WORKSPACE_POLICY_CHANGED");
		return current;
	}

	private assertActive() {
		if (Date.now() >= this.state.deadline) throw new Error("GATEWAY_RUN_TIMEOUT");
		if (this.options.signal?.aborted) throw new Error("MA1_CANCELLED");
		if (this.deadline?.aborted) throw new Error("GATEWAY_RUN_TIMEOUT");
	}

	private unconfirmedWrite(): boolean {
		const operation = this.state.operation;
		return (
			operation?.agent.role === "code" &&
			this.provider
				.getAttempts(this.taskId)
				.some(
					(attempt) =>
						attempt.parentToolCallId === operation.operationId &&
						attempt.toolName === "edit" &&
						["started", "succeeded", "needs_reconciliation"].includes(attempt.state),
				)
		);
	}

	private pause(reason: string, reconcile: boolean): void {
		this.provider.transaction(() => {
			if (this.state.operation) this.provider.markOpenAttemptsForReconciliation(Date.now(), this.taskId);
			if (this.task().task.status === "running" || (reconcile && this.task().task.status === "paused"))
				this.taskStatus(reconcile ? "needs_reconciliation" : "paused");
			const phase = this.state.phase;
			const resumePhase =
				reason === "MA1_CANCELLED" && !this.state.operation && phase !== "paused" && phase !== "completed"
					? phase
					: undefined;
			this.save({ ...this.state, phase: "paused", reason, resumePhase }, "paused");
		});
	}

	private save(state: DelegationState, event: string) {
		this.seq = this.provider.appendDelegation(
			this.taskId,
			this.seq,
			event,
			saveSuiteCheckpoint(this.sessionDirectory(), state),
		);
		this.state = state;
	}

	private task() {
		return this.service.get(this.taskId)!;
	}
	private sandbox(): SandboxConfig {
		return { ...this.options.sandbox, containerOwner: this.taskId };
	}
	private remoteSettings(): DelegationState["remoteTest"] {
		const connection = this.options.remoteTest;
		return connection ? { origin: connection.origin, principalId: connection.principalId } : undefined;
	}
	private resumableRemoteTest(): boolean {
		return (
			!!this.state.remoteTest &&
			this.state.operation?.agent.role === "test" &&
			(this.state.phase === "testing" || (this.state.phase === "paused" && this.state.resumePhase === "testing"))
		);
	}
	private retrieval() {
		return {
			memory: this.options.sandbox.readonlyModuleTools === true,
			knowledge: this.options.sandbox.readonlyKnowledgeTools === true,
		};
	}
	private sessionDirectory() {
		return join(this.provider.scope.dataDir, "ma1", this.taskId);
	}
	private storedBudget() {
		return storedBudget({ databasePath: this.provider.scope.databasePath, id: this.taskId });
	}
	private checkpoint(name: string) {
		this.options.onCheckpoint?.(name, this.taskId);
	}

	private taskStatus(status: Parameters<TaskService["transitionTask"]>[2]) {
		this.service.transitionTask(this.taskId, this.task().task.revision, status, source);
	}

	private stepStatus(id: string, status: Parameters<TaskService["transitionStep"]>[3]) {
		const step = this.step(id);
		this.service.transitionStep(this.taskId, step.stepId, step.revision, status, source);
	}

	private step(id: string) {
		return this.task().steps[id === repair ? 0 : 1]!;
	}

	private taskSummary(role: AgentRole): ScopedTaskSummary | null {
		if (role !== "code") return null;
		const { task } = this.task();
		return {
			taskId: task.taskId,
			goal: task.goal,
			projectId: task.projectId,
			status: task.status,
			sessionId: this.state.sessions.code.sessionId,
			branchLeafId: null,
			revision: task.revision,
			planRevision: task.planRevision,
			reconciliationCount: 0,
			observedAt: task.updatedAt,
			steps: [this.step(repair)],
		};
	}

	private requestsAfter(role: AgentRole, before: number) {
		return {
			...this.state.requests,
			[role]: this.state.requests[role] + this.gateway!.status().requestsStarted - before,
		};
	}

	private modifiedFiles(live: ReadonlyMap<string, string>): string[] {
		return this.state.originalFiles.filter(([path, hash]) => live.get(path) !== hash).map(([path]) => path);
	}

	private result(): MultiLocalResult {
		const { report, ...state } = this.state;
		const safeReport = report ? publicReport(report) : undefined;
		let modifiedFiles: string[] | undefined;
		if (this.state.phase === "completed") modifiedFiles = this.state.completedFiles;
		if (!modifiedFiles) {
			try {
				const live = pytestFileVersions(this.options.sandbox, this.options.pytest);
				if (
					this.state.phase !== "completed" ||
					(report && samePytestSnapshot(this.evidence.snapshot(this.state.target, live), report.receipt))
				)
					modifiedFiles = this.modifiedFiles(live);
			} catch {
				// An old checkpoint without a matching workspace cannot establish the historical file list.
			}
		}
		return {
			task: this.task(),
			state: { ...state, report: safeReport },
			budget: this.gateway?.status() ?? this.storedBudget(),
			modifiedFiles: modifiedFiles ?? [],
			modifiedFilesKnown: modifiedFiles !== undefined,
		};
	}
}

function publicReport({ output: _localOnly, ...report }: TestReport) {
	return report;
}

function errorCode(error: unknown): string {
	if (error instanceof Error && error.message === "MA51_STOP_UNVERIFIED") return error.message;
	if (
		error instanceof Error &&
		/^MA4_(?:DRAFT_SCHEMA|DRAFT_FORMAT|EXISTING_COVERAGE_INVALID) \$[a-zA-Z0-9.[\]]*(?:: [a-zA-Z0-9_ ]+)?$/u.test(
			error.message,
		)
	)
		return error.message;
	if (error instanceof Error && /^(?:MA[12456]|GATEWAY)_[A-Z0-9_]+$/u.test(error.message)) return error.message;
	return "MA1_EXECUTION_FAILED";
}
