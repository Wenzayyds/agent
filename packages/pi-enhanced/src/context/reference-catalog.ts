import { estimateContextMessages, resolveContextTarget } from "./budget.ts";
import type { ContextMessage, ToolOutputProtection } from "./contracts.ts";
import { selectPreparedContext, type SelectContextOptions } from "./selector.ts";
import { CONTEXT_RESTORE } from "./source-history.ts";
import { REFERENCE_CATALOG_TYPE } from "./source-registry.ts";
import { sourceDigest } from "../memory/disclosure.ts";
import type { StoredToolResult } from "./offload.ts";
import type { processToolOutputs } from "./tool-output.ts";

type Prepared = ReturnType<typeof processToolOutputs>;
type Options = Omit<SelectContextOptions, "toolOutput">;

/** A request-local directory. Identity and authorization still come from persisted, verified origins. */
export function selectWithReferenceCatalog(
	view: Prepared,
	options: Options,
	before: number,
	limits?: { maxEntries: number; maxCharacters: number; taskRevision?: number; taskId?: string; historical?: readonly StoredToolResult[]; minimumSourceCharacters?: number },
): { selection: ReturnType<typeof selectPreparedContext>; protections: ToolOutputProtection[]; catalog?: ContextMessage } {
	const original = () => ({ selection: selectPreparedContext(view, options, before), protections: [] });
	if (!limits?.maxEntries) return original();
	const target = resolveContextTarget({ ...options.budget, contextWindow: options.contextWindow });
	if (target === null) return original();

	const entries = new Map<string, ToolOutputProtection>();
	const substitute = new Set<string>();
	let content = "Historical references for this task. Read a page using " + CONTEXT_RESTORE + " and the reference below.";
	const add = (item: ToolOutputProtection, characters: number | undefined) => {
		if (!item.entryId || !item.taskId || item.hostRestore || !item.reference || entries.has(item.reference) ||
			!Number.isSafeInteger(characters) || !/^[a-zA-Z0-9_-]{1,64}$/u.test(item.toolName) ||
			!/^v1:[a-f0-9]{64}$/u.test(item.reference)) return false;
		const line = "\n- " + item.reference + " | " + item.toolName + " | " + characters + " chars";
		if (content.length + line.length > limits.maxCharacters) return false;
		entries.set(item.reference, item);
		content += line;
		return true;
	};
	const lastResult = options.compact ? view.messages.findLastIndex(m => m.role === "toolResult") : -1;
	for (let i = view.messages.length - 1; i >= 0 && entries.size < limits.maxEntries; i--) {
		if (i === lastResult) continue;
		const state = view.states.get(view.messages[i]);
		const item = state?.protection;
		if (state?.catalogEligible && item && add(item, state.originalCharacters))
			substitute.add(item.reference!);
	}
	// A Session compaction can already have removed the old pair from this view.
	// Reuse the authorized registry result supplied by the caller, never raw history.
	if (entries.size < limits.maxEntries && limits.taskId && limits.historical?.length) {
		const visible = new Set(view.messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []));
		for (let i = limits.historical.length - 1; i >= 0 && entries.size < limits.maxEntries; i--) {
			const source = limits.historical[i];
			const {toolCallId, toolName} = source.message;
			if (visible.has(toolCallId) || source.text.length <= (limits.minimumSourceCharacters ?? 0) || toolName === "finish_repair")
				continue;
			add({ reference: source.reference, entryId: source.entryId, toolCallId, toolName, taskId: limits.taskId, textDigest: "" },
				source.text.length);
		}
	}
	if (!entries.size) return original();
	const catalog: ContextMessage = {
		role: "custom", customType: REFERENCE_CATALOG_TYPE, display: false, content,
		timestamp: view.messages.at(-1)?.timestamp ?? 0,
	};
	const cost = estimateContextMessages([catalog]);
	if (!Number.isSafeInteger(cost) || cost <= 0 || cost >= target) return original();
	const selection = selectPreparedContext(view, {
		...options,
		budget: { ...options.budget, maximumEstimatedTokens: target - cost },
		catalogReferences: substitute,
	}, before);
	const kept = new Set(selection.messages);
	if (entries.size === substitute.size && !view.messages.some(message => {
		const state = view.states.get(message);
		return state?.catalogEligible && substitute.has(state.protection?.reference ?? "") && !kept.has(message);
	})) return original();

	// Insert outside assistant/tool groups. Recheck physical message cost before relying on the substitute.
	const messages = [catalog, ...selection.messages];
	const after = estimateContextMessages(messages);
	if (!Number.isFinite(after) || after > target) return original();
	const textDigest = sourceDigest(content);
	return {
		catalog,
		selection: { ...selection, messages, afterEstimatedTokens: after, targetEstimatedTokens: target },
		protections: [...entries.values()].map(item => ({
			...item, carrier: "catalog" as const, textDigest, taskRevision: limits.taskRevision,
		})),
	};
}
