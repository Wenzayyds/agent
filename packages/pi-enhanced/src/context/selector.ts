import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { estimateContextMessages, resolveContextTarget } from "./budget.ts";
import type { ContextBudgetConfig, ContextMessage, ContextSelectionResult } from "./contracts.ts";
import { isDiagnostic, processToolOutputs } from "./tool-output.ts";

export interface SelectContextOptions {
	budget: ContextBudgetConfig;
	contextWindow?: number;
	toolOutput: { enabled: boolean; maximumTextCharacters: number };
	compact?: boolean;
}

interface MessageGroup {
	start: number;
	end: number;
	removable: boolean;
	hasExternalCalls: boolean;
}

export function selectContextMessages(
	input: readonly ContextMessage[],
	options: SelectContextOptions,
): ContextSelectionResult {
	return selectPreparedContext(
		processToolOutputs(input, { config: options.toolOutput, compact: options.compact }),
		options,
		estimateContextMessages(input),
	);
}

export function selectPreparedContext(
	toolView: ReturnType<typeof processToolOutputs>,
	options: Omit<SelectContextOptions, "toolOutput"> & { catalogReferences?: ReadonlySet<string> },
	beforeEstimatedTokens: number,
): ContextSelectionResult {
	const targetEstimatedTokens = resolveContextTarget({
		maximumEstimatedTokens: options.budget.maximumEstimatedTokens,
		reserveEstimatedTokens: options.budget.reserveEstimatedTokens,
		...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
	});
	const messages = toolView.messages;
	let currentEstimate = 0;
	let additive = true;
	for (const message of messages) {
		const cost = estimateTokens(message);
		additive &&= Number.isSafeInteger(cost) && cost >= 0;
		currentEstimate += cost;
	}
	// A safe final sum can hide cancellation between unsafe historical costs.
	additive &&= Number.isSafeInteger(currentEstimate);
	if (targetEstimatedTokens === null || currentEstimate <= targetEstimatedTokens) {
		return result(messages, beforeEstimatedTokens, currentEstimate, targetEstimatedTokens, 0, toolView.truncated, 0);
	}

	const { groups, validPairing } = buildGroups(messages, options.budget.recentMessagesToKeep);
	const removed = new Set<number>();
	let preservedUnsafeGroups = 0;
	const lastResult = messages.findLastIndex((message) => message.role === "toolResult");
	let attemptedRemoval = false;
	for (const group of groups) {
		if (currentEstimate <= targetEstimatedTokens) break;
		if (!group.removable) {
			preservedUnsafeGroups += 1;
			continue;
		}
		if (isProtectedGroup(messages, group, toolView.states, lastResult, options.compact, options.catalogReferences)) continue;
		attemptedRemoval = true;
		// The original eligibility rules exclude any group containing an orphaned
		// call or a missing/duplicate result, so removing one cannot repair invalid
		// input. On valid input, only callers outside this group can lose a result.
		if (!validPairing || group.hasExternalCalls) {
			preservedUnsafeGroups += 1;
			continue;
		}
		for (let index = group.start; index < group.end; index++) {
			const message = messages[index];
			if (options.compact && message.role === "user") continue;
			removed.add(index);
			// The estimator sums rounded per-message costs. The retained users in
			// Enhanced Compaction contribute their original cost to this total.
			if (additive) currentEstimate -= estimateTokens(message);
		}
		// Preserve the original order of addition for this entire selection.
		if (!additive)
			currentEstimate = messages.reduce(
				(total, message, index) => total + (removed.has(index) ? 0 : estimateTokens(message)),
				0,
			);
	}
	let current = attemptedRemoval ? messages.filter((_message, index) => !removed.has(index)) : messages;
	if (
		options.compact &&
		removed.size > 0 &&
		!current.some((message) => message.role === "custom" && message.customType === "pi-enhanced-context-compaction")
	) {
		const tools = new Map<string, number>();
		for (const index of removed) {
			const message = toolView.messages[index];
			if (message.role !== "toolResult") continue;
			const name = message.toolName.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 48);
			tools.set(name, (tools.get(name) ?? 0) + 1);
		}
		const summary: ContextMessage = {
			role: "custom",
			customType: "pi-enhanced-context-compaction",
			display: false,
			content: `[Historical messages omitted: ${removed.size}; tool results: ${
				[...tools]
					.slice(0, 10)
					.map(([name, count]) => `${name}=${count}`)
					.join(", ") || "none"
			}]`,
			timestamp: toolView.messages[0].timestamp,
		};
		const summaryEstimate = estimateTokens(summary);
		let withSummary = currentEstimate + summaryEstimate;
		if (!additive || !Number.isSafeInteger(withSummary))
			withSummary = current.reduce((total, message) => total + estimateTokens(message), summaryEstimate);
		if (withSummary <= targetEstimatedTokens) {
			current = [summary, ...current];
			currentEstimate = withSummary;
		}
	}
	return result(
		current,
		beforeEstimatedTokens,
		currentEstimate,
		targetEstimatedTokens,
		removed.size,
		toolView.truncated,
		preservedUnsafeGroups,
	);
}

function isProtectedGroup(
	messages: readonly ContextMessage[],
	{ start, end }: MessageGroup,
	states: ReturnType<typeof processToolOutputs>["states"],
	lastResult: number,
	compact: boolean | undefined,
	catalogReferences?: ReadonlySet<string>,
): boolean {
	for (let index = start; index < end; index++) {
		const message = messages[index];
		const state = states.get(message);
		const discoveryReplaced = state?.catalogEligible && state.protection?.reference &&
			catalogReferences?.has(state.protection.reference);
		if (
			(state?.protection && !discoveryReplaced) ||
			(compact &&
				((message.role === "toolResult" && (index === lastResult || isDiagnostic(message))) ||
					message.role === "custom" ||
					message.role === "bashExecution"))
		)
			return true;
	}
	return false;
}

function buildGroups(messages: readonly ContextMessage[], recentMessagesToKeep: number) {
	const starts = [0];
	const calls = new Map<string, { first: number; last: number }>();
	const results = new Map<string, { index: number; count: number }>();
	for (const [index, message] of messages.entries()) {
		if (index > 0 && isTurnStart(message)) starts.push(index);
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const range = calls.get(block.id);
				if (range) range.last = index;
				else calls.set(block.id, { first: index, last: index });
			}
		} else if (message.role === "toolResult") {
			const result = results.get(message.toolCallId);
			if (result) result.count++;
			else results.set(message.toolCallId, { index, count: 1 });
		}
	}
	// All call IDs must have one result and each result must have at least one
	// call. Multiple call occurrences of an ID are valid in the legacy check.
	let validPairing = calls.size === results.size;
	for (const [id, result] of results) {
		if (result.count === 1 && calls.has(id)) continue;
		validPairing = false;
		break;
	}
	const recentStart = Math.max(0, messages.length - recentMessagesToKeep);
	const latestUser = findLatestUser(messages);
	const groups = starts.map((start, position): MessageGroup => {
		const end = starts[position + 1] ?? messages.length;
		let removable = end <= recentStart && (latestUser < start || latestUser >= end);
		let hasExternalCalls = false;
		const groupCalls = new Set<string>();
		for (let index = start; index < end; index++) {
			const message = messages[index];
			if (message.role === "branchSummary" || message.role === "compactionSummary") removable = false;
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					groupCalls.add(block.id);
					const result = results.get(block.id);
					if (result?.count !== 1 || result.index < start || result.index >= end) removable = false;
				}
			}
		}
		for (let index = start; removable && index < end; index++) {
			const message = messages[index];
			if (message.role === "toolResult") {
				const range = calls.get(message.toolCallId);
				if (!range || results.get(message.toolCallId)?.count !== 1 || !groupCalls.has(message.toolCallId)) {
					removable = false;
				} else if (range.first < start || range.last >= end) {
					hasExternalCalls = true;
				}
			}
		}
		return { start, end, removable, hasExternalCalls };
	});
	return { groups, validPairing };
}

function isTurnStart(message: ContextMessage): boolean {
	return (
		message.role === "user" ||
		message.role === "custom" ||
		message.role === "bashExecution" ||
		message.role === "branchSummary" ||
		message.role === "compactionSummary"
	);
}

function findLatestUser(messages: readonly ContextMessage[]): number {
	for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.role === "user") return index;
	return -1;
}

function result(
	messages: ContextMessage[],
	beforeEstimatedTokens: number,
	afterEstimatedTokens: number,
	targetEstimatedTokens: number | null,
	removedMessages: number,
	truncatedToolResults: number,
	preservedUnsafeGroups: number,
): ContextSelectionResult {
	return {
		messages,
		beforeEstimatedTokens,
		afterEstimatedTokens,
		targetEstimatedTokens,
		removedMessages,
		truncatedToolResults,
		preservedUnsafeGroups,
	};
}
