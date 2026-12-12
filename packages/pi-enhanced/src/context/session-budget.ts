import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assessRepairBudget, registerRepairBudget } from "../ccr/repair-budget.ts";
import { createProjectScope } from "../memory/project-scope.ts";
import { type BudgetGatewayModel, type RunningBudgetGateway, startBudgetGateway } from "../shared/budget-gateway.ts";
import { storedBudgetSnapshot } from "../shared/budget-persistence.ts";
import { loadTaskBudget } from "../shared/config.ts";
import { TASK_TOKEN_TIERS, type TaskBudgetTier, taskBudgetTier } from "../shared/task-budget.ts";
import { currentScopedTaskReader } from "../task-manager/reader.ts";
import type { AgentBudgetWorkflow } from "./budget-workflow.ts";
import { registerSessionEvidenceBudget } from "./session-evidence-budget.ts";

const gatewayAnchor = "pi-enhanced:budget-scope";
const ccrWorkflowChannel = "pi-enhanced:ccr-budget-workflow";
const ccrLaunchCache = Symbol.for("pi-enhanced:ccr-launch");
const launchState = globalThis as typeof globalThis & {
	[ccrLaunchCache]?: { config: string; key: string };
};

export interface SessionBudgetProvider {
	provider: string;
	model: string;
	baseUrl: string;
	pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number };
	models?: readonly BudgetGatewayModel[];
}

const deepseek: SessionBudgetProvider = {
	provider: "deepseek",
	model: "deepseek-flash",
	baseUrl: "https://api.deepseek.com",
	pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
};

const ccrModels: Readonly<Record<string, Pick<BudgetGatewayModel, "responseModelId" | "pricing">>> = {
	"DeepSeek/deepseek-flash": { responseModelId: "deepseek-flash", pricing: deepseek.pricing },
	"DeepSeek/deepseek-v4-pro": {
		responseModelId: "deepseek-v4-pro",
		pricing: { inputUsdPerMillion: 1.32, outputUsdPerMillion: 3.96 },
	},
};

export function installCcrSessionBudget(pi: ExtensionAPI, agentDir: string): void {
	if (!process.env.PI_ENHANCED_CCR_BUDGET) throw new Error("GATEWAY_CCR_LAUNCH_REQUIRED");
	installSessionBudget(pi, agentDir);
}

function readCcrLaunch() {
	const raw = process.env.PI_ENHANCED_CCR_BUDGET;
	if (raw === undefined) return;
	const key =
		process.env.PI_ENHANCED_CCR_BUDGET_KEY ??
		(launchState[ccrLaunchCache]?.config === raw ? launchState[ccrLaunchCache].key : undefined);
	if (!key) throw new Error("GATEWAY_SECRET_MISSING");
	const config = JSON.parse(raw) as { baseUrl?: unknown; models?: unknown } | null;
	const { baseUrl, models } = config ?? {};
	if (
		typeof baseUrl !== "string" ||
		!/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/v1$/u.test(baseUrl) ||
		new URL(baseUrl).href !== baseUrl ||
		!Array.isArray(models) ||
		!models.length ||
		new Set(models).size !== models.length ||
		!models.every((id) => typeof id === "string" && Object.hasOwn(ccrModels, id))
	)
		throw new Error("GATEWAY_CCR_CONFIG_INVALID");
	const profiles = models
		.map(
			(modelId: string): BudgetGatewayModel => ({
				modelId,
				...ccrModels[modelId]!,
				contextWindow: 64_000,
				maxOutputTokens: 4096,
				supportsTools: true,
			}),
		)
		.sort((a, b) => a.modelId.localeCompare(b.modelId));
	// Extension reloads reuse the launch credential in memory. Shell tools must not inherit it.
	launchState[ccrLaunchCache] = { config: raw, key };
	delete process.env.PI_ENHANCED_CCR_BUDGET_KEY;
	const { modelId: model, pricing } = profiles[0]!;
	return { key, host: { provider: "local-ccr", baseUrl, model, pricing, models: profiles } };
}

export function installSessionBudget(
	pi: ExtensionAPI,
	agentDir: string,
	provider?: SessionBudgetProvider,
): AgentBudgetWorkflow {
	const ccr = readCcrLaunch();
	const host = ccr?.host ?? provider ?? deepseek;
	if (ccr) {
		// The explicit launcher and optional Context can load separate copies of this module.
		let existing: AgentBudgetWorkflow | undefined;
		pi.events.emit(ccrWorkflowChannel, (workflow: AgentBudgetWorkflow) => {
			existing = workflow;
		});
		if (existing) return existing;
	}
	const endpoint = `${host.baseUrl}/chat/completions`;
	const alternateEndpoint = ccr ? endpoint : `${host.baseUrl}/v1/chat/completions`;
	const manages = (modelId: string) =>
		host.models ? host.models.some((model) => model.modelId === modelId) : modelId === host.model;
	const clientToken = randomUUID();
	const permits = new Map<string, { check(modelId: string, body: string): void; retryableUndelivered: boolean }>();
	const databasePath = join(agentDir, "pi-enhanced-budget.sqlite3");
	let active: { id: string; gateway: RunningBudgetGateway } | undefined;
	let selection: { id: string; tier: TaskBudgetTier } | undefined;
	let opening: Promise<RunningBudgetGateway> | undefined;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

	const scope = (ctx: ExtensionContext) => {
		const project = createProjectScope({ cwd: ctx.cwd, agentDir });
		const task = currentScopedTaskReader(pi.events, ctx)?.getActiveNow?.();
		const anchor = ctx.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === gatewayAnchor);
		const persisted =
			anchor?.type === "custom"
				? (anchor.data as { projectId?: string; taskId?: string; sessionId?: string })
				: undefined;
		const parent = persisted?.projectId === project.projectId ? persisted : undefined;
		const taskId = (task?.modelPlanSession ? undefined : task?.taskId) ?? parent?.taskId;
		const sessionId = task?.modelPlanSession ?? parent?.sessionId ?? ctx.sessionManager.getSessionId();
		const id = createHash("sha256")
			.update(JSON.stringify([project.projectId, taskId ? "task" : "session", taskId ?? sessionId]))
			.digest("hex");
		return { id, projectId: project.projectId, taskId, sessionId };
	};
	const settings = (ctx: ExtensionContext) =>
		loadTaskBudget({ agentDir, cwd: ctx.cwd, projectTrusted: !ccr && ctx.isProjectTrusted() });
	const snapshot = (id: string) => {
		if (!existsSync(databasePath)) return undefined;
		const file = lstatSync(databasePath);
		if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)
			throw new Error("GATEWAY_BUDGET_STORAGE_INVALID");
		return storedBudgetSnapshot({ databasePath, id });
	};
	const stored = (id: string) => snapshot(id)?.status;
	const close = async () => {
		const previous = active;
		active = undefined;
		clearTimeout(deadlineTimer);
		deadlineTimer = undefined;
		await previous?.gateway.close();
	};
	const getGateway = async (ctx: ExtensionContext, destination: ReturnType<typeof scope>) => {
		if (opening) await opening;
		if (active?.id === destination.id) return active.gateway;
		opening = (async () => {
			await close();
			const previous = stored(destination.id);
			const config = previous ? undefined : settings(ctx);
			const tier = config
				? selection?.id === destination.id
					? selection.tier
					: config.tier
				: previous?.limits.tier;
			if (!tier) throw new Error("GATEWAY_BUDGET_TIER_INVALID");
			const key = ccr?.key ?? (await ctx.modelRegistry.getApiKeyForProvider(host.provider));
			if (!key) throw new Error("GATEWAY_SECRET_MISSING");
			mkdirSync(agentDir, { recursive: true });
			if (!existsSync(databasePath)) {
				try {
					writeFileSync(databasePath, "", { flag: "wx", mode: 0o600 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			}
			const gateway = await startBudgetGateway({
				runId: destination.id,
				upstreamBaseUrl: host.baseUrl,
				upstreamApiKey: key,
				clientToken,
				adminToken: randomUUID(),
				allowedModel: host.model,
				pricing: host.pricing,
				models: host.models,
				guardedClientRetry: true,
				dispatchCheck: (permit) => (permit ? permits.get(permit)?.check : undefined),
				onRetryableUndelivered: ccr
					? (permit) => {
							const dispatch = permits.get(permit);
							if (dispatch) dispatch.retryableUndelivered = true;
						}
					: undefined,
				limits: previous?.limits ?? {
					tier,
					maxTotalTokens: TASK_TOKEN_TIERS[tier],
					maxRequests: config!.maxRequests,
					maxTotalCostUsd: config!.maxTotalCostUsd,
					maxOutputTokensPerRequest: config!.maxOutputTokensPerRequest,
					minOutputTokensPerRequest: Math.min(128, config!.maxOutputTokensPerRequest),
					maxConcurrency: 1,
					maxRequestBytes: 96_000,
					requestTimeoutMs: Math.min(20_000, config!.timeoutMs),
				},
				persistence: {
					id: destination.id,
					databasePath,
					scope: "session",
					...(config ? { mode: "create", deadlineAt: Date.now() + config.timeoutMs } : { mode: "resume" }),
				},
			});
			active = { id: destination.id, gateway };
			deadlineTimer = setTimeout(
				() => {
					if (active?.gateway !== gateway) return;
					try {
						gateway.stop("GATEWAY_RUN_TIMEOUT");
					} finally {
						if (!ctx.isIdle()) ctx.abort();
					}
				},
				Math.max(0, gateway.deadlineAt! - Date.now()),
			).unref();
			pi.appendEntry(gatewayAnchor, {
				projectId: destination.projectId,
				taskId: destination.taskId,
				...(destination.sessionId !== ctx.sessionManager.getSessionId()
					? { sessionId: destination.sessionId }
					: {}),
			});
			return gateway;
		})();
		try {
			return await opening;
		} finally {
			opening = undefined;
		}
	};

	const covered = (model: ExtensionContext["model"]) => {
		const base = model?.baseUrl.replace(/\/$/u, "");
		return (
			!!model &&
			model.provider === host.provider &&
			manages(model.id) &&
			model.api === "openai-completions" &&
			(base === host.baseUrl || (!ccr && base === host.baseUrl + "/v1"))
		);
	};
	if (ccr)
		registerRepairBudget(pi, ({ ctx, model, verificationMs, stage }) => {
			const profile = ccr.host.models.find((item) => item.modelId === model);
			if (!profile || !covered(ctx.model)) return { allowed: false, reason: "budget_unavailable" };
			const record = snapshot(scope(ctx).id);
			if (!record) return { allowed: false, reason: "budget_unavailable" };
			return assessRepairBudget(record.status, record.deadlineAt, profile.pricing, verificationMs, stage);
		});
	registerSessionEvidenceBudget(pi.events, async (ctx, model, configuredEndpoint, check) => {
		// A local inference configuration must not implicitly authorize a remote provider.
		if (configuredEndpoint !== "session" && new URL(configuredEndpoint).origin !== new URL(host.baseUrl).origin)
			throw new Error("GATEWAY_EVIDENCE_ENDPOINT_MISMATCH");
		const destination = scope(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const validate = (id: string) => {
			if (
				id !== model ||
				!manages(model) ||
				!covered(ctx.model) ||
				!ctx.isProjectTrusted() ||
				ctx.sessionManager.getSessionId() !== sessionId ||
				scope(ctx).id !== destination.id
			)
				throw new Error("GATEWAY_EVIDENCE_SCOPE_CHANGED");
			check();
		};
		validate(model);
		const gateway = await getGateway(ctx, destination);
		validate(model);
		if (active?.gateway !== gateway || gateway.status().state !== "ready")
			throw new Error("GATEWAY_EVIDENCE_UNAVAILABLE");
		const permit = randomUUID();
		permits.set(permit, { check: validate, retryableUndelivered: false });
		return {
			options: {
				endpoint: gateway.url,
				gateway: {
					clientToken,
					dispatchPermit: () => permit,
					disableThinking: model === "deepseek-flash" || model === "DeepSeek/deepseek-flash",
				},
			},
			release: () => {
				permits.delete(permit);
			},
		};
	});
	const report = (ctx: ExtensionContext) => {
		if (process.env.PI_ENHANCED_DESKTOP_ATTACHMENTS !== "1") return;
		try {
			let text = "当前模型未启用 Gateway 硬预算";
			let selectionStatus = "";
			if (covered(ctx.model)) {
				const id = scope(ctx).id;
				const record = active?.id === id ? active.gateway.status() : stored(id);
				const config = record?.limits ?? settings(ctx);
				const tier = record?.limits.tier ?? (selection?.id === id ? selection.tier : config.tier);
				if (!tier) throw Error("GATEWAY_BUDGET_TIER_INVALID");
				const limit = record?.limits.maxTotalTokens ?? TASK_TOKEN_TIERS[tier];
				const tokens = limit - (record?.committedTokenUpperBound ?? 0) - (record?.reservedTokens ?? 0);
				selectionStatus = JSON.stringify({ tier, limit, tiers: TASK_TOKEN_TIERS });
				const dollars =
					config.maxTotalCostUsd - (record?.committedCostUpperBoundUsd ?? 0) - (record?.reservedCostUsd ?? 0);
				text =
					"Gateway · " +
					tier +
					" · 剩余 " +
					Math.max(0, tokens) +
					" tokens / $" +
					Math.max(0, dollars).toFixed(5) +
					" / " +
					Math.max(0, config.maxRequests - (record?.requestsStarted ?? 0)) +
					" 次 · " +
					(record?.state ?? "ready");
			}
			ctx.ui.setStatus("desktop-budget-tier", selectionStatus);
			ctx.ui.setStatus("desktop-budget", text);
		} catch {
			ctx.ui.setStatus("desktop-budget-tier", "");
			ctx.ui.setStatus("desktop-budget", "无法读取 Gateway 预算");
		}
	};
	if (process.env.PI_ENHANCED_DESKTOP_ATTACHMENTS === "1") {
		pi.on("session_start", (_e, ctx) => report(ctx));
		pi.on("model_select", (_e, ctx) => report(ctx));
		pi.on("agent_end", (_e, ctx) => report(ctx));
		pi.on("before_agent_start", (_e, ctx) => report(ctx));
	}
	pi.on("model_request_fetch", async ({ model, beforeSend }, ctx) => {
		if (!covered(model)) {
			if (ccr || (existsSync(databasePath) && stored(scope(ctx).id)))
				throw new Error("GATEWAY_BUDGET_MODEL_CHANGE_DENIED");
			return;
		}
		const gateway = await getGateway(ctx, scope(ctx));
		const transport: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			if ((request.url !== endpoint && request.url !== alternateEndpoint) || request.method !== "POST")
				throw new Error("GATEWAY_UPSTREAM_NOT_ALLOWED");
			const body = await request.text();
			const send = async () => {
				request.signal.throwIfAborted();
				const permit = randomUUID();
				const dispatch = {
					check(modelId: string, actual: string) {
						if (modelId !== model.id) throw new Error("GATEWAY_BUDGET_MODEL_CHANGE_DENIED");
						beforeSend?.(beforeSend.requiresFinalPayload ? JSON.parse(actual) : undefined);
					},
					retryableUndelivered: false,
				};
				permits.set(permit, dispatch);
				try {
					const response = await fetch(`${gateway.url}/v1/chat/completions`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${clientToken}`,
							"Content-Type": "application/json",
							"x-pi-budget-permit": permit,
						},
						body,
						signal: request.signal,
						redirect: "error",
					});
					return { response, retryableUndelivered: dispatch.retryableUndelivered };
				} finally {
					permits.delete(permit);
				}
			};
			const first = await send();
			// A status or header alone cannot authorize replay. Only this local Gateway can attest
			// that this attempt's bytes were not sent and its durable reservation was released.
			if (
				!first.retryableUndelivered ||
				first.response.status !== 503 ||
				first.response.headers.get("x-should-retry") !== "true"
			)
				return first.response;
			await first.response.body?.cancel();
			return (await send()).response;
		};
		return Object.assign(transport, { validatesFinalPayload: true as const });
	});
	pi.on("session_shutdown", async () => {
		if (opening) await opening.catch(() => undefined);
		await close();
		selection = undefined;
	});
	pi.registerCommand("enhanced-budget", {
		description: "Show or choose Economy, Standard or Premium task budget",
		handler: async (args, ctx) => {
			try {
				if (!ctx.isIdle() || opening) throw new Error("GATEWAY_BUDGET_TASK_BUSY");
				const destination = scope(ctx);
				const current = active?.id === destination.id ? active.gateway.status() : stored(destination.id);
				if (!args.trim()) {
					const tier =
						current?.limits.tier ?? (selection?.id === destination.id ? selection.tier : settings(ctx).tier);
					const limit = current?.limits.maxTotalTokens ?? TASK_TOKEN_TIERS[tier];
					ctx.ui.notify(`${tier}: ${current?.actualTotalTokens ?? 0}/${limit} tokens`, "info");
					return;
				}
				const tier = taskBudgetTier(args.trim());
				if (current) {
					if (current.limits.tier === tier && current.limits.maxTotalTokens === TASK_TOKEN_TIERS[tier]) return;
					if (
						!ctx.hasUI ||
						!(await ctx.ui.confirm(
							"调整当前任务预算",
							`将上限从 ${current.limits.maxTotalTokens} 调整为 ${TASK_TOKEN_TIERS[tier]} Token，保留已用额度和截止时间？`,
						))
					)
						return;
					const gateway = await getGateway(ctx, destination);
					if (!ctx.isIdle() || scope(ctx).id !== destination.id) throw new Error("GATEWAY_BUDGET_TASK_BUSY");
					gateway.changeTier!(tier);
				} else selection = { id: destination.id, tier };
				report(ctx);
				ctx.ui.notify(`预算档位为 ${tier}（${TASK_TOKEN_TIERS[tier]} Token）`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "GATEWAY_BUDGET_ERROR", "error");
			}
		},
	});
	const workflow: AgentBudgetWorkflow = {
		active: () => !!active,
		preview: (body) => active!.gateway.preview!(body),
		status: () => active!.gateway.status(),
	};
	if (ccr)
		pi.events.on(ccrWorkflowChannel, (claim) => {
			if (typeof claim === "function") claim(workflow);
		});
	return workflow;
}
