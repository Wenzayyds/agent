import { realpathSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentKnowledgePageText, independentContextResults } from "../knowledge/request-policy.ts";
import { isKnowledgeTool, KNOWLEDGE_SEARCH } from "../knowledge/tools.ts";
import {
	MEMORY_SEARCH_TOOL,
	type MemoryAccess,
	memoryReferences,
	object,
	resultText,
	sourceDigest,
} from "../memory/disclosure.ts";
import { renderMemoryToolResult } from "../memory/interaction.ts";
import { redactMemoryOutput } from "../memory/output-safety.ts";
import type { ContextMessage } from "./contracts.ts";
import { CONTEXT_RESTORE, independentMemoryResults, type PageReference, resultKey } from "./source-history.ts";
import { knowledgeOnlyPaging } from "./source-registry.ts";

import { originOf, referenceFor, referenceIndex } from "./reference-index.ts";
export { CONTEXT_ORIGIN } from "./reference-index.ts";
export { CONTEXT_RESTORE } from "./source-history.ts";
export const MAX_RESTORE_CHARACTERS = 4_000;

type Result = Extract<ContextMessage, { role: "toolResult" }>;
type TextBlock = Result["content"][number];

export function contextOrigin(
	content: readonly TextBlock[],
	limit: number,
	taskId: string,
	toolCallId: string,
	toolName: string,
	taskBranchId?: string | null,
) {
	const text = resultText([...content]);
	if (text === undefined || text.length <= limit) return undefined;
	return { taskId, toolCallId, toolName, digest: sourceDigest(text), taskBranchId };
}

type ContextScope = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "sessionManager">;
export interface StoredToolResult {
	reference: string;
	entryId: string;
	message: Result;
	text: string;
}

function currentResultText(
	ctx: ContextScope,
	message: Result,
	access: MemoryAccess | undefined,
	independent: (message: Result) => boolean,
) {
	if (knowledgeOnlyPaging.has(ctx.sessionManager) && !isKnowledgeTool(message.toolName)) return;
	if (message.toolName === MEMORY_SEARCH_TOOL) {
		const references = memoryReferences(message.details);
		if (access && references?.length) {
			const rows = references.flatMap((reference) => access.read(reference) ?? []);
			if (rows.length === references.length)
				return renderMemoryToolResult(rows, ctx.cwd, object(message.details)?.retrieval);
		}
	} else if (isKnowledgeTool(message.toolName)) {
		if (access) return currentKnowledgePageText(ctx as ExtensionContext, message);
	} else if (independent(message)) {
		return resultText(message.content);
	}
}

/** Resolve the active ancestry from raw history. A last-wins lookup cannot prove identity. */
function verifiedActiveBranch(session: ContextScope["sessionManager"]) {
	const entries = new Map<string, ReturnType<typeof session.getEntries>[number] | null>();
	for (const entry of session.getEntries()) {
		entries.set(entry.id, entries.has(entry.id) ? null : entry);
	}
	const branch = [];
	const seen = new Set<string>();
	for (let id = session.getLeafId(); id !== null; ) {
		const entry = entries.get(id);
		if (!entry || seen.has(id)) return undefined;
		seen.add(id);
		branch.push(entry);
		id = entry.parentId;
	}
	return branch.reverse();
}

export function storedResults(
	ctx: ContextScope,
	taskId: string,
	access?: MemoryAccess,
	onlyReference?: string,
): StoredToolResult[] {
	const session = ctx.sessionManager;
	if (!ctx.isProjectTrusted() || !session.getSessionFile() || (access && access.task?.taskId !== taskId)) return [];
	const root = realpathSync.native(ctx.cwd);
	if (root !== realpathSync.native(session.getCwd())) return [];
	const index = referenceIndex(session, root);
	const results: StoredToolResult[] = [];
	if (index && !index.requiresHistoryScan) {
		const target = onlyReference && index.candidates.get(onlyReference);
		const candidates = onlyReference ? (target ? [target] : []) : index.candidates.values();
		for (const candidate of candidates) {
			const originEntry = session.getEntry(candidate.originId);
			const origin = originOf(originEntry);
			const entry = session.getEntry(candidate.entryId);
			if (
				!origin ||
				origin.taskId !== taskId ||
				entry?.type !== "message" ||
				entry.message.role !== "toolResult" ||
				originEntry?.parentId !== candidate.originParentId ||
				entry.parentId !== candidate.resultParentId ||
				resultKey(entry.message) !== candidate.resultKey ||
				!index.branchIds.has(entry.id) ||
				!index.branchIds.has(candidate.originId) ||
				(origin.taskBranchId && !index.branchIds.has(origin.taskBranchId))
			)
				continue;
			const message = entry.message;
			if (
				typeof origin.digest !== "string" ||
				message.toolName !== origin.toolName ||
				message.toolCallId !== origin.toolCallId ||
				referenceFor(root, session.getSessionId(), taskId, entry.id, origin.digest) !== candidate.reference
			)
				continue;
			const text = currentResultText(ctx, message, access, (result) => index.independent(ctx, result));
			if (text !== undefined && sourceDigest(text) === origin.digest)
				results.push({ reference: candidate.reference, entryId: entry.id, message, text });
		}
		return results;
	}

	// An invalid index and an older host both require a fresh, unambiguous active chain.
	const branch = verifiedActiveBranch(session);
	if (!branch) return [];
	const branchIds = new Set(branch.map(({ id }) => id));
	const origins = new Map<string, NonNullable<ReturnType<typeof originOf>>>();
	const independentKnowledge = independentContextResults(ctx);
	const independentMemory = independentMemoryResults(ctx);
	for (const entry of branch) {
		const originData = originOf(entry);
		if (originData) origins.set(originData.toolCallId, originData);
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message;
		const origin = origins.get(message.toolCallId);
		origins.delete(message.toolCallId);
		if (
			origin?.taskId !== taskId ||
			typeof origin.digest !== "string" ||
			origin.toolName !== message.toolName ||
			(origin.taskBranchId && !branchIds.has(origin.taskBranchId))
		)
			continue;
		const reference = referenceFor(root, session.getSessionId(), taskId, entry.id, origin.digest);
		if (onlyReference && onlyReference !== reference) continue;
		const text = currentResultText(
			ctx,
			message,
			access,
			(result) => independentKnowledge(result) && independentMemory(result),
		);
		if (text !== undefined && sourceDigest(text) === origin.digest)
			results.push({ reference, entryId: entry.id, message, text });
	}
	return results;
}
export function contextReferences(ctx: ContextScope, taskId: string): string[] {
	return storedResults(ctx, taskId)
		.slice(-20)
		.map(({ reference }) => reference);
}

export function restoreContextPage(
	ctx: ExtensionContext,
	taskId: string,
	reference: string,
	offset = 0,
	limit = MAX_RESTORE_CHARACTERS,
	access?: MemoryAccess,
	audience: PageReference["audience"] = "tool",
) {
	if (
		!/^v1:[a-f0-9]{64}$/u.test(reference) ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_RESTORE_CHARACTERS
	)
		throw new Error("Invalid context reference or page range");
	const stored = storedResults(ctx, taskId, access, reference)[0];
	if (!stored) throw new Error("Context reference is unavailable in this task and session");
	const text = redactMemoryOutput(stored.text, ctx.cwd);
	if (offset >= text.length) throw new Error("Context offset is outside the stored result");
	const end = Math.min(offset + limit, text.length);
	const page = text.slice(offset, end);
	const proof: PageReference = {
		kind: "context-page",
		audience,
		reference,
		taskId,
		offset,
		limit,
		digest: sourceDigest(page),
	};
	return {
		text: page,
		nextOffset: end < text.length ? end : null,
		totalCharacters: text.length,
		knowledgeCandidates: stored.message.toolName === KNOWLEDGE_SEARCH,
		proof,
	};
}

export function contextPageText(page: ReturnType<typeof restoreContextPage>, header: string): string {
	const advisory = page.knowledgeCandidates
		? "[Knowledge search candidates; verify the source before using them as evidence.]\n"
		: "";
	return `${header}\n${advisory}${page.text}`;
}
