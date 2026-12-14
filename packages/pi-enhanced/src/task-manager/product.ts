import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { createProjectScope } from "../memory/project-scope.ts";
import { type FrozenTestSuite, verifyFrozenSuite } from "../multi-local/frozen-suite.ts";
import { loadRoleModelOverrides, selectRoleModels } from "../multi-local/model-config.ts";
import { stageOutputPolicy } from "../multi-local/output-budget.ts";
import { digest, type TestReport } from "../multi-local/protocol.ts";
import { closeRole, createRoleIdentity, openRole } from "../multi-local/roles.ts";
import { loadSuiteData, saveSuiteData } from "../multi-local/suite-checkpoint.ts";
import { planSuite, prepareSuite, type SuitePreparation } from "../multi-local/suite-preparation.ts";
import { createTestExecution } from "../multi-local/test-execution.ts";
import { contractReviewPrompt, parseContractReview } from "../multi-local/test-generation.ts";
import { discoverTestSource, isMultiAgentPytestPolicy } from "../multi-local/test-source.ts";
import { removeRunContainers } from "../sandbox/cleanup.ts";
import { assertSandboxWorkspaceIdentity, loadSandboxConfig } from "../sandbox/config.ts";
import { isPytestSupportFile, MAX_PYTEST_RUNS, pytestFileVersions } from "../sandbox/pytest.ts";
import { allowedPath, readSnapshotFile } from "../sandbox/snapshot-file.ts";
import {
	createTaskPytestEvidence,
	registerLivePytestSource,
	type TaskPytestSource,
	taskPytestSource,
} from "../sandbox/task-evidence.ts";
import {
	type GatewayDispatchCheck,
	type GatewayRequestBudgetPolicy,
	isHardBudgetStop,
	startBudgetGateway,
} from "../shared/budget-gateway.ts";
import { loadTaskBudget } from "../shared/config.ts";
import {
	FLASH_HIGH_DEFAULTS,
	MULTI_AGENT_OUTPUT_TOKENS,
	MULTI_AGENT_REQUEST_LIMITS,
	multiAgentTokenLimit,
	TASK_TOKEN_TIERS,
} from "../shared/task-budget.ts";
import { loadTaskManagerConfig } from "./config.ts";
import type { TaskStep } from "./contracts.ts";
import { createTaskManagerExtension } from "./extension.ts";
import { createTaskStorageScope, TaskProvider } from "./provider.ts";
import { createCheckpoint, workspaceFingerprint } from "./recovery.ts";
import { digestToolInput, type TaskRuntime } from "./runtime.ts";
import { TaskService } from "./service.ts";
import { ownsModelPlan } from "./v2.ts";
import { announcePlan, hasUnfrozenPreparation, taskView } from "./view.ts";

const newFilePlaceholder = "# Implement here\n";
const paths = z.array(z.string().min(1).max(180)).max(128);
const requestSchema = z.strictObject({
	goal: z.string().trim().min(1).max(4000),
	files: paths,
	editFiles: paths.min(1),
	newFiles: paths.optional(),
	intent: z.enum(["bug", "feature", "coverage"]).optional(),
	targets: z.array(z.string().max(240)).max(16).optional(),
	resume: z.string().uuid().optional(),
});
export function parseProductRequest(text: string) {
	if (Buffer.byteLength(text) > 16384) throw Error("TASK_INPUT_TOO_LARGE");
	return requestSchema.parse(JSON.parse(text));
}
export interface ProductTaskOptions {
	callerBranch?: readonly string[];
	origin?: { projectId: string; session: string; anchor: string | null };
	authorize?: () => boolean;
	onProgress?: (message: string) => void;
	cwd: string;
	agentDir: string;
	trusted: boolean;
	goal: string;
	files: string[];
	editFiles: string[];
	newFiles?: string[];
	image: string;
	sandboxImage?: string;
	intent?: "bug" | "feature" | "coverage";
	targets?: string[];
	provider: { baseUrl: string; apiKey: string };
	signal?: AbortSignal;
	resume?: string;
}

export function productSettings(agentDir: string, cwd: string, baseUrl: string) {
	const models = selectRoleModels(
		{ baseUrl, modelId: "deepseek-flash", pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 } },
		loadRoleModelOverrides(agentDir),
	);
	const host = { agentDir, cwd, projectTrusted: false };
	const { multiAgentTokenBudget: shared, modelProfile } = loadTaskManagerConfig(host).config;
	const settings = loadTaskBudget(host, modelProfile ? FLASH_HIGH_DEFAULTS : undefined);
	if (
		modelProfile &&
		(settings.tier !== "premium" ||
			!shared ||
			[models.code, models.test].some(
				(m) =>
					m.modelId !== "deepseek-flash" ||
					m.pricing.inputUsdPerMillion < 0.3 ||
					m.pricing.outputUsdPerMillion < 1.2,
			))
	)
		throw Error("TASK_FLASH_PROFILE_INVALID");
	// Bind the opt-in limit to CLI approval and checkpoint authority. Keep old approvals unchanged.
	const budget = {
		...settings,
		...(shared && { maxTotalTokens: multiAgentTokenLimit(settings.tier, modelProfile) }),
		...(modelProfile && {
			modelProfile,
			requestTimeoutMs: Math.min(120_000, settings.timeoutMs),
			outputTokensByStage: { ...MULTI_AGENT_OUTPUT_TOKENS, final: 4096 },
		}),
	};
	return { models, budget };
}
function productSandbox(workspace: string, taskId: string, image?: string) {
	return loadSandboxConfig(
		{
			PI_ENHANCED_SANDBOX_ENABLED: "1",
			PI_ENHANCED_SANDBOX_TRUSTED: "1",
			PI_ENHANCED_SANDBOX_RUN_ROOT: tmpdir(),
			PI_ENHANCED_SANDBOX_WORKSPACE: workspace,
			PI_ENHANCED_SANDBOX_CONTAINER_OWNER: taskId,
			PI_ENHANCED_SANDBOX_RUN_ID: taskId,
			PI_ENHANCED_SANDBOX_IMAGE: image,
			PI_ENHANCED_SANDBOX_READONLY_MODULE_TOOLS: "1",
			PI_ENHANCED_SANDBOX_TASK_PLAN_TOOL: "1",
		},
		workspace,
	);
}
type ProductIdentity = ReturnType<typeof prepareWorkspace>["identity"];
function restoreSuite(
	directory: string,
	identity: ProductIdentity,
	step: TaskStep,
	live: (suite: FrozenTestSuite) => ReturnType<TaskPytestSource["current"]>,
) {
	const taskId = step.taskId,
		rule = step.validation;
	if (rule?.kind !== "pytest" || !rule.checkpoint) throw Error("TASK_REPREPARE_REQUIRED");
	const saved = loadSuiteData(directory, rule.checkpoint) as {
		taskId: string;
		stepId: string;
		session: string;
		authority: string;
		suite: FrozenTestSuite;
	};
	if (
		saved.taskId !== taskId ||
		saved.stepId !== step.stepId ||
		saved.session !== identity.code.sessionId ||
		rule.sessionId !== saved.session ||
		saved.suite.policy.tests[0] !== rule.target ||
		saved.authority !== identity.authority ||
		saved.suite.suiteId !== rule.suiteId
	)
		throw Error("TASK_SUITE_CHANGED");

	const current = live(saved.suite);
	if (!current || current.policyHash !== rule.policyHash || current.testHash !== rule.expectedSha256)
		throw Error("TASK_SUITE_CHANGED");
	return { suite: saved.suite, current };
}

function currentSuite(
	sandbox: ReturnType<typeof productSandbox>,
	taskId: string,
	suite: FrozenTestSuite,
	active: () => boolean,
) {
	const source = createTaskPytestEvidence(sandbox, suite.policy, active).source;
	if (!verifyFrozenSuite(suite, taskId, pytestFileVersions(sandbox, suite.policy), suite.policy))
		throw Error("TASK_SUITE_CHANGED");
	return source.current(suite.policy.tests[0]!);
}

export function inspectProduct(
	agentDir: string,
	id: string,
	projectId: string,
	session: string,
	branch: readonly string[],
) {
	if (!z.string().uuid().safeParse(id).success) return null;
	const directory = join(agentDir, "pi-enhanced", "product", id);
	const file = join(directory, "session.json");
	if (!existsSync(file)) return null;
	const identity = JSON.parse(readFileSync(file, "utf8")) as ProductIdentity;
	const { origin, workspace } = identity;
	if (
		!origin ||
		origin.projectId !== projectId ||
		origin.session !== session ||
		(origin.anchor && !branch.includes(origin.anchor))
	)
		return null;
	const store = new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: workspace, agentDir }), agentDir), {
		readOnly: true,
	});
	try {
		const task = store.get(id);
		if (!task || !store.hasSessionBinding(id, identity.code.sessionId, null)) return null;
		const service = new TaskService(store, 12, () => ({
			workspace,
			current(target) {
				const sandbox = productSandbox(workspace, id);
				if (identity.device !== sandbox.workspaceDevice || identity.inode !== sandbox.workspaceInode) return;
				const step = task.steps.find((s) => s.validation?.kind === "pytest" && s.validation.target === target);
				if (!step) return;
				const live = (suite: FrozenTestSuite) => currentSuite(sandbox, id, suite, () => true);
				return restoreSuite(directory, identity, step, live).current;
			},
		}));
		return taskView(service, id);
	} finally {
		store.close();
	}
}

function prepareWorkspace(options: ProductTaskOptions) {
	const { cwd, agentDir, goal, editFiles, image, provider } = options;
	const initial = loadTaskManagerConfig({ agentDir, cwd, projectTrusted: false });
	if (
		!options.trusted ||
		!initial.config.enabled ||
		!initial.config.hostV2Writes ||
		initial.errors.length ||
		!/^http:\/\/127\.0\.0\.1:\d+$/u.test(provider.baseUrl) ||
		!provider.apiKey
	)
		throw Error("TASK_HOST_AUTHORIZATION_REQUIRED");
	const root = realpathSync.native(cwd);
	const added = options.newFiles ?? [];
	const files = [...options.files, ...added];
	const policy = { image, files, tests: options.targets ?? [] };
	if (
		!goal.trim() ||
		goal.length > 4000 ||
		!isMultiAgentPytestPolicy(policy) ||
		!editFiles.length ||
		editFiles.some((f) => !files.includes(f) || isPytestSupportFile(f, policy.tests)) ||
		added.some((f) => !editFiles.includes(f) || existsSync(join(root, f))) ||
		files.some(
			(f) =>
				!allowedPath(f) || (!f.endsWith(".py") && !/^(README\.md|pytest\.ini|pyproject\.toml|setup\.cfg)$/.test(f)),
		)
	)
		throw Error("TASK_FILE_SCOPE_INVALID");
	const { models, budget } = productSettings(agentDir, cwd, provider.baseUrl);
	const original = new Map<string, Buffer>();
	let total = 0;
	for (const file of files) {
		const bytes = added.includes(file) ? Buffer.from(newFilePlaceholder) : readSnapshotFile(root, file);
		total += bytes.length;
		if (total > 8 * 1024 * 1024 || bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))
			throw Error("TASK_SOURCE_INVALID");
		original.set(file, bytes);
	}
	const authority = digest([
		root,
		goal,
		editFiles,
		added,
		policy,
		options.intent ?? "bug",
		models,
		budget,
		options.sandboxImage,
		[...original].map(([path, data]) => [path, digest(data.toString())]),
	]);
	const taskId = options.resume ?? randomUUID();
	if (!/^[a-f0-9-]{36}$/u.test(taskId)) throw Error("TASK_ID_INVALID");
	const directory = join(agentDir, "pi-enhanced", "product", taskId);
	const file = join(directory, "session.json");
	const fresh = () => {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const workspace = mkdtempSync(join(realpathSync.native(tmpdir()), "pi-product-"));
		for (const [name, data] of original) {
			const path = join(workspace, name);
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, data, { flag: "wx", mode: 0o600 });
		}
		const stat = lstatSync(workspace);
		const identity = {
			origin: options.origin,
			workspace,
			authority,
			device: stat.dev,
			inode: stat.ino,
			deadline: Date.now() + budget.timeoutMs,
			code: createRoleIdentity(workspace, directory, "code"),
			test: createRoleIdentity(workspace, directory, "test"),
		};
		writeFileSync(file, JSON.stringify(identity), { flag: "wx", mode: 0o600, flush: true });
		return identity;
	};
	const identity = options.resume ? (JSON.parse(readFileSync(file, "utf8")) as ReturnType<typeof fresh>) : fresh();
	const { workspace, device, inode, origin } = identity;
	if (
		options.resume &&
		origin &&
		(options.origin?.projectId !== origin.projectId ||
			options.origin.session !== origin.session ||
			(origin.anchor && !options.callerBranch?.includes(origin.anchor)))
	)
		throw Error("TASK_RESUME_DENIED");
	const sandbox = productSandbox(workspace, taskId, options.sandboxImage);
	if (
		identity.authority !== authority ||
		device !== sandbox.workspaceDevice ||
		inode !== sandbox.workspaceInode ||
		identity.code.role !== "code" ||
		identity.test.role !== "test"
	)
		throw Error("TASK_WORKSPACE_CHANGED");
	return { sandbox, workspace, original, identity, directory, policy, models, budget, taskId };
}

// The durable gateway has already granted exclusive ownership. A host-owned pytest call
// interrupted after freeze is safe to fail, never to mark passed. Writes stay unresolved.
function closeInterruptedTests(
	store: TaskProvider,
	taskId: string,
	sessionId: string,
	workspace: string,
	files: string[],
) {
	store.transaction(() => {
		const plan = store.get(taskId);
		const check = plan?.lastCheckpoint;
		if (
			!plan ||
			!check ||
			plan.task.status !== "running" ||
			check.sessionId !== sessionId ||
			check.taskRevision !== plan.task.revision ||
			check.planRevision !== plan.task.planRevision ||
			check.workspaceObservation.observationLimited ||
			store.checkpointIntegrity(check) !== "verified" ||
			check.workspaceFingerprint !== workspaceFingerprint(workspace, files)
		)
			return;
		const open = store.getAttempts(taskId).filter((a) => a.state === "started" || a.state === "needs_reconciliation");
		if (
			!open.every((a) => {
				const rule = plan.steps.find((s) => s.stepId === a.stepId)?.validation;
				return (
					a.state === "started" &&
					a.sessionId === sessionId &&
					a.toolName === "run_tests" &&
					a.startedAt <= check.createdAt &&
					rule?.kind === "pytest" &&
					rule.sessionId === sessionId &&
					rule.checkpoint &&
					rule.planRevision === plan.task.planRevision
				);
			})
		)
			return;
		for (const attempt of open)
			store.endAttempt(taskId, attempt.toolCallId, "failed", digest("interrupted-suite"), Date.now());
	});
}

export async function runProductTask(input: ProductTaskOptions) {
	const options = structuredClone({ ...input, signal: undefined, onProgress: undefined, authorize: undefined });
	if (input.authorize && !input.authorize()) throw Error("TASK_HOST_AUTHORIZATION_REQUIRED");
	const { agentDir, editFiles, goal } = options;
	const { sandbox, workspace, original, identity, directory, policy, models, budget, taskId } =
		prepareWorkspace(options);
	input.onProgress?.("任务 " + taskId + "，隔离工作区 " + workspace);
	const scope = createTaskStorageScope(createProjectScope({ cwd: workspace, agentDir }), agentDir);
	const bootstrap = new TaskProvider(scope);
	try {
		if (!options.resume) {
			// The user goal owns the ledger before planning. Only the model supplies DAG steps.
			bootstrap.create(
				{
					taskId,
					projectId: scope.projectId,
					goal,
					status: "draft",
					revision: 1,
					planRevision: 1,
					acceptancePolicy: "user_confirmed",
					createdAt: Date.now(),
					updatedAt: Date.now(),
				},
				[],
				identity.code.sessionId,
				null,
			);
		}
	} finally {
		bootstrap.close();
	}
	const { code, test } = models;
	const stageLimits = budget.outputTokensByStage ?? MULTI_AGENT_OUTPUT_TOKENS;
	const permits = new Map<string, GatewayDispatchCheck>(),
		policies = new Map<string, GatewayRequestBudgetPolicy>();
	const hostToken = randomUUID();
	const gateway = await startBudgetGateway({
		runId: taskId,
		multiAgentTokenBudget: budget.modelProfile ?? budget.maxTotalTokens !== undefined,
		upstreamBaseUrl: models.upstreamBaseUrl,
		upstreamApiKey: options.provider.apiKey,
		allowedModel: code.modelId,
		pricing: code.pricing,
		models: code.modelId === test.modelId ? [code] : [code, test],
		clientToken: hostToken,
		adminToken: randomUUID(),
		limits: {
			tier: budget.tier,
			maxTotalTokens: budget.maxTotalTokens ?? TASK_TOKEN_TIERS[budget.tier],
			maxTotalCostUsd: budget.maxTotalCostUsd,
			maxRequests: budget.maxRequests,
			maxOutputTokensPerRequest: budget.maxOutputTokensPerRequest,
			minOutputTokensPerRequest: Math.min(128, budget.maxOutputTokensPerRequest),
			maxConcurrency: 1,
			maxRequestBytes: 96000,
			requestTimeoutMs: budget.requestTimeoutMs ?? Math.min(20000, budget.timeoutMs),
		},
		runDeadlineAt: identity.deadline,
		guardedClientRetry: true,
		dispatchCheck: (key) => (key ? permits.get(key) : undefined),
		requestBudgetPolicy: (key) => {
			const p = key && policies.get(key);
			if (!p) throw Error("GATEWAY_STAGE_POLICY_MISSING");
			return p;
		},
		persistence: {
			id: taskId,
			databasePath: scope.databasePath,
			mode: options.resume ? "resume" : "create",
			deadlineAt: identity.deadline,
		},
	});
	const signal = AbortSignal.any([
		AbortSignal.timeout(Math.max(0, identity.deadline - Date.now())),
		...(input.signal ? [input.signal] : []),
	]);
	let runtime: TaskRuntime | undefined;
	let main: AgentSession | undefined;
	let context: ExtensionContext | undefined;
	let busy = false;
	let cleanupChecked = false;
	const cleanup = () => {
		cleanupChecked = true;
		try {
			if (removeRunContainers(taskId)) return true;
		} catch {
			/* the Docker client or daemon may be unavailable */
		}
		input.onProgress?.("TASK_CONTAINER_CLEANUP_UNCONFIRMED");
		return false;
	};
	let lastTestError: string | undefined;
	let preparationStop: string | undefined;
	let progressStop: string | undefined;
	let preparingDraft = false;
	let ready = false;
	let startupError: unknown;
	const suites = new Map<string, FrozenTestSuite>();
	const active = () => {
		signal.throwIfAborted();
		assertSandboxWorkspaceIdentity(sandbox);
		const host = loadTaskManagerConfig({ cwd: options.cwd, agentDir, projectTrusted: true });
		if (
			host.errors.length ||
			!host.config.enabled ||
			!host.config.modelPlanTool ||
			!host.config.hostV2Writes ||
			digest(productSettings(agentDir, options.cwd, options.provider.baseUrl)) !== digest({ models, budget }) ||
			(input.authorize && !input.authorize()) ||
			Date.now() >= identity.deadline ||
			!context?.isProjectTrusted() ||
			context.sessionManager.getSessionId() !== identity.code.sessionId ||
			!loadTaskManagerConfig({ cwd: workspace, agentDir, projectTrusted: true }).config.hostV2Writes
		)
			throw Error("TASK_AUTHORITY_CHANGED");
	};
	const service = () => {
		active();
		if (!runtime?.service) throw Error("TASK_RUNTIME_REQUIRED");
		return runtime.service;
	};
	const owned = () => {
		const s = service(),
			binding = s.activeBinding,
			plan = s.get(taskId);
		const branch = context!.sessionManager.getBranch().map((e) => e.id);
		if (
			!binding ||
			binding.sessionId !== identity.code.sessionId ||
			binding.taskId !== taskId ||
			!plan ||
			plan.task.status !== "running" ||
			!ownsModelPlan(s, taskId, identity.code.sessionId, branch) ||
			(binding.branchLeafId && !branch.includes(binding.branchLeafId))
		)
			throw Error("TASK_BINDING_INVALID");
		const step = plan.steps.find((x) => x.stepId === binding.stepId && x.status === "running");
		if (!step) throw Error("TASK_ACTIVE_STEP_REQUIRED");
		return { s, step, plan };
	};
	const version = () => digest([...pytestFileVersions(sandbox, policy)]);
	function recoverTruncation(role: "code" | "test") {
		const { s, step } = owned();
		const status = gateway.status();
		const last = status.requestOutcomes.at(-1);
		const stages = role === "test" ? ["generation", "revision"] : ["edit"];
		const pending = s.provider
			.getAttempts(taskId)
			.filter((a) => a.state === "needs_reconciliation" || a.state === "started");
		// Test generation is nested in exactly one read-only run_tests attempt.
		if (role === "test") {
			const run = pending[0];
			if (
				pending.length !== 1 ||
				!run ||
				run.state !== "started" ||
				run.toolName !== "run_tests" ||
				run.stepId !== step.stepId ||
				run.sessionId !== identity.code.sessionId
			)
				return;
		} else if (pending.length) return;
		if (
			status.state !== "ready" ||
			status.lastError ||
			status.activeRequests ||
			status.requestsStarted >= status.limits.maxRequests ||
			!last?.doneSeen ||
			!last.usageSeen ||
			last.outcome !== "completed_done" ||
			last.requestSequence !== status.requestsStarted ||
			last.modelStopReason !== "length" ||
			!stages.includes(last.reservationDiagnostics.stage ?? "") ||
			status.requestOutcomes.some(
				(o) =>
					o !== last && o.modelStopReason === "length" && stages.includes(o.reservationDiagnostics.stage ?? ""),
			)
		)
			return;
		assertOriginalSupport();
		input.onProgress?.(
			`${role === "test" ? "测试草稿" : "代码响应"}达到单次输出上限，被截断。已丢弃不完整响应，将在原预算内重新请求一次。`,
		);
		return role === "test"
			? "Output truncated. Discard the partial draft. Return a concise complete pytest file in one python fence, retaining required coverage."
			: "Output truncated. No tool call from that response ran. Reissue only one complete tool call at a time, or give a short final answer if done.";
	}
	const common = {
		directory,
		agentDir,
		sandbox,
		gateway,
		hostToken,
		permits,
		permitPolicies: policies,
		assertActive: active,
		disableRetries: true,
		modelProfile: budget.modelProfile,
		canRead: (path: string) => policy.files.includes(path),
		task: () => null,
		finishWrite: () => {},
	};
	async function prompt(session: AgentSession, message: string, cancel: AbortSignal) {
		const abort = () => {
			void session.abort();
		};
		cancel.throwIfAborted();
		cancel.addEventListener("abort", abort, { once: true });
		const before = gateway.status();
		const previousDenial = before.denials.at(-1)?.requestSequence;
		try {
			await session.prompt(message);
			cancel.throwIfAborted();
			const last = session.messages.at(-1);
			const outcome = gateway.status().requestOutcomes.at(-1);
			if (
				last?.role !== "assistant" ||
				last.stopReason !== "stop" ||
				!outcome?.doneSeen ||
				!outcome.usageSeen ||
				outcome.modelStopReason !== "stop" ||
				outcome.modelRequestedTools
			) {
				const status = gateway.status();
				const denial = status.denials.at(-1);
				const reason =
					denial && denial.requestSequence !== previousDenial ? denial.code : "TASK_RESPONSE_INCOMPLETE";
				if (status.lastError || reason !== "TASK_RESPONSE_INCOMPLETE") throw Error(status.lastError ?? reason);
				if (preparationStop || progressStop) throw Error(preparationStop ?? progressStop);
				if (outcome?.modelStopReason === "length" && outcome.requestSequence > before.requestsStarted)
					throw Error(session === main ? "TASK_CODE_OUTPUT_TRUNCATED" : "TASK_TEST_OUTPUT_TRUNCATED");
				throw Error(reason);
			}
			return last.content
				.filter((x) => x.type === "text")
				.map((x) => x.text)
				.join("");
		} finally {
			cancel.removeEventListener("abort", abort);
		}
	}
	const live = (suite: FrozenTestSuite) => currentSuite(sandbox, taskId, suite, () => !signal.aborted);
	const registry: TaskPytestSource = {
		workspace,
		get targets() {
			return [...suites.values()].map((x) => x.policy.tests[0]!);
		},
		current(target) {
			active();
			const matches = [...suites.values()].filter((x) => x.policy.tests[0] === target);
			if (matches.length !== 1) return;
			return live(matches[0]!);
		},
	};
	let protectedPaths: readonly string[] | undefined;
	const assertOriginalSupport = () => {
		for (const [path, bytes] of original)
			if (!editFiles.includes(path) && !readSnapshotFile(workspace, path).equals(bytes))
				throw Error("TASK_SUPPORT_CHANGED");
		// Custom python_files rules can turn an ordinary .py path into a protected test.
		protectedPaths ??= discoverTestSource(workspace, policy, "auto").targets;
		if (editFiles.some((f) => isPytestSupportFile(f, protectedPaths!))) throw Error("TASK_TEST_FILE_NOT_EDITABLE");
	};
	function testBudget() {
		const events = service().provider.modelPlanEvents(taskId);
		const runs = events.filter((e) => e.type === "v2_execution");
		const prior = new Map(
			events.filter((e) => e.type === "v2_preparation").map((e) => [e.data.stepId, Number(e.data.spentMs)]),
		);
		const remaining =
			90000 - [...prior.values()].reduce((a, b) => a + b, 0) - runs.reduce((n, x) => n + Number(x.data.ms), 0);
		return { runs, remaining };
	}
	async function prepare(cancel: AbortSignal) {
		const { step, s, plan } = owned();
		const rule = step.validation;
		if (rule?.kind !== "prepare_pytest") throw Error("TASK_PREPARATION_DENIED");
		const initial = version();
		const assertOriginal = () => {
			cancel.throwIfAborted();
			const now = owned();
			if (
				now.step.stepId !== step.stepId ||
				now.step.revision !== step.revision ||
				plan.task.planRevision !== now.plan.task.planRevision ||
				version() !== initial
			)
				throw Error("TASK_SOURCE_CHANGED");
			assertOriginalSupport();
		};
		const prior = s.provider
			.modelPlanEvents(taskId)
			.findLast((x) => x.type === "v2_preparation" && x.data.stepId === step.stepId);
		if (prior) throw Error("TASK_INTERRUPTED_PREPARATION_REVIEW_REQUIRED");
		const intent = options.intent ?? "bug";
		if (
			intent === "feature" &&
			rule.timing === "after" &&
			!suites.size &&
			editFiles.every((f) => readSnapshotFile(workspace, f).equals(original.get(f)!))
		)
			throw Error("TASK_EDIT_BEFORE_TESTS_REQUIRED");
		if (
			intent === "bug" &&
			!suites.size &&
			(rule.timing === "after" || editFiles.some((f) => !readSnapshotFile(workspace, f).equals(original.get(f)!)))
		)
			throw Error("TASK_BUG_BASELINE_REQUIRED");
		const request = { goal, editFiles, testSource: rule.source, intent };
		let state = planSuite(workspace, policy, request, MULTI_AGENT_REQUEST_LIMITS.generation);
		const previous = gateway.status().requestsStarted;
		const save = (next: SuitePreparation, event: string) => {
			state = next;
			preparingDraft = true;
			const checkpoint = saveSuiteData(directory, { state, initial, stepId: step.stepId, taskId });
			s.provider.recordPreparation(taskId, {
				event,
				stepId: step.stepId,
				checkpoint,
				runs: state.runs,
				spentMs: state.spentMs ?? 0,
			});
		};
		const checkGeneration = () => {
			assertOriginal();
			if (gateway.status().requestsStarted - previous >= state.generationLimit) throw Error("TASK_GENERATION_LIMIT");
		};
		const prepared = await prepareSuite({
			onDraftIssue: (issue) => {
				const detail =
					issue.code === "MA4_GENERATED_SOURCE_REJECTED" ? `第 ${issue.line} 行 ${issue.rule}` : issue.stage;
				input.onProgress?.(`测试草稿被拒绝 ${issue.code}，${detail}，剩余修订 ${issue.remainingRevisions} 次。`);
			},
			onCaseLimit: (count, limit) =>
				input.onProgress?.(`测试草稿被拒绝，参数化展开后有 ${count} 项，单文件上限为 ${limit} 项。`),
			state,
			save,
			remainingMs: () => testBudget().remaining,
			taskId,
			artifactId: step.stepId,
			policy,
			sandbox,
			sourceFiles: editFiles,
			signal: cancel,
			goal,
			// A plan is a proposal. Never turn a model's predicted outcome into the test oracle.
			...(plan.steps.length > 1 && { stepScope: step.title }),
			assertOriginal,
			testContext: true,
			ask: async (message) => {
				assertOriginal();
				const stage = state.attempt === 1 ? "generation" : "revision";
				const draft = state.revisionDraft;
				const session = await openRole({
					...common,
					identity: identity.test,
					modelId: test.modelId,
					capabilities: test,
					reads: [...policy.files, ...(draft ? [draft.path] : [])],
					edits: [],
					testPhase: "generate",
					testContext: { stage, prompt: message, draftHash: draft?.replyHash, sourceFiles: editFiles },
					checkTestSources: assertOriginal,
					canRead: (path) =>
						policy.files.includes(path) ||
						(!!draft &&
							path === draft.path &&
							createHash("sha256").update(readSnapshotFile(workspace, path)).digest("hex") === draft.replyHash),
					assertBudget: checkGeneration,
					recoverTruncation: () => {
						checkGeneration();
						return recoverTruncation("test");
					},
					startWrite: () => false,
					outputPolicy: () => stageOutputPolicy(stage, stageLimits, gateway.status(), code, true),
				});
				try {
					return await prompt(session, message, cancel);
				} finally {
					await closeRole(session);
				}
			},
		});
		assertOriginal();
		const suite = prepared.suite,
			target = suite.policy.tests[0]!;
		const snapshot = live(suite);
		if (!snapshot || registry.targets?.includes(target)) throw Error("TASK_REGISTRATION_CONFLICT");
		const checkpoint = saveSuiteData(directory, {
			taskId,
			stepId: step.stepId,
			authority: identity.authority,
			session: identity.code.sessionId,
			suite,
		});
		s.provider.transaction(() => {
			assertOriginal();
			s.provider.bindFrozenPytest(taskId, step.stepId, step.revision, target, snapshot.testHash, {
				checkpoint,
				sessionId: identity.code.sessionId,
				suiteId: suite.suiteId,
				policyHash: snapshot.policyHash,
				planRevision: plan.task.planRevision,
			});
			createCheckpoint(
				s.provider,
				s.provider.get(taskId)!,
				identity.code.sessionId,
				context!.sessionManager.getLeafId(),
				policy.files,
			);
		});
		suites.set(step.stepId, suite);
		input.onProgress?.(
			"测试已冻结 " + target + "，基线通过 " + suite.baseline.passed + "，失败 " + suite.baseline.failed,
		);
		preparingDraft = false;
		return prepared;
	}
	async function reviewDispute(suite: FrozenTestSuite, cancel: AbortSignal) {
		// The failure receipt is already recorded. Review can only add advice.
		const generated = suite.files.find((f) => f.source === "generated");
		if (!generated) throw Error("TASK_STALE_SUITE");
		const status = gateway.status();
		const before = status.requestsStarted;
		const policy = stageOutputPolicy("diagnosis", stageLimits, status, code, true);
		// An optional opinion cannot consume the calls reserved for repair and delivery.
		if (before + 1 + (policy.future?.length ?? 0) > status.limits.maxRequests)
			throw Error("GATEWAY_FUTURE_REQUEST_BUDGET");
		const initial = version();
		const check = () => {
			cancel.throwIfAborted();
			active();
			assertOriginalSupport();
			if (version() !== initial || !live(suite)) throw Error("TASK_STALE_SUITE");
		};
		check();
		const message = contractReviewPrompt(goal, generated.content);
		const session = await openRole({
			...common,
			identity: createRoleIdentity(workspace, directory, "test"),
			modelId: test.modelId,
			capabilities: test,
			reads: [],
			edits: [],
			testPhase: "review",
			testContext: { stage: "diagnosis", prompt: message },
			checkTestSources: check,
			canRead: () => false,
			startWrite: () => false,
			assertBudget: () => {
				check();
				if (before !== gateway.status().requestsStarted) throw Error("MA4_REVIEW_LIMIT");
			},
			outputPolicy: () => policy,
		});
		try {
			input.onProgress?.("正在独立复核有争议的冻结测试");
			const reply = await prompt(session, message, cancel);
			check();
			return parseContractReview(reply);
		} finally {
			await closeRole(session);
		}
	}
	let dispute:
		| {
				suiteHash: string;
				nodeHash: string;
				diagnostic?: string;
				failedAttempts: number;
				review?: ReturnType<typeof parseContractReview>;
				expected?: string;
				actual?: string;
		  }
		| undefined;
	// Compare only consecutive authenticated failures on distinct source versions.
	let priorFailure: { signature: string; revision: string } | undefined;
	async function execute(id: string, cancel: AbortSignal) {
		const { s, plan, step } = owned();
		if (preparationStop || progressStop) throw Error(preparationStop ?? progressStop);
		assertOriginalSupport();
		if (
			!s.provider
				.getAttempts(taskId)
				.some(
					(a) =>
						a.stepId === step.stepId &&
						a.toolCallId === id &&
						a.state === "started" &&
						a.toolName === "run_tests",
				)
		)
			throw Error("TASK_ATTEMPT_REQUIRED");
		let suite = suites.get(step.stepId);
		if (!suite) {
			const prepared = await prepare(cancel);
			suite = prepared.suite;
			if (suite.baseline.status === "failed")
				return {
					stage: "baseline",
					diagnostic: prepared.diagnostic,
					target: suite.policy.tests[0],
					status: "failed",
					failed: suite.baseline.failed,
					passed: suite.baseline.passed,
					failedNodes: suite.failToPass.slice(0, 8),
					preexisting: suite.preexistingFailures.length,
				};
		}
		// A green compatibility baseline alone cannot deliver an unchanged feature.
		// Keep it frozen for the actual edit, without issuing a completion receipt.
		if (
			options.intent === "feature" &&
			plan.steps.every((x) => x.stepId === step.stepId || x.status === "completed") &&
			editFiles.every((f) => readSnapshotFile(workspace, f).equals(original.get(f)!))
		) {
			return {
				stage: "baseline",
				status: suite.baseline.status,
				passed: suite.baseline.passed,
				failed: suite.baseline.failed,
				next: "Baseline only. Implement the requested change, then run_tests again.",
			};
		}
		const sink = runtime?.openPytestAttempt(workspace, id);
		if (!sink || sink.target !== suite.policy.tests[0]) throw Error("TASK_ATTEMPT_MISMATCH");
		async function run(frozen: FrozenTestSuite, stepId: string, callId: string) {
			const current = owned();
			if (current.step.stepId !== step.stepId) throw Error("TASK_BINDING_INVALID");
			const target = frozen.policy.tests[0]!,
				expected = live(frozen);
			if (!expected) throw Error("TASK_STALE_SUITE");
			const { runs, remaining } = testBudget();
			if (runs.length >= MAX_PYTEST_RUNS || remaining < 100) throw Error("TASK_TEST_LIMIT");
			const timeout = Math.min(remaining, frozen.policy.timeoutMs ?? 30000);
			s.provider.transaction(() => {
				s.provider.reserveExecution(taskId, { stepId, ms: timeout, callId });
				createCheckpoint(
					s.provider,
					s.provider.get(taskId)!,
					identity.code.sessionId,
					context!.sessionManager.getLeafId(),
					policy.files,
				);
			});
			const execution = createTestExecution(sandbox, frozen.policy, { suite: frozen, taskId });
			let report: TestReport | undefined;
			await execution.run(
				{ operationId: callId, subtaskId: stepId },
				identity.code.sessionId,
				target,
				expected,
				AbortSignal.any([cancel, AbortSignal.timeout(timeout)]),
				(r) => {
					report = r;
				},
			);
			cancel.throwIfAborted();
			if (!report || owned().step.stepId !== step.stepId || digest(live(frozen)) !== digest(expected))
				throw Error("TASK_OBSERVATION_INCOMPLETE");
			return report;
		}
		const result = await run(suite, step.stepId, id);
		const receipt = result.receipt;
		if (
			receipt.status === "passed" &&
			plan.steps.every((x) => x.stepId === step.stepId || x.status === "completed")
		) {
			for (const [stepId, frozen] of suites) {
				if (stepId === step.stepId) continue;
				const callId = randomUUID(),
					attemptId = randomUUID();
				const inputDigest = digest({});
				s.provider.startAttempt({
					taskId,
					stepId,
					attemptId,
					toolName: "run_tests",
					sessionId: identity.code.sessionId,
					toolCallId: callId,
					state: "started",
					riskClass: "read_only",
					inputDigest,
					idempotencyKey: digest(callId),
					startedAt: Date.now(),
				});
				const regression = await run(frozen, stepId, callId);
				const pass =
					regression.receipt.status === "passed" &&
					regression.receipt.exitCode === 0 &&
					(regression.receipt.completedPasses ?? 0) > 0;
				s.provider.transaction(() => {
					s.provider.endAttempt(
						taskId,
						callId,
						pass ? "succeeded" : "failed",
						digest(regression.receipt),
						Date.now(),
					);
					s.addEvidence({
						taskId,
						stepId,
						attemptId,
						toolCallId: callId,
						kind: "sandbox_pytest",
						sourceRef: "host:regression",
						confidenceClass: pass ? "validated" : "observed",
						outcome: pass ? "succeeded" : "failed",
						pytest: regression.receipt,
						digestSource: JSON.stringify(regression.receipt),
					});
				});
				if (!pass)
					return {
						status: "failed",
						stage: "regression",
						target: regression.approvedTarget,
						diagnostic: regression.diagnostic,
					};
			}
		}
		sink.record(receipt, suite.policy.tests);
		const comparison = result.comparison;
		const failed = Object.keys(comparison?.failures ?? {});
		if (
			result.failureKind === "assertion" &&
			comparison?.complete &&
			failed.length &&
			failed.every(
				(node) =>
					comparison.assertionNodes?.includes(node) &&
					suite.files.some((f) => f.source === "generated" && node.startsWith(f.path + "::")),
			)
		) {
			const signature = digest([step.stepId, suite.suiteId, comparison.failures, result.diagnostic]);
			if (priorFailure?.signature === signature && priorFailure.revision !== result.workspaceRevision) {
				progressStop = "TASK_TEST_DISPUTE";
				// Only publicPytestDiagnostic's allowlisted scalar values can leave
				// the workspace. Pytest parameter IDs may contain private inputs.
				const values = / assert (-?\d{1,4}|True|False|None) (?:==|is) (-?\d{1,4}|True|False|None)$/u.exec(
					result.diagnostic ?? "",
				);
				dispute = {
					suiteHash: suite.suiteId,
					nodeHash: digest(failed.sort()),
					diagnostic: result.diagnostic,
					failedAttempts: 2,
					...(values && { actual: values[1], expected: values[2] }),
				};
				input.onProgress?.(
					"两次修改后相同断言仍失败，保留冻结测试并暂停审查 " + (result.diagnostic ?? suite.suiteId),
				);
				try {
					dispute.review = await reviewDispute(suite, cancel);
					input.onProgress?.("争议复核意见 " + dispute.review.decision + "，原断言失败记录保留。");
				} catch (error) {
					cancel.throwIfAborted();
					active();
					const reason = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
						? error.message : "MA4_REVIEW_INVALID";
					input.onProgress?.("争议复核未完成 " + reason + "，保留原失败记录。");
				}
			}
			priorFailure = { signature, revision: result.workspaceRevision };
		} else priorFailure = undefined;
		input.onProgress?.("本次 pytest " + receipt.status + "，通过 " + receipt.passed + "，失败 " + receipt.failed);
		return {
			status: receipt.status,
			passed: receipt.passed,
			failed: receipt.failed,
			diagnostic: result.diagnostic,
			preexistingOnly: result.preexistingOnly,
		};
	}
	let reviewing = false;
	const manager = createTaskManagerExtension({
		agentDir,
		product: {
			intent: options.intent ?? "bug",
			taskId,
			files: policy.files,
			onProgress: input.onProgress,
			turnControl: {
				observe: () => ({
					version: version(),
					remaining: budget.maxRequests - gateway.status().requestsStarted,
					error: lastTestError,
				}),
				pause: (reason) => {
					progressStop ??= reason;
					input.onProgress?.("当前节点尚未完成，暂停并保存检查点 " + reason);
				},
			},
			onReview: () => {
				reviewing = true;
			},
			guard(snapshot, addedChecks) {
				active();
				assertOriginalSupport();
				const status = gateway.status();
				if (
					status.lastError ||
					status.state !== "ready" ||
					status.requestsStarted >= budget.maxRequests ||
					status.actualTotalTokens >= status.limits.maxTotalTokens ||
					status.actualCostUsd >= budget.maxTotalCostUsd
				)
					throw Error("TASK_RECOVERY_BUDGET");
				for (const step of snapshot.steps) {
					const rule = step.validation;
					if (rule?.kind !== "pytest") continue;
					const suite = suites.get(step.stepId);
					if (
						!suite ||
						suite.suiteId !== rule.suiteId ||
						rule.planRevision !== snapshot.task.planRevision ||
						rule.sessionId !== identity.code.sessionId ||
						live(suite)?.testHash !== rule.expectedSha256
					)
						throw Error("TASK_SUITE_CHANGED");
				}
				if (addedChecks === undefined) return;
				const checkpoint = snapshot.lastCheckpoint;
				if (
					busy ||
					lastTestError ||
					!checkpoint ||
					checkpoint.sessionId !== identity.code.sessionId ||
					checkpoint.planRevision !== snapshot.task.planRevision ||
					checkpoint.taskRevision !== snapshot.task.revision ||
					checkpoint.workspaceObservation.observationLimited ||
					checkpoint.workspaceFingerprint !== workspaceFingerprint(workspace, policy.files)
				)
					throw Error("TASK_RECOVERY_BLOCKED");
				const { runs, remaining } = testBudget();
				const checks = snapshot.steps.filter(
					(s) => s.validation?.kind === "pytest" || s.validation?.kind === "prepare_pytest",
				);
				const required =
					checks.filter((s) => s.status !== "completed").length + addedChecks + checks.length + addedChecks - 1;
				if (runs.length + required > MAX_PYTEST_RUNS || remaining < 100 * required)
					throw Error("TASK_V2_TEST_BUDGET");
			},
			onReady(next, ctx) {
				try {
					runtime = next;
					context = ctx;
					if (!options.resume) {
						ready = true;
						return;
					}
					const s = service(),
						prior = s.get(taskId);
					if (
						!prior ||
						!["running", "paused"].includes(prior.task.status) ||
						!ownsModelPlan(
							s,
							taskId,
							identity.code.sessionId,
							ctx.sessionManager.getBranch().map((e) => e.id),
						) ||
						s.provider
							.getAttempts(taskId)
							.some((a) => a.state === "started" || a.state === "needs_reconciliation")
					)
						throw Error("TASK_RESUME_DENIED");
					const check = prior.lastCheckpoint;
					if (
						!check ||
						s.provider.checkpointIntegrity(check) !== "verified" ||
						check.sessionId !== identity.code.sessionId ||
						check.taskRevision !== prior.task.revision ||
						check.planRevision !== prior.task.planRevision ||
						check.branchLeafId !== ctx.sessionManager.getLeafId() ||
						check.workspaceObservation.observationLimited ||
						workspaceFingerprint(workspace, policy.files) !== check.workspaceFingerprint
					)
						throw Error("TASK_RESUME_STALE");
					const events = s.provider.modelPlanEvents(taskId);
					if (hasUnfrozenPreparation(prior, events)) {
						const reason = events.findLast(
							(e) => e.type === "v2_blocked" && e.data.revision === prior.task.revision,
						)?.data.reason;
						input.onProgress?.(
							"未冻结测试，需人工审查 " + (reason ?? "TASK_INTERRUPTED_PREPARATION_REVIEW_REQUIRED"),
						);
						throw Error("TASK_INTERRUPTED_PREPARATION_REVIEW_REQUIRED");
					}
					for (const step of prior.steps) {
						const rule = step.validation;
						if (rule?.kind !== "pytest") continue;
						if (!rule.checkpoint || !rule.suiteId || rule.planRevision !== prior.task.planRevision)
							throw Error("TASK_REPREPARE_REQUIRED");
						suites.set(step.stepId, restoreSuite(directory, identity, step, live).suite);
					}
					const step = prior.steps.find((s) => s.status === "running");
					if (!step) throw Error("TASK_NO_RESUMABLE_STEP");
					if (prior.task.status === "paused") {
						const queued = s.transitionTask(taskId, prior.task.revision, "queued");
						s.transitionTask(taskId, queued.task.revision, "running");
					}
					s.bind(taskId, step.stepId, identity.code.sessionId, ctx.sessionManager.getLeafId());
					ready = true;
					announcePlan(input.onProgress, s.get(taskId)!);
				} catch (error) {
					startupError = error;
					throw error;
				}
			},
		},
	});
	try {
		if (options.resume) {
			if (!cleanup()) throw Error("TASK_RECOVERY_CLEANUP_FAILED");
			cleanupChecked = false;
			const store = new TaskProvider(scope);
			try {
				closeInterruptedTests(store, taskId, identity.code.sessionId, workspace, policy.files);
			} finally {
				store.close();
			}
		}
		main = await openRole({
			...common,
			identity: identity.code,
			modelId: code.modelId,
			capabilities: code,
			reads: policy.files,
			edits: editFiles,
			product: {
				manager,
				registerTests(pi, config, isActive) {
					const off = registerLivePytestSource(pi.events, registry, isActive);
					pi.on("session_shutdown", () => {
						off();
					});
					pi.registerTool({
						name: "run_tests",
						label: "Verify active step",
						description:
							"After plan creation, call with {} before editing for timing=before, or only after editing for timing=after. The host chooses the suite and runs final regression.",
						parameters: Type.Object({}, { additionalProperties: false }),
						async execute(id, _args, abort) {
							if (busy || !isActive() || taskPytestSource(pi.events, config.workspace) !== registry)
								throw Error("TASK_TEST_UNAVAILABLE");
							busy = true;
							try {
								const result = await execute(id, abort ? AbortSignal.any([abort, signal]) : signal);
								lastTestError = undefined;
								return {
									content: [{ type: "text", text: JSON.stringify(result).slice(0, 2048) }],
									details: result,
								};
							} catch (error) {
								const reason =
									error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
										? error.message
										: "TASK_TEST_UNAVAILABLE";
								lastTestError ??= reason;
								// A denied draft request already has a preparation checkpoint. Another
								// code turn cannot restart it or spend the allowance held for later stages.
								const futureBudget = reason.startsWith("GATEWAY_FUTURE_");
								if (
									futureBudget ||
									(preparingDraft && !signal.aborted) ||
									reason === "MA4_GENERATED_CASE_LIMIT" ||
									reason === "TASK_TEST_OUTPUT_TRUNCATED" ||
									reason === "TASK_INTERRUPTED_PREPARATION_REVIEW_REQUIRED"
								) {
									preparationStop ??= reason;
									const denial = gateway.status().denials.at(-1);
									const detail = denial?.reservationDiagnostics;
									if (
										reason === "GATEWAY_FUTURE_REQUEST_BUDGET" &&
										denial?.code === reason &&
										detail?.futureReservedRequests !== undefined
									)
										input.onProgress?.(
											`${detail.stage} 阶段连同后续预留需要 ${1 + detail.futureReservedRequests} 次请求，剩余 ${budget.maxRequests - denial.requestsStarted} 次。`,
										);
									input.onProgress?.(
										`测试准备中断 ${reason}，${futureBudget ? "无法为后续阶段预留预算，" : ""}未冻结测试。请审查任务记录，重复调用 run_tests 无法恢复。`,
									);
								} else input.onProgress?.("测试未完成 " + reason);
								throw Error(reason);
							} finally {
								busy = false;
							}
						},
					});
				},
			},
			assertBudget: () => {
				active();
				if (preparationStop || progressStop) throw Error(preparationStop ?? progressStop);
			},
			recoverTruncation: () => recoverTruncation("code"),
			startWrite: (toolCallId, input) => {
				try {
					const { s, step } = owned();
					assertOriginalSupport();
					if (busy || preparationStop || progressStop) return false;
					const attempts = s.provider.getAttempts(taskId);
					const attempt = attempts.find((a) => a.toolCallId === toolCallId);
					if (
						!attempt ||
						attempt.state !== "started" ||
						attempt.toolName !== "edit" ||
						attempt.sessionId !== identity.code.sessionId ||
						attempt.stepId !== step.stepId ||
						attempt.inputDigest !== digestToolInput(input) ||
						attempts.some(
							(a) =>
								a !== attempt &&
								(a.state === "needs_reconciliation" || (a.state === "started" && a.riskClass === "mutating")),
						)
					)
						return false;
					if (step.validation?.kind === "prepare_pytest")
						return step.validation.timing === "after" && options.intent === "feature";
					const suite = suites.get(step.stepId);
					return !!suite && !!live(suite);
				} catch {
					return false;
				}
			},
			outputPolicy: () =>
				stageOutputPolicy(reviewing ? "final" : "edit", stageLimits, gateway.status(), code, false),
		});
		if (startupError) throw startupError;
		if (
			!ready ||
			!main.getActiveToolNames().includes("enhanced_task_plan_update") ||
			!runtime?.service ||
			(options.resume && !runtime.service.activeBinding)
		)
			throw Error("TASK_MANAGER_NOT_READY");
		const request =
			goal +
			"\nApproved readable files: " +
			JSON.stringify(policy.files) +
			"\nApproved editable files: " +
			JSON.stringify(editFiles) +
			(!options.resume && options.newFiles?.length
				? "\nNew files " +
					JSON.stringify(options.newFiles) +
					" already exist with this exact placeholder to replace: " +
					JSON.stringify(newFilePlaceholder)
				: "") +
			"\nIntent: " +
			(options.intent ?? "bug") +
			(options.resume ? "\nResume the current plan. Do not create another." : "");
		let answer = "",
			blocked: string | undefined;
		try {
			answer = await prompt(main, request, signal);
		} catch (error) {
			blocked = signal.aborted
				? "TASK_CANCELLED_OR_TIMEOUT"
				: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
					? error.message
					: "TASK_RESPONSE_FAILED";
		}
		// Do not let an offline Docker client hide the plan or turn an unchecked run into a success.
		if (!cleanup()) blocked = "TASK_CONTAINER_CLEANUP_UNCONFIRMED";
		const store = runtime.service.provider;
		const leaf = main.sessionManager.getLeafId();
		const checkpoint = (snapshot: NonNullable<ReturnType<TaskProvider["get"]>>) =>
			createCheckpoint(store, snapshot, identity.code.sessionId, leaf, policy.files);
		const managerService = runtime.service;
		const changes = editFiles.flatMap((path) => {
			const before = original.get(path)!.toString(),
				after = readSnapshotFile(workspace, path).toString();
			return before === after ? [] : [{ path, before: options.newFiles?.includes(path) ? null : before, after }];
		});
		let task = managerService.get(taskId);
		// The final model response is asynchronous. Recheck the same live evidence before publishing completion.
		if (
			task?.task.status === "running" &&
			task.steps.length &&
			task.steps.every((step) => step.status === "completed") &&
			!blocked
		) {
			const revision = task.task.revision;
			if (
				task.steps.some(
					(step) => step.verificationStatus !== "passed" && step.verificationStatus !== "not_required",
				)
			) {
				blocked = "TASK_DELIVERY_CHANGED";
				managerService.transitionTask(taskId, revision, "blocked", "host:delivery-changed");
				task = managerService.get(taskId);
			} else {
				task = store.transaction(() => {
					active();
					const verifying = managerService.transitionTask(taskId, revision, "verifying", "host:regression");
					return managerService.transitionTask(taskId, verifying.task.revision, "completed", "host:regression");
				});
			}
		}
		const status = gateway.status();
		if (task && ["draft", "running", "paused"].includes(task.task.status)) {
			const reason =
				status.lastError ??
				blocked ??
				preparationStop ??
				progressStop ??
				lastTestError ??
				(task.task.status === "running" ? "TASK_INCOMPLETE_STEP" : undefined);
			// Shorter input cannot make the minimum number of remaining requests fit.
			const budgetStop = reason && (isHardBudgetStop(reason) || reason === "GATEWAY_FUTURE_REQUEST_BUDGET");
			if (budgetStop || status.requestsStarted >= budget.maxRequests || Date.now() >= identity.deadline) {
				blocked = budgetStop
					? reason
					: Date.now() >= identity.deadline
						? "GATEWAY_RUN_TIMEOUT"
						: "GATEWAY_REQUEST_LIMIT";
				store.finishBudgetRun(taskId, blocked, checkpoint);
			} else {
				blocked = reason;
				store.transaction(() => {
					let current = managerService.get(taskId)!;
					if (reason && current.task.status === "running") {
						store.markOpenAttemptsForReconciliation(Date.now(), taskId);
						current = managerService.get(taskId)!;
						if (current.task.status === "running")
							current = managerService.transitionTask(taskId, current.task.revision, "paused", "host:product");
					}
					if (reason) store.recordBlock(taskId, current.task.revision, reason);
					checkpoint(current);
				});
			}
			task = managerService.get(taskId);
		}
		return {
			taskId,
			workspace,
			changes,
			suites: [...suites.values()],
			task,
			budget: status,
			answer,
			blocked,
			dispute,
		};
	} finally {
		try {
			if (main) await closeRole(main);
		} finally {
			try {
				await gateway.close();
			} finally {
				if (!cleanupChecked) cleanup();
			}
		}
	}
}
