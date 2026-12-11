import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { assistantProof, isDocumentResult } from "../knowledge/request-policy.ts";
import { isKnowledgeTool } from "../knowledge/tools.ts";
import { sourceDigest } from "../memory/disclosure.ts";
import type { ContextMessage } from "./contracts.ts";
import {
	independentMemoryResult,
	memorySourceTimestamp,
	rememberedLegacyBoundary,
	resultKey,
} from "./source-history.ts";

type Session = ExtensionContext["sessionManager"];
type Result = Extract<ContextMessage, { role: "toolResult" }>;
export const CONTEXT_ORIGIN = "pi-enhanced-context-origin";
type Origin = {
	taskId: string;
	toolCallId: string;
	toolName: string;
	digest: string;
	taskBranchId?: string | null;
};

export function originOf(entry?: SessionEntry) {
	if (entry?.type !== "custom" || entry.customType !== CONTEXT_ORIGIN) return;
	const data = entry.data as Partial<Origin> | undefined;
	if (typeof data?.toolCallId === "string") return { ...data, toolCallId: data.toolCallId };
}
export function referenceFor(root: string, sessionId: string, taskId: string, entryId: string, digest: string) {
	return `v1:${sourceDigest(JSON.stringify([root, sessionId, taskId, entryId, digest]))}`;
}

interface Candidate {
	reference: string;
	entryId: string;
	originId: string;
	originParentId: string | null;
	resultParentId: string | null;
	resultKey: string;
}

class ReferenceIndex {
	readonly candidates = new Map<string, Candidate>();
	readonly branchIds = new Set<string>();
	private origins = new Map<string, string>();
	private issuers = new Map<string, string | null>();
	private resultIssuers = new Map<string, string | null>();
	private nearestAssistant = new Map<string, string | null>();
	private invalid = false;
	private edits = new Map<number, number>();
	private memoryAt = Infinity;
	private knowledgeAt = Infinity;
	private position = 0;
	private leaf: string | null = null;

	get requiresHistoryScan(): boolean {
		return this.invalid;
	}

	readonly root: string;
	readonly sessionId: string;
	readonly generation: number;
	readonly parentSession?: string;

	constructor(root: string, sessionId: string, generation: number, parentSession?: string) {
		this.root = root;
		this.sessionId = sessionId;
		this.generation = generation;
		this.parentSession = parentSession;
	}
	private appendHistory(session: Session, entry: SessionEntry) {
		const inherited = entry.parentId ? this.nearestAssistant.get(entry.parentId) : null;
		if (this.nearestAssistant.has(entry.id) || inherited === undefined) {
			this.invalid = true;
			this.candidates.clear();
			return;
		}
		this.nearestAssistant.set(
			entry.id,
			entry.type === "message" && entry.message.role === "assistant" ? entry.id : inherited,
		);
		if (entry.type === "message") {
			const message = entry.message;
			this.memoryAt = Math.min(this.memoryAt, memorySourceTimestamp(message));
			if (isDocumentResult(message) || (message.role === "assistant" && assistantProof(message)?.length))
				this.knowledgeAt = Math.min(this.knowledgeAt, message.timestamp);
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") this.issuers.set(block.id, this.issuers.has(block.id) ? null : entry.id);
				}
			}
			if (message.role === "toolResult") {
				const node = inherited ? session.getEntry(inherited) : undefined;
				if (node?.type === "message" && node.message.role === "assistant") {
					const key = resultKey(message);
					const matching = node.message.content.some(
						(block) => block.type === "toolCall" && block.id === message.toolCallId,
					);
					this.resultIssuers.set(key, matching && !this.resultIssuers.has(key) ? node.id : null);
				}
			}
		} else if (entry.type === "context_edit" && entry.replacement) {
			const target = session.getEntry(entry.targetId);
			if (target?.type === "message" && target.message.role === "toolResult") {
				const time = target.message.timestamp;
				this.edits.set(time, Math.max(this.edits.get(time) ?? -Infinity, Date.parse(entry.timestamp)));
			}
		} else if (
			(entry.type === "branch_summary" && !session.getEntry(entry.fromId)) ||
			(entry.type === "compaction" && this.parentSession)
		) {
			const time = Date.parse(entry.timestamp);
			this.memoryAt = Math.min(this.memoryAt, time);
			this.knowledgeAt = Math.min(this.knowledgeAt, time);
		}
	}

	independent(ctx: Pick<ExtensionContext, "sessionManager">, result: Result) {
		const { sessionManager: session } = ctx;
		const issuer = this.issuers.get(result.toolCallId);
		if (issuer === null || isKnowledgeTool(result.toolName) || isDocumentResult(result)) return false;
		const entry = issuer ? session.getEntry(issuer) : undefined;
		const call = entry?.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
		if (issuer && !call?.content.some((block) => block.type === "toolCall" && block.id === result.toolCallId))
			return false;
		const proof = call && assistantProof(call);
		if (!(proof?.length === 0 || (call?.timestamp ?? result.timestamp) < this.knowledgeAt)) return false;
		const at = Math.min(this.memoryAt, rememberedLegacyBoundary(ctx) ?? Infinity);
		const parentId = this.resultIssuers.get(resultKey(result));
		const parent = parentId ? session.getEntry(parentId) : undefined;
		const assistant = parent?.type === "message" && parent.message.role === "assistant" ? parent.message : undefined;
		if (parentId && !assistant?.content.some((block) => block.type === "toolCall" && block.id === result.toolCallId))
			return false;
		const edit = this.edits.get(result.timestamp);
		return independentMemoryResult(
			result,
			parentId === null ? null : assistant,
			at,
			edit !== undefined && !(edit < at),
		);
	}

	private appendBranch(entry: SessionEntry) {
		this.branchIds.add(entry.id);
		const origin = originOf(entry);
		if (origin) this.origins.set(origin.toolCallId, entry.id);
		if (entry.type !== "message" || entry.message.role !== "toolResult") return;
		const originId = this.origins.get(entry.message.toolCallId);
		this.origins.delete(entry.message.toolCallId);
		return originId;
	}

	update(session: Session, length: number, at: (index: number) => SessionEntry | undefined) {
		if (this.invalid) return;
		for (; this.position < length; this.position++) {
			if (this.invalid) return;
			const entry = at(this.position);
			if (entry) this.appendHistory(session, entry);
		}
		if (this.invalid) return;
		const leaf = session.getLeafId();
		if (this.leaf === leaf) return;
		const suffix: SessionEntry[] = [];
		let id = leaf;
		while (id && id !== this.leaf) {
			const entry = session.getEntry(id);
			if (!entry || suffix.length >= length) {
				this.invalid = true;
				this.candidates.clear();
				return;
			}
			suffix.push(entry);
			id = entry.parentId;
		}
		if (id !== this.leaf) {
			this.origins.clear();
			this.branchIds.clear();
			this.candidates.clear();
		}
		for (const entry of suffix.reverse()) {
			const originId = this.appendBranch(entry);
			if (!originId) continue;
			const originEntry = session.getEntry(originId);
			const origin = originOf(originEntry);
			if (!originEntry || entry.type !== "message" || entry.message.role !== "toolResult") continue;
			if (!origin || typeof origin.taskId !== "string" || typeof origin.digest !== "string") continue;
			const reference = referenceFor(this.root, this.sessionId, origin.taskId, entry.id, origin.digest);
			this.candidates.set(reference, {
				reference,
				entryId: entry.id,
				originId,
				resultKey: resultKey(entry.message),
				resultParentId: entry.parentId,
				originParentId: originEntry.parentId,
			});
		}
		this.leaf = leaf;
	}
}

const indexes = new WeakMap<Session, ReferenceIndex>();

export function referenceIndex(session: Session, root: string) {
	const state = session.getHistoryState?.();
	if (!state || !session.getEntryAt) return;
	const sessionId = session.getSessionId();
	const parentSession = session.getHeader()?.parentSession;
	let index = indexes.get(session);
	if (
		!index ||
		index.root !== root ||
		index.sessionId !== sessionId ||
		index.generation !== state.generation ||
		index.parentSession !== parentSession
	) {
		index = new ReferenceIndex(root, sessionId, state.generation, parentSession);
		indexes.set(session, index);
	}
	index.update(session, state.length, (position) => session.getEntryAt!(position));
	return index;
}
