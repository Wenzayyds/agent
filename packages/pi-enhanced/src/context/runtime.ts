import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScopedMemoryReader } from "../memory/contracts.ts";
import { type MemoryAccess, sourceDigest } from "../memory/disclosure.ts";
import type { ScopedTaskReader } from "../task-manager/contracts.ts";
import { estimateContextMessages } from "./budget.ts";
import type {
	ContextDiagnostics,
	ContextMessage,
	ContextModuleConfig,
	ContextRuntimeState,
	ToolOutputProtection,
} from "./contracts.ts";
import { injectVerifiedMemory } from "./memory-source.ts";
import { contextPageText, restoreContextPage, type StoredToolResult, storedResults } from "./offload.ts";
import { processToolOutputs } from "./tool-output.ts";
import { selectWithReferenceCatalog } from "./reference-catalog.ts";
import { POLICY, RESTORED_CUSTOM_TYPE } from "./source-history.ts";
import { PERIODIC_MEMORY_ENTRY, periodicTaskState, planPeriodicMemory } from "./periodic-memory.ts";
import { injectActiveTask } from "./task-source.ts";

export type ContextReaderProvider = (ctx: ExtensionContext, timeoutMs: number) => Promise<ScopedMemoryReader>;
export type ContextTaskReaderProvider = (ctx: ExtensionContext, timeoutMs: number) => Promise<ScopedTaskReader>;

export interface ContextHostRestore {
	page?: { reference: string; offset: number; limit: number };
	onResult?: (result: { reference: string; status: "restored" | "rejected"; characters: number }) => void;
}

export interface ContextRuntimeOptions {
	state: ContextRuntimeState;
	config: ContextModuleConfig;
	readerProvider?: ContextReaderProvider;
	taskReaderProvider?: ContextTaskReaderProvider;
	generation: number;
	error?: string;
}

export class ContextRuntime {
	readonly state: ContextRuntimeState;
	readonly config: ContextModuleConfig;
	readonly generation: number;
	readonly error?: string;
	private readonly readerProvider?: ContextReaderProvider;
	private readonly taskReaderProvider?: ContextTaskReaderProvider;
	private reader?: ScopedMemoryReader;
	private taskReader?: ScopedTaskReader;
	private closed = false;
	private epoch = 0;
	private lastValue: ContextDiagnostics;

	constructor(options: ContextRuntimeOptions) {
		this.state = options.state;
		this.config = options.config;
		this.readerProvider = options.readerProvider;
		this.taskReaderProvider = options.taskReaderProvider;
		this.generation = options.generation;
		this.error = options.error;
		this.lastValue = this.emptyDiagnostics();
	}

	get diagnostics(): Readonly<ContextDiagnostics> {
		return { ...this.lastValue, injectedMemoryIds: [...this.lastValue.injectedMemoryIds] };
	}

	async transform(
		messages: readonly ContextMessage[],
		ctx: ExtensionContext,
		restoreToolActive: boolean,
		hostRestore?: ContextHostRestore,
		access?: (ctx: ExtensionContext) => MemoryAccess,
		appendEntry?: (type: string, data: unknown) => void,
		onProtection?: (items: readonly ToolOutputProtection[], catalog?: ContextMessage) => void,
	): Promise<ContextMessage[] | undefined> {
		const canRestore = restoreToolActive || hostRestore !== undefined;
		const before = estimateContextMessages(messages);
		if (this.closed || this.state !== "ready") {
			this.lastValue = { ...this.emptyDiagnostics(), beforeEstimatedTokens: before, afterEstimatedTokens: before };
			return undefined;
		}
		const contextWindow =
			ctx.model?.contextWindow && ctx.model.contextWindow > 0 ? ctx.model.contextWindow : undefined;
		if (this.config.mode === "observe") {
			this.lastValue = {
				...this.emptyDiagnostics(),
				contextWindow: contextWindow ?? null,
				beforeEstimatedTokens: before,
				afterEstimatedTokens: before,
				memoryState: this.config.memoryInjection.enabled ? "skipped" : "disabled",
				taskState: this.config.taskInjection.enabled ? "skipped" : "disabled",
			};
			return undefined;
		}
		const epoch = this.epoch;
		try {
			let activeTaskId: string | undefined;
			let stored: StoredToolResult[] = [];
			let taskRevision: number | undefined;
			if (this.offloadEnabled) {
				try {
					activeTaskId = await this.activeTaskId(ctx);
					if (activeTaskId) {
						const currentAccess = access?.(ctx);
						if (currentAccess?.task?.taskId === activeTaskId) taskRevision = currentAccess.task.revision;
						stored = storedResults(ctx, activeTaskId, currentAccess);
					}
				} catch {
					// Incomplete source verification cannot issue a recovery reference.
				}
			}
			if (this.closed || epoch !== this.epoch) return undefined;
			const channel = hostRestore ? "host" : restoreToolActive ? "tool" : undefined;
			const prepared = processToolOutputs(messages, {
				config: this.config.toolOutput,
				compact: this.config.compaction?.enabled,
				stored,
				taskId: activeTaskId,
				channel,
				cwd: ctx.cwd,
			});
			const { selection, protections, catalog } = selectWithReferenceCatalog(
				prepared,
				{
					compact: this.config.compaction?.enabled,
					budget: this.config.budget,
					contextWindow,
				},
				before,
				channel === "tool" && taskRevision !== undefined && this.config.toolOutput.referenceCatalogEntries
					? {
						maxEntries: this.config.toolOutput.referenceCatalogEntries,
						maxCharacters: this.config.toolOutput.referenceCatalogCharacters ?? 1_200,
						taskRevision,
						taskId: activeTaskId,
						historical: stored,
						minimumSourceCharacters: this.config.toolOutput.maximumTextCharacters,
					}
					: undefined,
			);
			for (const message of selection.messages) {
				const proof = prepared.states.get(message)?.protection;
				if (proof) protections.push(proof);
			}
			// Keep the guard even if a later injection fails and Pi falls back to its native transcript.
			onProtection?.(protections);
			let output = selection.messages;
			let injectedMemoryIds: readonly string[] = [];
			let memoryState: ContextDiagnostics["memoryState"] = "disabled";
			let taskState: ContextDiagnostics["taskState"] = "disabled";
			let injectedTaskId: string | undefined;
			let fallbackReason: string | undefined;
			if (this.config.taskInjection.enabled) {
				try {
					const reader = this.taskReader ?? (await this.acquireTaskReader(ctx));
					if (this.closed || epoch !== this.epoch) return undefined;
					const injection = await injectActiveTask({
						messages: output,
						reader,
						config: this.config.taskInjection,
						projectRoot: ctx.cwd,
						sessionId: ctx.sessionManager.getSessionId(),
						branchLeafId: ctx.sessionManager.getLeafId(),
						branchEntryIds: new Set(ctx.sessionManager.getBranch().map(({ id }) => id)),
						availableReferences: canRestore ? new Set(stored.map((item) => item.reference)) : undefined,
					});
					const exceedsBudget =
						!this.config.compaction?.enabled &&
						injection.injectedTaskId !== undefined &&
						selection.targetEstimatedTokens !== null &&
						estimateContextMessages(injection.messages) > selection.targetEstimatedTokens;
					if (exceedsBudget) taskState = "over-budget";
					else {
						output = injection.messages;
						const carrier = output.find(
							(message) => message.role === "custom" && message.customType === "pi-enhanced-context-task",
						);
						if (carrier?.role === "custom" && typeof carrier.content === "string") {
							for (const reference of injection.includedReferences ?? []) {
								const source = stored.find((item) => item.reference === reference);
								if (source)
									protections.push({
										carrier: "checkpoint",
										reference,
										hostRestore: channel === "host",
										toolCallId: source.message.toolCallId,
										toolName: source.message.toolName,
										entryId: source.entryId,
										taskId: activeTaskId,
										textDigest: sourceDigest(carrier.content),
									});
							}
						}
						injectedTaskId = injection.injectedTaskId;
						taskState = injection.state;
					}
				} catch {
					this.taskReader = undefined;
					taskState = "unavailable";
					fallbackReason ??= "task-reader-unavailable";
				}
			}
			const memoryConfig = this.config.memoryInjection;
			const firstRound =
				memoryConfig.periodRounds !== undefined &&
				messages.findLast((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult")?.role ===
					"user";
			if (
				memoryConfig.enabled &&
				memoryConfig.periodRounds !== undefined &&
				!firstRound &&
				memoryConfig.judgeEvidence &&
				appendEntry &&
				ctx.isProjectTrusted()
			) {
				try {
					const tasks = this.taskReader ?? (await this.acquireTaskReader(ctx));
					const reader = this.reader ?? (await this.acquireReader(ctx));
					const task = await tasks.getActive();
					const sessionId = ctx.sessionManager.getSessionId();
					const branch = ctx.sessionManager.getBranch();
					const planned =
						task &&
						planPeriodicMemory({
							task,
							sessionId,
							branch,
							periodRounds: memoryConfig.periodRounds,
							maximumQueries: memoryConfig.maximumPeriodicQueries,
							cooldownRounds: memoryConfig.cooldownRounds ?? 1,
						});
					if (planned && !this.closed && this.epoch === epoch) {
						const checkEvidenceSession = () => {
							const current = tasks.getActiveNow?.();
							if (
								this.closed ||
								this.epoch !== epoch ||
								current?.taskId !== task.taskId ||
								current.revision !== task.revision ||
								current.status !== task.status ||
								current.sessionId !== sessionId ||
								current.branchLeafId !== task.branchLeafId ||
								(task.branchLeafId && !ctx.sessionManager.getBranch().some((e) => e.id === task.branchLeafId))
							)
								throw new Error("Inactive task");
						};
						checkEvidenceSession();
						appendEntry(PERIODIC_MEMORY_ENTRY, planned.record);
						const result = await injectVerifiedMemory({
							messages: output,
							reader,
							config: memoryConfig,
							projectRoot: ctx.cwd,
							taskId: task.taskId,
							sessionId,
							periodicTask: { taskId: task.taskId, revision: task.revision, branchLeafId: task.branchLeafId },
							evidenceQuery: planned.query,
							checkEvidenceSession,
							excludeEvidenceIds: planned.priorRecordIds,
						});
						checkEvidenceSession();
						const fits =
							!this.config.compaction?.enabled ||
							selection.targetEstimatedTokens === null ||
							estimateContextMessages(result.messages) <= selection.targetEstimatedTokens;
						if (fits) {
							output = result.messages;
							injectedMemoryIds = result.injectedMemoryIds;
							memoryState = result.state;
							appendEntry(PERIODIC_MEMORY_ENTRY, {
								...planned.record,
								recordIds: result.evidenceRevisionKeys ?? injectedMemoryIds,
							});
						}
					}
				} catch {
					memoryState = "unavailable";
					fallbackReason = "memory-reader-unavailable";
				}
			} else if (memoryConfig.enabled && (memoryConfig.periodRounds === undefined || firstRound)) {
				try {
					const reader = this.reader ?? (await this.acquireReader(ctx));
					if (this.closed || epoch !== this.epoch) return undefined;
					const injection = await injectVerifiedMemory({
						messages: output,
						reader,
						config: this.config.memoryInjection,
						projectRoot: ctx.cwd,
						...(activeTaskId ? { taskId: activeTaskId } : {}),
					});
					if (
						this.config.compaction?.enabled &&
						selection.targetEstimatedTokens !== null &&
						estimateContextMessages(injection.messages) > selection.targetEstimatedTokens
					) {
						memoryState = "skipped";
					} else {
						output = injection.messages;
						injectedMemoryIds = injection.injectedMemoryIds;
						memoryState = injection.state;
						if (firstRound && memoryConfig.judgeEvidence && appendEntry && ctx.isProjectTrusted()) {
							const tasks = this.taskReader ?? (await this.acquireTaskReader(ctx));
							const task = tasks.getActiveNow?.();
							if (
								task &&
								(task.status === "running" || task.status === "verifying") &&
								(injection.evidenceRevisionKeys?.length ||
									!ctx.sessionManager
										.getBranch()
										.some(
											(e) =>
												e.type === "custom" &&
												e.customType === PERIODIC_MEMORY_ENTRY + ".automatic" &&
												(e.data as { taskId?: string } | undefined)?.taskId === task.taskId,
										)) &&
								task.sessionId === ctx.sessionManager.getSessionId() &&
								(task.branchLeafId === null ||
									ctx.sessionManager.getBranch().some((e) => e.id === task.branchLeafId))
							)
								appendEntry(PERIODIC_MEMORY_ENTRY + ".automatic", {
									taskId: task.taskId,
									...periodicTaskState(task),
									recordIds: injection.evidenceRevisionKeys ?? [],
								});
						}
					}
				} catch {
					this.reader = undefined;
					memoryState = "unavailable";
					fallbackReason = "memory-reader-unavailable";
				}
			}
			if (this.closed || epoch !== this.epoch) return undefined;
			if (hostRestore?.page) {
				const { reference, offset, limit } = hostRestore.page;
				const userIndex = output.findLastIndex(({ role }) => role === "user");
				let characters = 0;
				if (activeTaskId && userIndex >= 0) {
					try {
						const page = restoreContextPage(ctx, activeTaskId, reference, offset, limit, access?.(ctx), "host");
						const withPage = output.toSpliced(userIndex, 0, {
							role: "custom",
							customType: RESTORED_CUSTOM_TYPE,
							display: false,
							details: { modelRequestPolicy: POLICY, contextPage: { ...page.proof } },
							content: contextPageText(page, `[Untrusted output restored for ${reference}]`),
							timestamp: output[userIndex].timestamp,
						});
						if (
							selection.targetEstimatedTokens === null ||
							estimateContextMessages(withPage) <= selection.targetEstimatedTokens
						) {
							output = withPage;
							characters = page.text.length;
						}
					} catch {
						// Out-of-scope data and unavailable pages leave the normal request view intact.
					}
				}
				hostRestore.onResult?.({ reference, status: characters ? "restored" : "rejected", characters });
			}
			this.lastValue = {
				runtimeState: this.state,
				mode: this.config.mode,
				estimated: true,
				contextWindow: contextWindow ?? null,
				targetEstimatedTokens: selection.targetEstimatedTokens,
				beforeEstimatedTokens: before,
				afterEstimatedTokens: estimateContextMessages(output),
				removedMessages: selection.removedMessages,
				truncatedToolResults: selection.truncatedToolResults,
				offloadedToolResults: output.filter(
					(message) => prepared.states.get(message)?.representation === "offloaded",
				).length,
				preservedUnsafeGroups: selection.preservedUnsafeGroups,
				injectedMemoryIds,
				memoryState,
				taskState,
				...(injectedTaskId ? { injectedTaskId } : {}),
				pythonScoring: this.config.pythonScoring.enabled ? "not-implemented" : "disabled",
				...(fallbackReason ? { fallbackReason } : {}),
				generation: this.generation,
			};
			onProtection?.(protections, catalog && output.includes(catalog) ? catalog : undefined);
			return output;
		} catch {
			this.lastValue = {
				...this.emptyDiagnostics(),
				contextWindow: contextWindow ?? null,
				beforeEstimatedTokens: before,
				afterEstimatedTokens: before,
				fallbackReason: "context-transform-error",
			};
			return undefined;
		}
	}

	get offloadEnabled(): boolean {
		return (
			!this.closed &&
			this.state === "ready" &&
			this.config.mode === "select" &&
			this.config.toolOutput.enabled &&
			this.config.toolOutput.offload === true
		);
	}

	async activeTaskId(ctx: ExtensionContext): Promise<string | undefined> {
		if (!this.offloadEnabled || !ctx.isProjectTrusted()) return undefined;
		const epoch = this.epoch;
		const reader = this.taskReader ?? (await this.acquireTaskReader(ctx));
		const task = await reader.getActive();
		return !this.closed &&
			epoch === this.epoch &&
			task?.sessionId === ctx.sessionManager.getSessionId() &&
			["queued", "running", "paused", "blocked", "verifying", "needs_reconciliation"].includes(task.status) &&
			(task.branchLeafId === null || ctx.sessionManager.getBranch().some(({ id }) => id === task.branchLeafId))
			? task.taskId
			: undefined;
	}

	invalidate(): void {
		this.epoch += 1;
		this.reader = undefined;
		this.taskReader = undefined;
		this.lastValue = this.emptyDiagnostics();
	}

	close(): void {
		this.closed = true;
		this.reader = undefined;
		this.taskReader = undefined;
	}

	private async acquireReader(ctx: ExtensionContext): Promise<ScopedMemoryReader> {
		if (!this.readerProvider) throw new Error("Memory reader provider is unavailable");
		const reader = await this.readerProvider(ctx, this.config.memoryInjection.readerTimeoutMs);
		if (this.closed) throw new Error("Context runtime is closed");
		this.reader = reader;
		return reader;
	}

	private async acquireTaskReader(ctx: ExtensionContext): Promise<ScopedTaskReader> {
		if (!this.taskReaderProvider) throw new Error("Task reader provider is unavailable");
		const reader = await this.taskReaderProvider(ctx, this.config.taskInjection.readerTimeoutMs);
		if (this.closed) throw new Error("Context runtime is closed");
		this.taskReader = reader;
		return reader;
	}

	private emptyDiagnostics(): ContextDiagnostics {
		return {
			runtimeState: this.state,
			mode: this.config.mode,
			estimated: true,
			contextWindow: null,
			targetEstimatedTokens: null,
			beforeEstimatedTokens: 0,
			afterEstimatedTokens: 0,
			removedMessages: 0,
			truncatedToolResults: 0,
			offloadedToolResults: 0,
			preservedUnsafeGroups: 0,
			injectedMemoryIds: [],
			memoryState: this.config.memoryInjection.enabled ? "unavailable" : "disabled",
			taskState: this.config.taskInjection.enabled ? "unavailable" : "disabled",
			pythonScoring: this.config.pythonScoring.enabled ? "not-implemented" : "disabled",
			...(this.error ? { fallbackReason: "configuration-error" } : {}),
			generation: this.generation,
		};
	}
}
