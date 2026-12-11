import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { sessionEvidenceJudgeFactory } from "../context/session-evidence-budget.ts";
import { currentAccess, memoryReference, MEMORY_SEARCH_TOOL } from "./disclosure.ts";
import { sameMemoryRevision } from "./contracts.ts";
import { searchEvidenceTool } from "./evidence-tool.ts";
import { registerMemoryContextPolicy } from "../context/request-policy.ts";
import { sourceRegistry } from "../context/source-registry.ts";
import { loadKnowledgeConfig } from "../knowledge/config.ts";
import { KNOWLEDGE_READ } from "../knowledge/tools.ts";
import { requestScopedTaskReader } from "../task-manager/reader.ts";
import { registerMemoryCandidateWriterBroker } from "./candidate-writer.ts";
import { loadMemoryConfig } from "./config.ts";
import { localDreamModel } from "./dream-consolidation.ts";
import { MemoryError } from "./errors.ts";
import type { createEvidenceJudge } from "./evidence-judge.ts";
import type { EvidenceSelectionTrace } from "./evidence-selection.ts";
import {
	visibleSearch,
	registerMemoryInteractions,
	registerSaveFactTool,
	SAVE_FACT_TOOL,
	setMemorySearchToolAvailability,
} from "./interaction.ts";
import { registerScopedMemoryReaderBroker } from "./reader.ts";
import type { MemoryRuntime, OpenMemoryBackend } from "./runtime.ts";
import { startMemoryRuntime } from "./runtime.ts";
import { MemoryService, openMemoryService } from "./service.ts";

function formatStatus(runtime: MemoryRuntime | undefined): string {
	if (!runtime) return "pi-enhanced memory: not initialized";
	const details = [
		`pi-enhanced memory: ${runtime.state}`,
		...(runtime.scope ? [`Project: ${runtime.scope.rootPath}`, `Project ID: ${runtime.scope.projectId}`] : []),
		...(runtime.searchStatus ? [`Search: ${runtime.searchStatus}`] : []),
		...(runtime.intelligence
			? [
					`Retrieval: ${runtime.intelligence.status.state} configured=${runtime.intelligence.status.configuredMode} active=${runtime.intelligence.status.activeMode}`,
					`Embedding: ${runtime.intelligence.status.modelId ?? "not-loaded"} revision=${runtime.intelligence.status.modelRevision ?? "none"} dimensions=${runtime.intelligence.status.vectorDimensions ?? "unknown"} index=${runtime.intelligence.status.indexSize ?? "unknown"} reranker=${runtime.intelligence.status.reranker}`,
					...(runtime.intelligence.status.lastErrorCode
						? [`Retrieval error: ${runtime.intelligence.status.lastErrorCode}`]
						: []),
				]
			: []),
		...(runtime.error ? [`Error: ${runtime.error}`] : []),
	];
	return details.join("\n");
}

export interface MemoryExtensionOptions {
	agentDir?: string;
	openBackend?: OpenMemoryBackend;
	evidenceJudgeFactory?: typeof createEvidenceJudge;
	/** Trusted host diagnostic hook; never persisted in tool results or sent to either model. */
	onEvidenceTrace?: (trace: EvidenceSelectionTrace) => void;
}

export function createMemoryExtension(options: MemoryExtensionOptions = {}): (pi: ExtensionAPI) => void {
	return (pi) => registerMemoryExtension(pi, options);
}

function registerMemoryExtension(pi: ExtensionAPI, options: MemoryExtensionOptions): void {
	registerMemoryContextPolicy(pi);
	let runtime: MemoryRuntime | undefined;
	let interactionsRegistered = false;
	let factToolRegistered = false;
	let unsubscribeReaderBroker: (() => void) | undefined;
	let unsubscribeCandidateWriter: (() => void) | undefined;

	const start = async (ctx: ExtensionContext) => {
		const previous = runtime;
		runtime = undefined;
		if (interactionsRegistered) setMemorySearchToolAvailability(pi, () => runtime, false);
		if (factToolRegistered) registerSaveFactTool(pi, () => runtime, false);
		unsubscribeReaderBroker?.();
		unsubscribeReaderBroker = undefined;
		unsubscribeCandidateWriter?.();
		unsubscribeCandidateWriter = undefined;
		await previous?.close();
		const agentDir = options.agentDir ?? getAgentDir();
		const loaded = loadMemoryConfig({
			agentDir,
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
		});
		const next = await startMemoryRuntime({
			enabled: loaded.config.enabled,
			configurationErrors: loaded.errors,
			intelligenceConfig: loaded.config.intelligence,
			evidenceSelection: loaded.config.evidenceSelection,
			evidenceJudgeFactory: options.evidenceJudgeFactory,
			onEvidenceTrace: options.onEvidenceTrace,
			governanceConfig: loaded.config.governance,
			projectTrusted: ctx.isProjectTrusted(),
			cwd: ctx.cwd,
			agentDir,
			sessionManager: ctx.sessionManager,
			resolveVisibility: async () => {
				if (!ctx.isProjectTrusted()) throw new MemoryError("MEMORY_RUNTIME_CLOSED", "Project trust was withdrawn");
				const sessionId = ctx.sessionManager.getSessionId();
				const conditions = [process.platform, `platform:${process.platform}`, `node:${process.versions.node}`];
				if (runtime?.scope) conditions.push(`project:${runtime.scope.projectId}`);
				for (const name of pi
					.getActiveTools()
					.filter((name) => /^[a-z_]{1,58}$/u.test(name))
					.sort()
					.slice(0, 28))
					conditions.push(`tool:${name}`);
				try {
					const reader = await requestScopedTaskReader(pi.events, ctx, 100);
					const task = await reader.getActive();
					if (
						task?.sessionId === sessionId &&
						task.projectId === runtime?.scope?.projectId &&
						(task.branchLeafId === null ||
							ctx.sessionManager.getBranch().some(({ id }) => id === task.branchLeafId))
					)
						return { sessionId, taskId: task.taskId, taskBranchId: task.branchLeafId, conditions };
				} catch {
					// Memory can run without the Task extension.
				}
				return { sessionId, conditions };
			},
			openBackend:
				options.openBackend ??
				((scope) =>
					openMemoryService(scope, () =>
						pi.getActiveTools().includes(KNOWLEDGE_READ)
							? sourceRegistry.knowledge.get(ctx.sessionManager)?.()
							: undefined,
					)),
		});
		runtime = next;
		if (next.state === "ready" && next.scope && next.reader) {
			if (!interactionsRegistered) {
				try {
					registerMemoryInteractions(pi, () => runtime);
					interactionsRegistered = true;
				} catch (error) {
					runtime = undefined;
					await next.close();
					throw error;
				}
			}
			setMemorySearchToolAvailability(pi, () => runtime, true);
			if (
				loadKnowledgeConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }).state === "enabled"
			) {
				if (!factToolRegistered && pi.getAllTools().some((tool) => tool.name === SAVE_FACT_TOOL))
					throw new Error(`Memory tool name is already registered: ${SAVE_FACT_TOOL}`);
				registerSaveFactTool(pi, () => runtime, true);
				factToolRegistered = true;
			}
			const policy = next.evidenceSelection;
			const service = next.backend;
			const sessionId = ctx.sessionManager.getSessionId();
			if (policy?.mode === "judge" && service instanceof MemoryService) {
				next.reader.searchEvidence = async (query, budget, checkTask) => {
					const checkSession = () => {
						checkTask?.();
						if (
							runtime !== next ||
							!ctx.isProjectTrusted() ||
							ctx.sessionManager.getSessionId() !== sessionId ||
							!pi.getActiveTools().includes(MEMORY_SEARCH_TOOL)
						) {
							throw new MemoryError("MEMORY_RUNTIME_CLOSED", "Automatic evidence is unavailable");
						}
					};
					checkSession();
					return searchEvidenceTool(
						{
							config: policy,
							query,
							root: next.scope?.rootPath,
							checkSession,
							factory: next.evidenceJudgeFactory ?? sessionEvidenceJudgeFactory(pi.events, ctx),
							cache: next.evidenceCache,
							search: (scoped, lexicalOnly) => visibleSearch(next, service, scoped, lexicalOnly),
							readCurrent(observed) {
								checkSession();
								const current = currentAccess(pi.events, ctx, pi.getActiveTools()).read(
									memoryReference(observed, query.visibility ?? {}, true),
								);
								return current && sameMemoryRevision(observed, current) ? current : undefined;
							},
						},
						budget,
					);
				};
			}
			unsubscribeReaderBroker = registerScopedMemoryReaderBroker(pi.events, {
				reader: next.reader,
				scope: next.scope,
				sessionId: ctx.sessionManager.getSessionId(),
			});
			if (next.backend instanceof MemoryService) {
				unsubscribeCandidateWriter = registerMemoryCandidateWriterBroker(pi.events, {
					service: next.backend,
					scope: next.scope,
					sessionId: ctx.sessionManager.getSessionId(),
					isCompletedTask: async (taskId) => {
						if (runtime !== next || !ctx.isProjectTrusted()) return false;
						const reader = await requestScopedTaskReader(pi.events, ctx, 100);
						const task = await reader.get(taskId);
						return (
							runtime === next &&
							task?.taskId === taskId &&
							task.status === "completed" &&
							task.projectId === next.scope?.projectId &&
							task.sessionId === ctx.sessionManager.getSessionId() &&
							(task.branchLeafId === null ||
								ctx.sessionManager.getBranch().some(({ id }) => id === task.branchLeafId))
						);
					},
				});
			}
		}
	};

	const organize = async (ctx: ExtensionContext) => {
		const service = runtime?.backend;
		if (!(service instanceof MemoryService) || !ctx.isProjectTrusted()) return;
		try {
			const result = await service.consolidateDreams(
				localDreamModel(process.env.PI_ENHANCED_DREAM_LOCAL_MODEL || "qwen2.5:7b"),
				() => runtime?.backend === service && ctx.isProjectTrusted(),
				true,
			);
			if (result.merged || result.candidates.length)
				ctx.ui.notify(
					"Auto Dream 合并 " + result.merged + " 条重复记录；待审批经验 " + result.candidates.join(", "),
					"info",
				);
		} catch (err) {
			ctx.ui.notify("Auto Dream 本轮未完成：" + (err instanceof Error ? err.message : "模型不可用"), "warning");
		}
	};
	pi.on("agent_end", async (_event, ctx) => organize(ctx));
	pi.on("session_start", async (_event, ctx) => {
		await start(ctx);
		await organize(ctx);
	});

	pi.on("session_shutdown", async () => {
		const current = runtime;
		runtime = undefined;
		if (interactionsRegistered) setMemorySearchToolAvailability(pi, () => runtime, false);
		if (factToolRegistered) registerSaveFactTool(pi, () => runtime, false);
		unsubscribeReaderBroker?.();
		unsubscribeReaderBroker = undefined;
		unsubscribeCandidateWriter?.();
		unsubscribeCandidateWriter = undefined;
		await current?.close();
	});

	pi.registerCommand("enhanced-memory-status", {
		description: "Show Memory lifecycle, project scope, and storage status",
		handler: async (_args, ctx) => {
			if (!runtime) await start(ctx);
			ctx.ui.notify(formatStatus(runtime), runtime?.state === "error" ? "warning" : "info");
		},
	});
}

export default createMemoryExtension();
