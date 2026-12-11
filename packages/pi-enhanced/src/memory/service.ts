import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { AnswerEvidence } from "./answer-evidence.ts";
import type { KnowledgeService } from "../knowledge/service.ts";
import type { DocumentDisclosure } from "../knowledge/tools.ts";
import {
	CORE_MEMORY_NAMES,
	type CoreMemoryDocument,
	type CoreMemoryName,
	type CoreMemoryWriteResult,
	type FileEvidenceInput,
	inferMemoryScope,
	inferMemoryType,
	isVisibleVerifiedMemory,
	MAINTENANCE_ACTIONS,
	MAX_MEMORY_QUERY_LENGTH,
	type MaintenanceProposal,
	MEMORY_CATEGORIES,
	MEMORY_KINDS,
	MEMORY_LIFECYCLES,
	MEMORY_OUTCOMES,
	MEMORY_SOURCE_TYPES,
	MEMORY_STATUSES,
	MEMORY_TYPES,
	type MemoryCategory,
	type MemoryChange,
	type MemoryData,
	type MemoryDoctorReport,
	type MemoryKind,
	type MemoryLifecycle,
	type MemoryRecord,
	type MemoryScope,
	type MemoryStatus,
	type MemoryType,
	type MemoryVisibility,
	matchesMemoryQuery,
	matchesMemoryScope,
	type NewMemoryInput,
	type ProjectScope,
	parseTaskDreamSource,
	recordScope,
	type ScopedSearchQuery,
	sameMemoryRevision,
	type VerifiedMemorySnapshot,
} from "./contracts.ts";
import { CoreMemoryStore } from "./core-memory.ts";
import { type DreamModel, dreamBatches, parseDream } from "./dream-consolidation.ts";
import { MemoryError } from "./errors.ts";
import { type GovernancePlan, type MemoryGovernanceConfig, planMemoryGovernance } from "./governance.ts";
import { type LocalMemoryProvider, scopedContentHash } from "./provider.ts";
import { openLocalMemoryProvider } from "./storage.ts";

const DREAM_SUMMARY = "dream-summary:";
const MAX_CONTENT_LENGTH = 8_000;
const DREAM_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const WORKING_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_SOURCE_REF_LENGTH = 1_000;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const MAX_VERIFIED_SNAPSHOT_RECORDS = 2_000;
const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 64;
const MAX_CONDITION_LENGTH = 96;
const MAX_SUBJECT_KEY_LENGTH = 200;
const KNOWLEDGE_PREFIX = "knowledge-chunk:";
const KNOWLEDGE_SOURCE = /^knowledge-chunk:([a-f0-9]{64}):([1-9]\d*):([a-f0-9]{64})$/u;

const SECRET_PATTERNS = [
	/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
	/\bghp_[A-Za-z0-9]{30,}\b/u,
	/\bgithub_pat_[A-Za-z0-9_]{30,}\b/u,
	/\bsk-[A-Za-z0-9_-]{20,}\b/u,
	/\b(?:api[_-]?key|token|secret)\s*[:=]\s*["']?[A-Za-z0-9_./+-]{12,}/iu,
];

export type MemoryReviewAction = "reject" | "mark_stale" | "restore_candidate";

function dreamOrigins(record: MemoryRecord) {
	return record.sources.flatMap(({ ref }) => {
		const origin = parseTaskDreamSource(ref);
		return origin ? [origin] : [];
	});
}

function summarizeTaskExperience(record: MemoryRecord): string {
	// Extract only words already verified in the cited file. Never copy task logs or raw model messages.
	return record.content.slice(0, 500).trimEnd();
}

export class MemoryService {
	readonly scope: ProjectScope;
	readonly searchStatus: LocalMemoryProvider["searchStatus"];
	readonly vectorOutbox: LocalMemoryProvider["vectorOutbox"];
	private readonly provider: LocalMemoryProvider;
	private readonly coreMemory: CoreMemoryStore;
	private readonly knowledge?: () => KnowledgeService | undefined;
	private closed = false;

	constructor(scope: ProjectScope, provider: LocalMemoryProvider, knowledge?: () => KnowledgeService | undefined) {
		this.scope = scope;
		this.knowledge = knowledge;
		this.provider = provider;
		this.vectorOutbox = provider.vectorOutbox;
		this.coreMemory = new CoreMemoryStore(scope);
		this.searchStatus = provider.searchStatus;
		provider.initializeDreamReview((record) => {
			if (dreamOrigins(record).length) return this.derivedConflicts(record);
			return record.scope?.kind === "task" ? this.subjectConflicts(record.scope.id, record) : [];
		});
	}

	async saveCandidate(input: NewMemoryInput): Promise<MemoryRecord> {
		if (parseTaskDreamSource(input.source?.ref ?? "")) throw validationError("Reserved Task Dream source");
		if (input.source?.ref?.trim().startsWith(DREAM_SUMMARY)) throw validationError("Reserved Dream summary source");
		if (input.source?.ref?.trim().startsWith(KNOWLEDGE_PREFIX)) throw validationError("Reserved document source");
		return this.saveCandidateRecord(input);
	}

	async saveUserPreference(
		input: NewMemoryInput,
		ctx: ExtensionCommandContext,
		isCurrent: () => boolean,
	): Promise<MemoryRecord | undefined> {
		if (!ctx.hasUI) throw validationError("Interactive user confirmation is unavailable");
		if (
			input.source.type !== "user" ||
			input.metadata?.category !== "preference" ||
			(input.type !== undefined && input.type !== "preference") ||
			parseTaskDreamSource(input.source.ref.trim()) ||
			input.source.ref.trim().startsWith(DREAM_SUMMARY) ||
			input.source.ref.trim().startsWith(KNOWLEDGE_PREFIX)
		)
			throw validationError("Expected an explicit user preference");
		const sessionId = ctx.sessionManager.getSessionId();
		const checkSession = () => {
			if (!isCurrent() || !ctx.isProjectTrusted() || ctx.sessionManager.getSessionId() !== sessionId)
				throw new MemoryError("MEMORY_RUNTIME_CLOSED", "Project or session changed");
		};
		checkSession();
		const key = input.metadata.subjectKey?.trim();
		const value = typeof input.data?.value === "string" ? input.data.value.trim() : input.data?.value;
		const content = validateContent(input.content);
		const detail = key ? `\n${key} = ${value}` : "";
		if (
			!(await ctx.ui.confirm(
				"保存项目偏好",
				`${content}${detail}\n来源：${input.source.ref}\n保存后将在本项目后续会话中生效。`,
			))
		)
			return;
		const checkPreference = (existing: MemoryRecord) => {
			if (
				existing.content !== content ||
				existing.subjectKey !== key ||
				existing.data?.value !== value ||
				existing.lifecycle !== "active" ||
				!["candidate", "verified", "stale"].includes(existing.status) ||
				!existing.sources.every((source) => source.type === "user")
			)
				throw validationError("Existing preference requires review");
		};
		const current = await this.saveCandidateRecord(
			{ ...input, scope: { kind: "project" } },
			undefined,
			checkSession,
			checkPreference,
		);
		checkPreference(current);
		if (
			current.status === "verified" &&
			current.verifications.some(
				(item) => item.type === "user_confirmed" && item.verifiedContentRevision === current.contentRevision,
			)
		)
			return current;
		return this.confirmUserRecord(current, sessionId, checkSession);
	}

	async saveFactFromRead(proof: DocumentDisclosure, checkSession: () => void): Promise<MemoryRecord> {
		const ref = `${KNOWLEDGE_PREFIX}${proof.documentId}:${proof.revision}:${proof.chunkId}`;
		const read = () => {
			checkSession();
			const match = this.readKnowledgeSource(ref);
			if (!match || match.document.corpusId !== proof.corpusId)
				throw validationError("Document evidence is unavailable");
			return match;
		};
		const match = read();
		const content = match.chunk.content.trim();
		const commit = match.document.contentHash;
		const check = () => {
			const current = read();
			if (current.document.contentHash !== commit || current.chunk.content.trim() !== content)
				throw validationError("Document evidence changed");
			this.provider.checkSubjectCoverage(undefined);
		};
		const checkRecord = (existing: MemoryRecord) => {
			if (
				existing.lifecycle !== "active" ||
				!["verified", "candidate"].includes(existing.status) ||
				existing.content !== content ||
				existing.sources.length !== 1 ||
				existing.sources[0]?.ref !== ref ||
				existing.sources[0]?.commit !== commit
			)
				throw validationError("Existing memory has different evidence or requires review");
		};
		const record = await this.saveCandidateRecord(
			{
				type: "semantic",
				kind: "fact",
				scope: { kind: "project" },
				content,
				source: { type: "file", ref, commit },
			},
			undefined,
			check,
			checkRecord,
		);
		checkRecord(record);
		if (record.status === "verified") return record;
		const now = Date.now();
		return this.provider.setStatus({
			id: record.id,
			status: "verified",
			expectedRevision: record.revision,
			now,
			validateSource: check,
			verification: {
				id: randomUUID(),
				type: "file_observed",
				evidenceRef: ref,
				evidenceVersion: commit,
				verifiedAt: now,
			},
		});
	}

	private readKnowledgeSource(ref: string) {
		const parsed = KNOWLEDGE_SOURCE.exec(ref);
		try {
			const knowledge = this.knowledge?.();
			if (parsed && knowledge?.projectId === this.scope.projectId)
				return knowledge.currentFactChunk(parsed[1]!, Number(parsed[2]), parsed[3]!);
		} catch {
			// A disabled store, changed source or withdrawn grant makes this proof unavailable.
		}
		return undefined;
	}

	private async saveCandidateRecord(
		input: NewMemoryInput,
		derivation?: { id: string; revision: number; reason: string },
		validateSource?: () => void,
		validateExisting?: (record: MemoryRecord) => void,
		afterSave?: (id: string) => void,
	): Promise<MemoryRecord> {
		this.assertOpen();
		if (!MEMORY_KINDS.includes(input.kind)) throw validationError("Unsupported memory kind");
		if (!input.source || !MEMORY_SOURCE_TYPES.includes(input.source.type))
			throw validationError("Unsupported memory source type");
		const content = validateContent(input.content);
		const sourceRef = validateText(input.source.ref, "Source reference", MAX_SOURCE_REF_LENGTH);
		const now = Date.now();
		const metadata = validateMetadata(input.metadata);
		const inferredScope = inferMemoryScope([{ ref: sourceRef }], metadata.category);
		const scope = validateMemoryScope(input.scope === undefined ? inferredScope : input.scope);
		const type =
			input.type === undefined ? inferMemoryType(input.kind, metadata.category, scope?.kind === "task") : input.type;
		if (!MEMORY_TYPES.includes(type)) throw validationError("Unsupported memory type");
		if (inferredScope?.kind === "task" && (scope?.kind !== "task" || scope.id !== inferredScope.id))
			throw validationError("Task source does not match the memory scope");
		if (type === "working" && scope?.kind !== "session" && (input.type !== undefined || input.scope !== undefined))
			throw validationError("Working memory requires a session scope");
		if (input.type === "preference" && (!metadata.subjectKey || input.data?.value === undefined))
			throw validationError("Structured preference requires a subject key and value");
		const data = validateMemoryData(type, input.data);
		if (type === "working" && metadata.validUntil === undefined)
			metadata.validUntil = Math.min(
				Number.MAX_SAFE_INTEGER,
				Math.max(now, metadata.validFrom ?? 0) + WORKING_TTL_MS,
			);
		return this.provider.saveCandidate(
			{
				derivation,
				type,
				scope,
				data,
				kind: input.kind,
				content,
				normalizedContent: normalizeMemoryText(content),
				contentHash:
					scope?.kind === "project" && (derivation || sourceRef.startsWith(DREAM_SUMMARY))
						? createHash("sha256")
								.update(
									JSON.stringify([
										normalizeMemoryText(content),
										input.kind,
										type,
										metadata.subjectKey,
										derivation ? [derivation.id, derivation.revision] : sourceRef,
									]),
								)
								.digest("hex")
						: scopedContentHash(normalizeMemoryText(content), input.kind, type, scope, data?.taskId),
				source: {
					type: input.source.type,
					ref: sourceRef,
					...(input.source.commit ? { commit: validateText(input.source.commit, "Source commit", 200) } : {}),
					observedAt: now,
				},
				now,
				metadata,
			},
			validateSource,
			validateExisting,
			afterSave,
		);
	}

	async search(query: ScopedSearchQuery): Promise<MemoryRecord[]> {
		this.assertOpen();
		const preferenceKey =
			query.preferenceKey === undefined
				? undefined
				: validateText(query.preferenceKey, "Preference key", MAX_SUBJECT_KEY_LENGTH);
		const text =
			query.text === "" && (preferenceKey || (query.types?.length === 1 && query.types[0] === "working"))
				? ""
				: validateText(query.text, "Search query", MAX_MEMORY_QUERY_LENGTH);
		if (query.conditions && (!Array.isArray(query.conditions) || query.conditions.length > 32))
			throw validationError("Search conditions are invalid");
		const conditions = query.conditions?.map((tag) => validateText(tag, "Search condition", MAX_CONDITION_LENGTH));
		if (query.order !== undefined && !["recent", "successful", "relevance", "priority"].includes(query.order))
			throw validationError("Search order is invalid");
		if (query.episodeOutcome !== undefined && !MEMORY_OUTCOMES.includes(query.episodeOutcome))
			throw validationError("Search episode outcome is invalid");
		for (const timestamp of [query.occurredAfter, query.occurredBefore]) {
			if (timestamp !== undefined && (!Number.isSafeInteger(timestamp) || timestamp < 0))
				throw validationError("Search episode time is invalid");
		}
		if (
			query.occurredAfter !== undefined &&
			query.occurredBefore !== undefined &&
			query.occurredAfter >= query.occurredBefore
		)
			throw validationError("Search episode time range is empty");
		const statuses = query.statuses ?? ["verified"];
		if (statuses.length === 0) throw validationError("At least one memory status is required");
		if (statuses.some((status) => !MEMORY_STATUSES.includes(status)))
			throw validationError("Unsupported memory status");
		if (query.kinds?.some((kind) => !MEMORY_KINDS.includes(kind))) throw validationError("Unsupported memory kind");
		if (query.sourceTypes?.some((source) => !MEMORY_SOURCE_TYPES.includes(source))) {
			throw validationError("Unsupported memory source type");
		}
		if (query.categories?.some((category) => !MEMORY_CATEGORIES.includes(category))) {
			throw validationError("Unsupported memory category");
		}
		if (query.lifecycles?.some((lifecycle) => !MEMORY_LIFECYCLES.includes(lifecycle))) {
			throw validationError("Unsupported memory lifecycle");
		}
		if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) {
			throw validationError("Search limit must be a positive integer");
		}
		const limit = Math.min(query.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
		if (query.types?.some((type) => !MEMORY_TYPES.includes(type))) throw validationError("Unsupported memory type");
		const providerQuery = {
			...query,
			visibility: query.visibility ?? {},
			text,
			preferenceKey,
			conditions,
			limit,
			statuses,
			...(query.kinds ? { kinds: query.kinds } : {}),
			...(query.sourceTypes ? { sourceTypes: query.sourceTypes } : {}),
			...(query.categories ? { categories: query.categories } : {}),
			...(query.lifecycles ? { lifecycles: query.lifecycles } : {}),
		};
		const originalQuestion = query.originalQuestion === undefined ? text :
			validateText(query.originalQuestion, "Original question", MAX_MEMORY_QUERY_LENGTH);
		const evidence = query.automatic && !preferenceKey ? new AnswerEvidence(originalQuestion) : undefined;
		let preferred = false;
		return this.provider.search(providerQuery, (row) => {
			const allowed = (record: MemoryRecord) =>
				matchesMemoryScope(record, query.visibility) && matchesMemoryQuery(record, providerQuery);
			if (!allowed(row)) return null;
			if (row.status === "verified") {
				const seen = new Set<string>();
				while (this.hiddenByDreamAlias(row, query.visibility?.taskId)) {
					if (seen.has(row.id) || this.modelReview(row, query.visibility?.taskId, true).state !== "current")
						return null;
					seen.add(row.id);
					const target = this.provider.getCurrent(this.provider.dreamAlias(row)!.id);
					if (!target || !allowed(target)) return null;
					row = target;
				}
				if (!this.isTrustedForModel(row, query.visibility?.taskId) || (evidence && !evidence.accepts(row))) return null;
				if (row.type === "preference" && row.subjectKey === (preferenceKey ?? text)) {
					if (preferred) return null;
					preferred = true;
				}
			}
			return row;
		});
	}

	async list(
		options: {
			limit?: number;
			kinds?: MemoryKind[];
			statuses?: MemoryStatus[];
			categories?: MemoryCategory[];
			lifecycles?: MemoryLifecycle[];
		} = {},
	): Promise<MemoryRecord[]> {
		this.assertOpen();
		if (
			options.limit !== undefined &&
			(!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 50)
		)
			throw validationError("List limit is invalid");
		return this.provider.list({ ...options, limit: options.limit ?? 20 });
	}

	async get(id: string): Promise<MemoryRecord | null> {
		this.assertOpen();
		return this.provider.get(validateId(id));
	}

	async getVerified(id: string): Promise<MemoryRecord | null> {
		const record = await this.get(id);
		return record?.status === "verified" && this.isTrustedForModel(record) ? record : null;
	}

	indexCandidates(after: string, limit: number): MemoryRecord[] {
		this.assertOpen();
		return this.provider.indexCandidates(after, limit);
	}

	hasValidEvidence(record: MemoryRecord): boolean {
		return record.status === "verified" && this.isTrustedForModel(record);
	}

	async getVisible(id: string, visibility?: MemoryVisibility): Promise<MemoryRecord | null> {
		return this.getVisibleNow(id, visibility);
	}

	getVisibleNow(id: string, visibility?: MemoryVisibility): MemoryRecord | null {
		this.assertOpen();
		return this.provider.withReadSnapshot(() => {
			try {
				const current = this.provider.getCurrent(validateId(id));
				return current &&
					isVisibleVerifiedMemory(current, visibility) &&
					this.isTrustedForModel(current, visibility?.taskId)
					? current
					: null;
			} catch (error) {
				if (error instanceof MemoryError && error.code === "MEMORY_REVIEW_REQUIRED") return null;
				throw error;
			}
		});
	}

	async listVerifiedSnapshot(
		limit = MAX_VERIFIED_SNAPSHOT_RECORDS,
		query?: ScopedSearchQuery,
	): Promise<VerifiedMemorySnapshot> {
		this.assertOpen();
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_VERIFIED_SNAPSHOT_RECORDS) {
			throw validationError("Verified snapshot limit is invalid");
		}
		const records = await this.provider.listVerified(limit + 1, query);
		return {
			records: records.slice(0, limit).filter((record) => this.isTrustedForModel(record, query?.visibility?.taskId)),
			truncated: records.length > limit,
		};
	}

	getCore(name: CoreMemoryName): CoreMemoryDocument | null {
		this.assertOpen();
		return this.coreMemory.get(name);
	}

	createCore(name: CoreMemoryName, content: string): CoreMemoryWriteResult {
		this.assertOpen();
		return this.coreMemory.create(name, content);
	}

	updateCore(name: CoreMemoryName, content: string): CoreMemoryWriteResult {
		this.assertOpen();
		return this.coreMemory.update(name, content);
	}

	deleteCore(name: CoreMemoryName): void {
		this.assertOpen();
		this.coreMemory.delete(name);
	}

	async updateContent(
		id: string,
		content: string,
		expectedRevision: number,
		data?: MemoryData,
		change?: MemoryChange,
	): Promise<MemoryRecord> {
		this.assertOpen();
		const memoryId = validateId(id);
		validateRevision(expectedRevision);
		const current = await this.require(memoryId);
		if (current.revision !== expectedRevision) throw revisionConflict();
		if (dreamOrigins(current).length || current.sources.some((s) => s.ref.startsWith(DREAM_SUMMARY)))
			throw validationError("Task Dream content is fixed to its source revision");
		if (current.sources.some(({ ref }) => ref.startsWith(KNOWLEDGE_PREFIX)))
			throw validationError("Document facts are fixed to the cited source");
		const validated = validateContent(content);
		const normalized = normalizeMemoryText(validated);
		const type = current.type ?? inferMemoryType(current.kind, current.category);
		const structured = validateMemoryData(type, data);
		if (
			current.data?.value !== undefined &&
			(structured !== undefined || normalized !== normalizeMemoryText(current.content)) &&
			structured?.value === undefined
		)
			throw validationError("Structured preference requires a value");
		if (structured && current.type === "working" && current.data?.taskId !== structured.taskId)
			throw validationError("Working memory task binding cannot be changed by a content edit");
		if (
			normalized === normalizeMemoryText(current.content) &&
			(structured === undefined || JSON.stringify(structured) === JSON.stringify(current.data ?? {}))
		)
			return current;
		const source = change?.source ?? current.sources[0];
		if (
			!source ||
			!MEMORY_SOURCE_TYPES.includes(source.type) ||
			parseTaskDreamSource(source.ref) ||
			source.ref.trim().startsWith(DREAM_SUMMARY) ||
			source.ref.trim().startsWith(KNOWLEDGE_PREFIX)
		)
			throw validationError("A revision requires a traceable source");
		const reason = change
			? validateContent(validateText(change.reason, "Change reason", 500))
			: "Existing caller revision using the recorded source";
		const now = Date.now();
		return this.provider.updateContent({
			change: {
				source: {
					type: source.type,
					ref: validateText(source.ref, "Source reference", MAX_SOURCE_REF_LENGTH),
					...(source.commit ? { commit: validateText(source.commit, "Source commit", 200) } : {}),
					observedAt: now,
				},
				reason,
			},
			id: memoryId,
			content: validated,
			normalizedContent: normalized,
			contentHash: scopedContentHash(normalized, current.kind, type, recordScope(current), current.data?.taskId),
			data: structured,
			expectedRevision,
			now: Date.now(),
		});
	}

	private dreamInput(record: MemoryRecord): boolean {
		if (
			record.scope?.kind !== "project" ||
			!record.subjectKey ||
			!isVisibleVerifiedMemory(record, {}) ||
			record.sources.some((s) => s.ref.startsWith(DREAM_SUMMARY))
		)
			return false;
		this.provider.checkSubjectCoverage(undefined, record.subjectKey);
		const proof = record.verifications.filter((v) => v.verifiedContentRevision === record.contentRevision);
		if (this.isProjectPromotion(record)) return proof.length > 0 && this.promotionCurrent(record, true);
		if (record.type === "preference")
			return record.data?.value !== undefined && proof.some((v) => v.type === "user_confirmed");
		return proof.length > 0 && proof.every((v) => v.type === "file_observed") && this.fileProofCurrent(record);
	}

	private isProjectPromotion(record: MemoryRecord) {
		return record.scope?.kind === "project" && record.sources.some((s) => /^memory:[^:]+:\d+:session:/.test(s.ref));
	}

	private promotionCurrent(record: MemoryRecord, fileOnly = false): boolean {
		if (!this.isProjectPromotion(record)) return true;
		const origins = new Set(
			record.sources.flatMap((s) => {
				const ref = /^memory:([^:]+):(\d+):session:/.exec(s.ref);
				return ref ? [ref[1] + ":" + ref[2]] : [];
			}),
		);
		// A legacy row may have been shared by two unrelated promotions. Its topic
		// cannot be attributed safely until the originals have been promoted separately.
		if (origins.size !== 1) return false;
		const [id, revision] = [...origins][0]!.split(":");
		const src = this.provider.getCurrent(id!);
		return (
			!!src &&
			src.scope?.kind === "task" &&
			src.revision === Number(revision) &&
			this.provider.hasDerivation(record.id, src.id) &&
			src.content === record.content &&
			isVisibleVerifiedMemory(src, { taskId: src.scope.id }) &&
			(!fileOnly || this.isDreamEvidence(src, src.scope.id)) &&
			this.isTrustedForModel(src, src.scope.id)
		);
	}

	private hiddenByDreamAlias(record: MemoryRecord, taskId?: string) {
		const alias = this.provider.dreamAlias(record);
		if (!alias) return false;
		const target = this.provider.getCurrent(alias.id);
		return (
			!!target &&
			target.revision === alias.revision &&
			target.subjectKey === record.subjectKey &&
			(record.type !== "episodic" ||
				(record.data?.occurredAt ?? record.createdAt) === (target.data?.occurredAt ?? target.createdAt)) &&
			this.dreamInput(target) &&
			(!taskId || !this.subjectConflicts(taskId, target).length)
		);
	}

	private summaryCurrent(record: MemoryRecord) {
		const source = record.sources.find((s) => s.ref.startsWith(DREAM_SUMMARY));
		if (!source) return true;
		const plan = this.provider.currentProposal(source.ref.slice(DREAM_SUMMARY.length));
		return (
			!!plan &&
			plan.status === "applied" &&
			plan.proposedContent === record.content &&
			plan.sourceIds.length >= 2 &&
			this.provider.independentDreamSources(plan.sourceIds.flatMap((id) => this.provider.getCurrent(id) ?? [])) >=
				2 &&
			plan.sourceIds.every((id, i) => {
				const original = this.provider.getCurrent(id);
				return (
					!!original &&
					original.subjectKey === record.subjectKey &&
					original.revision === plan.expectedRevisions[i] &&
					this.dreamInput(original)
				);
			})
		);
	}

	async consolidateDreams(model: DreamModel, current: () => boolean = () => true, scheduled = false) {
		this.assertOpen();
		const result = { merged: 0, candidates: [] as string[] };
		if (!current() || (scheduled && !this.provider.claimDreamDay(Date.now()))) return result;
		const groups = new Map<string, MemoryRecord[]>();
		for (const r of this.provider.dreamInputs()) {
			if (!this.dreamInput(r) || r.content.length > 1800) continue;
			const key = JSON.stringify([r.subjectKey, r.type, r.kind, r.type === "preference" ? r.data?.value : null]);
			const group = groups.get(key) ?? [];
			group.push(r);
			groups.set(key, group);
		}
		const failures: unknown[] = [];
		for (const group of groups.values())
			for (const rows of dreamBatches(group)) {
				const batch =
					"auto-" +
					createHash("sha256")
						.update(JSON.stringify([this.scope.projectId, rows.map((r) => [r.id, r.revision])]))
						.digest("hex");
				const owner = randomUUID();
				if (!this.provider.claimDreamBatch(batch, owner)) continue;
				try {
					const check = () => {
						if (
							!current() ||
							!this.provider.ownsDreamBatch(batch, owner) ||
							!rows.every((r) => {
								const live = this.provider.getCurrent(r.id);
								return live && sameMemoryRevision(r, live) && this.dreamInput(live);
							})
						)
							throw validationError("Dream source changed");
					};
					const inputs = rows.map((r) => ({ type: r.type, content: validateContent(r.content) }));
					check();
					const parsed = parseDream(await model(inputs, check), inputs);
					for (const [from, to] of parsed.aliases) {
						if (rows[from]?.data?.outcome !== rows[to]?.data?.outcome)
							throw validationError("Contradictory episode outcomes cannot be merged");
					}
					const cited = parsed.citations.map((i) => rows[i]!);
					const independent = () =>
						this.provider.independentDreamSources(
							cited,
							parsed.aliases.map(([a, b]) => [rows[a]!, rows[b]!] as const),
						) >= 2;
					const lesson = parsed.lesson && independent() ? parsed.lesson : null;
					const finish = (id: string | null) =>
						this.provider.finishDream(batch, rows, parsed.aliases, lesson ? cited : [], lesson, id, () => {
							check();
							if (lesson && !independent()) throw validationError("Dream citations are no longer independent");
						});
					if (lesson) {
						const saved = await this.saveCandidateRecord(
							{
								kind: "experience",
								type: "semantic",
								scope: { kind: "project" },
								content: lesson,
								metadata: { category: "procedure", subjectKey: rows[0]!.subjectKey, tags: ["auto-dream"] },
								source: { type: "session", ref: DREAM_SUMMARY + batch },
							},
							undefined,
							check,
							() => {
								throw validationError("Existing memory owns this summary");
							},
							finish,
						);
						result.candidates.push(saved.id);
					} else finish(null);
					result.merged += parsed.aliases.length;
				} catch (error) {
					failures.push(error);
				} finally {
					this.provider.releaseDreamBatch(batch, owner);
				}
			}
		if (failures.length) throw failures[0];
		return result;
	}

	async taskDreamCandidates(taskId: string): Promise<readonly MemoryRecord[]> {
		this.assertOpen();
		const records = await this.provider.list({
			limit: 50,
			types: ["episodic"],
			statuses: ["verified"],
			visibility: { taskId },
		});
		return records.filter((record) => this.isDreamEvidence(record, taskId)).slice(0, 5);
	}

	async reviewTaskDream(taskId: string): Promise<readonly MemoryRecord[]> {
		this.assertOpen();
		validateId(taskId);
		const reminders = this.provider.approvedDreams(taskId);
		return Promise.all(reminders.map((record) => this.reflectFileEvidence(record.id, record.revision)));
	}

	async saveTaskDreamCandidate(taskId: string, taskRevision: number, sourceId: string, sourceRevision: number) {
		this.assertOpen();
		validateId(taskId);
		validateRevision(taskRevision);
		validateRevision(sourceRevision);
		const source = this.provider.getCurrent(validateId(sourceId));
		if (!source || source.revision !== sourceRevision || !this.isDreamEvidence(source, taskId))
			throw validationError("Task Dream requires current, verified file evidence from the same task");
		return this.saveCandidateRecord(
			{
				kind: "experience",
				type: "semantic",
				scope: { kind: "task", id: taskId },
				content: summarizeTaskExperience(source),
				source: {
					type: "user",
					ref: `task:${taskId}:dream:v1:${taskRevision}:${sourceId}:${sourceRevision}`,
				},
				metadata: {
					category: "procedure",
					tags: ["auto-dream"],
					subjectKey: source.subjectKey,
					validUntil: Math.min(source.validUntil ?? Infinity, Date.now() + DREAM_TTL_MS),
				},
			},
			{ id: sourceId, revision: sourceRevision, reason: "Extractive task memory review" },
			() => {
				const live = this.provider.getCurrent(sourceId);
				if (!live || live.revision !== sourceRevision || !this.isDreamEvidence(live, taskId))
					throw revisionConflict();
			},
		);
	}

	taskDreamConflicts(taskId: string, source: MemoryRecord): readonly string[] {
		if (source.scope?.kind !== "task" || source.projectId !== this.scope.projectId || source.scope.id !== taskId)
			throw validationError("Task Dream scope changed");
		return this.provider.withReadSnapshot(() => this.subjectConflicts(taskId, source, true));
	}

	private subjectConflicts(taskId: string, source: MemoryRecord, reviewingDream = false): readonly string[] {
		const conflicts: string[] = [];
		for (const other of this.provider.taskSubjectRecords(taskId, source.subjectKey)) {
			if (other.id === source.id || dreamOrigins(other).length || !isVisibleVerifiedMemory(other, { taskId }))
				continue;
			if (source.scope?.kind === "project" && other.scope?.kind === "project") continue;
			if (normalizeMemoryText(other.content) === normalizeMemoryText(source.content)) continue;
			// A missing optional topic is ambiguous for a Dream. Ordinary unclassified facts do not
			// establish a shared subject unless one is being used as Dream evidence.
			if (
				!reviewingDream &&
				(!source.subjectKey || !other.subjectKey) &&
				!this.provider.isDreamSource(source.id) &&
				!this.provider.isDreamSource(other.id)
			)
				continue;
			if (this.fileProofCurrent(other, true)) conflicts.push(`${other.id}@${other.revision}`);
		}
		return conflicts;
	}

	private modelReview(
		record: MemoryRecord,
		taskId?: string,
		includeAlias = false,
	): { state: "current" | "conflict" | "needs_review" | "invalid"; evidence: readonly string[] } {
		return this.provider.withReadSnapshot(() => {
			try {
				const current = this.provider.getCurrent(record.id);
				if (
					!current ||
					!sameMemoryRevision(record, current) ||
					current.status !== "verified" ||
					!this.promotionCurrent(current) ||
					!this.summaryCurrent(current) ||
					(!includeAlias && this.hiddenByDreamAlias(current, taskId)) ||
					!this.hasCurrentDreamEvidence(current) ||
					!this.fileProofCurrent(current, true)
				)
					return { state: "invalid", evidence: [] };
				let evidence: readonly string[] = [];
				if (dreamOrigins(record).length) evidence = this.derivedConflicts(record);
				else if (record.scope?.kind === "task") evidence = this.subjectConflicts(record.scope.id, record);
				else if (record.scope?.kind === "project") {
					if (taskId) evidence = this.subjectConflicts(taskId, record);
					else this.provider.checkSubjectCoverage(undefined, record.subjectKey);
				}
				return { state: evidence.length ? "conflict" : "current", evidence };
			} catch (error) {
				if (
					error instanceof MemoryError &&
					(error.code === "MEMORY_REVIEW_REQUIRED" || error.code === "MEMORY_VALIDATION_ERROR")
				)
					return { state: "needs_review", evidence: [] };
				throw error;
			}
		});
	}

	private derivedConflicts(record: MemoryRecord): readonly string[] {
		return dreamOrigins(record).flatMap((origin) => {
			const source = this.provider.getCurrent(origin.memoryId);
			if (!source || source.revision !== origin.memoryRevision)
				throw new MemoryError("MEMORY_REVIEW_REQUIRED", "待核验：找不到派生记忆所依据的来源版本");
			return this.taskDreamConflicts(origin.taskId, source);
		});
	}

	private isDreamEvidence(record: MemoryRecord, taskId: string): boolean {
		const evidence = record.verifications.filter(
			({ verifiedContentRevision }) => verifiedContentRevision === record.contentRevision,
		);
		const scope = recordScope(record);
		return (
			scope?.kind === "task" &&
			scope.id === taskId &&
			record.type === "episodic" &&
			!dreamOrigins(record).length &&
			isVisibleVerifiedMemory(record, { taskId }) &&
			evidence.length > 0 &&
			evidence.every(({ type }) => type === "file_observed") &&
			this.fileProofCurrent(record)
		);
	}

	private hasCurrentDreamEvidence(record: MemoryRecord): boolean {
		const origins = dreamOrigins(record);
		if (!origins.length) return true;
		if (record.lifecycle !== "active" || (record.validUntil !== undefined && record.validUntil <= Date.now()))
			return false;
		const scope = recordScope(record);
		return (
			scope?.kind === "task" &&
			origins.every((origin) => {
				if (origin.taskId !== scope.id || origin.memoryId === record.id) return false;
				const source = this.provider.getCurrent(origin.memoryId);
				return (
					!!source &&
					source.revision === origin.memoryRevision &&
					this.isDreamEvidence(source, origin.taskId) &&
					record.content === summarizeTaskExperience(source)
				);
			})
		);
	}

	async proposeProjectPromotion(
		id: string,
		expectedRevision: number,
		reason: string,
		ctx: ExtensionCommandContext,
		topic?: string,
	): Promise<MemoryRecord> {
		this.assertOpen();
		validateRevision(expectedRevision);
		const record = await this.require(validateId(id));
		if (record.revision !== expectedRevision) throw revisionConflict();
		const explanation = validateContent(validateText(reason, "Promotion reason", 500));
		if (
			recordScope(record)?.kind !== "task" ||
			dreamOrigins(record).length > 0 ||
			!this.hasValidEvidence(record) ||
			record.lifecycle !== "active" ||
			(record.validFrom !== undefined && record.validFrom > Date.now()) ||
			(record.validUntil !== undefined && record.validUntil <= Date.now())
		)
			throw validationError("Promotion requires an active, verified task memory");
		if (
			!ctx.hasUI ||
			!(await ctx.ui.confirm(
				"创建项目记忆候选",
				`${record.content.slice(0, 500)}\n\n说明：${explanation}\n新记录需要单独验证。`,
			))
		)
			throw validationError("User did not approve the project candidate");
		if (!this.hasValidEvidence(record) || (record.validUntil !== undefined && record.validUntil <= Date.now()))
			throw validationError("Task memory evidence changed before promotion");
		return this.saveCandidateRecord(
			{
				kind: record.kind,
				type: "episodic",
				content: record.content,
				scope: { kind: "project" },
				data: record.type === "episodic" ? record.data : undefined,
				source: {
					type: "user",
					ref: `memory:${record.id}:${record.revision}:session:${ctx.sessionManager.getSessionId()}`,
				},
				metadata: {
					category: record.category,
					subjectKey: topic ?? record.subjectKey,
					tags: record.tags,
					importance: record.importance,
				},
			},
			{ id: record.id, revision: record.revision, reason: explanation },
		);
	}

	async confirmByUser(id: string, expectedRevision: number, ctx: ExtensionCommandContext): Promise<MemoryRecord> {
		this.assertOpen();
		if (!ctx.hasUI) throw validationError("Interactive user confirmation is unavailable");
		const memoryId = validateId(id);
		validateRevision(expectedRevision);
		const current = await this.require(memoryId);
		if (current.revision !== expectedRevision) throw revisionConflict();
		if (current.status !== "candidate" && current.status !== "stale") {
			throw validationError(`Cannot confirm a ${current.status} memory`);
		}
		let confirmed: boolean;
		try {
			confirmed = await ctx.ui.confirm(
				"确认项目记忆",
				`类型：${current.kind}\n内容：${current.content.slice(0, 500)}${current.data?.value === undefined ? "" : "\n偏好值：" + JSON.stringify(current.data.value)}\n\n确认这条内容可标记为 verified？`,
			);
		} catch {
			throw validationError("User confirmation failed");
		}
		if (!confirmed) throw validationError("User did not confirm the memory");
		return this.confirmUserRecord(current, ctx.sessionManager.getSessionId());
	}

	private confirmUserRecord(current: MemoryRecord, sessionId: string, checkSession?: () => void) {
		if (current.sources.some(({ ref }) => ref.startsWith(KNOWLEDGE_PREFIX)))
			throw validationError("Document facts require current source verification");
		return this.provider.setStatus({
			id: current.id,

			validateSource: () => {
				checkSession?.();
				if (!this.promotionCurrent(current) || !this.summaryCurrent(current))
					throw validationError("Dream evidence changed");
				if (!this.hasCurrentDreamEvidence(current))
					throw validationError("Task Dream source changed or is no longer available");
				if (!dreamOrigins(current).length && current.scope?.kind === "task") {
					const conflicts = this.subjectConflicts(current.scope.id, current);
					if (conflicts.length)
						throw new MemoryError("MEMORY_CONTENT_CONFLICT", `待核验：同主题证据 ${conflicts.join(", ")}`);
				} else if (current.scope?.kind === "project")
					this.provider.checkSubjectCoverage(undefined, current.subjectKey);
			},
			status: "verified",
			verification: {
				id: randomUUID(),
				type: "user_confirmed",
				evidenceRef: `session:${sessionId}`,
				evidenceVersion: current.contentHash,
				verifiedAt: Date.now(),
			},
			expectedRevision: current.revision,
			now: Date.now(),
		});
	}

	async verifyFileFact(id: string, evidence: FileEvidenceInput, expectedRevision: number): Promise<MemoryRecord> {
		this.assertOpen();
		const memoryId = validateId(id);
		validateRevision(expectedRevision);
		const current = await this.require(memoryId);
		if (current.revision !== expectedRevision) throw revisionConflict();
		if (current.status !== "candidate" && current.status !== "stale") {
			throw validationError(`Cannot verify a ${current.status} memory`);
		}
		if (dreamOrigins(current).length || current.sources.some((s) => s.ref.startsWith(DREAM_SUMMARY)))
			throw validationError("Task Dream requires interactive approval");
		if (current.sources.some(({ ref }) => ref.startsWith(KNOWLEDGE_PREFIX)))
			throw validationError("Document facts require the original source");
		const relativePath = validateText(evidence.relativePath, "Evidence path", MAX_SOURCE_REF_LENGTH);
		const { pathFromRoot, fileContent, fileHash } = this.readEvidenceFile(relativePath);
		const excerpt = validateText(evidence.exactExcerpt, "Evidence excerpt", MAX_CONTENT_LENGTH);
		if (!fileContent.includes(excerpt) || normalizeMemoryText(excerpt) !== normalizeMemoryText(current.content)) {
			throw validationError("File evidence does not contain the exact memory content");
		}
		if (evidence.expectedFileHash && evidence.expectedFileHash !== fileHash) {
			throw validationError("File evidence changed before verification");
		}
		return this.provider.setStatus({
			id: memoryId,
			status: "verified",
			verification: {
				id: randomUUID(),
				type: "file_observed",
				evidenceRef: pathFromRoot.replaceAll("\\", "/"),
				evidenceVersion: fileHash,
				verifiedAt: Date.now(),
			},
			expectedRevision,
			now: Date.now(),
		});
	}

	async reflectFileEvidence(id: string, expectedRevision: number): Promise<MemoryRecord> {
		this.assertOpen();
		validateRevision(expectedRevision);
		const record = await this.require(validateId(id));
		if (record.revision !== expectedRevision) throw revisionConflict();
		if (dreamOrigins(record).length) {
			if (record.status !== "verified") throw validationError("Review requires an approved Task Dream memory");
			if (
				this.hasCurrentDreamEvidence(record) &&
				!this.derivedConflicts(record).length &&
				(record.validUntil === undefined || record.validUntil > Date.now())
			)
				return record;
			return this.provider.setStatus({
				id: record.id,
				status: "stale",
				expectedRevision,
				now: Date.now(),
				reason: "Auto Dream source or review period is no longer current",
			});
		}
		const proof = record.verifications.filter((item) => item.verifiedContentRevision === record.contentRevision);
		const files = proof.filter((item) => item.type === "file_observed");
		if (record.status !== "verified" || !files.length || files.length !== proof.length)
			throw validationError("Reflection requires current file-only verification evidence");
		const changed: { evidenceRef: string; previousSha256: string; observedSha256: string | null }[] = [];
		const checked = new Set<string>();
		for (const item of [...files].sort((left, right) => right.verifiedAt - left.verifiedAt)) {
			if (checked.has(item.evidenceRef)) continue;
			checked.add(item.evidenceRef);
			let observedSha256: string | null = null;
			try {
				const observation = this.observeFileProof(item);
				if (observation.unchanged) return record;
				observedSha256 = observation.observedSha256;
			} catch (error) {
				if (!(error instanceof MemoryError)) throw error;
			}
			changed.push({ evidenceRef: item.evidenceRef, previousSha256: item.evidenceVersion, observedSha256 });
		}
		return this.provider.setStatus({
			id: record.id,
			status: "stale",
			expectedRevision,
			now: Date.now(),
			reflection: changed,
		});
	}

	/** Suppress obsolete file-only claims at retrieval. Governance still owns status transitions. */
	private isTrustedForModel(record: MemoryRecord, taskId?: string): boolean {
		return this.modelReview(record, taskId).state === "current";
	}

	private fileProofCurrent(record: MemoryRecord, strict = false): boolean {
		const proof = record.verifications.filter((item) => item.verifiedContentRevision === record.contentRevision);
		const origin = record.sources.find(({ ref }) => ref.startsWith(KNOWLEDGE_PREFIX));
		if (origin) {
			const match = this.readKnowledgeSource(origin.ref);
			return (
				!!match &&
				match.chunk.content.trim() === record.content &&
				origin.commit === match.document.contentHash &&
				proof.some(
					(item) =>
						item.type === "file_observed" &&
						item.evidenceRef === origin.ref &&
						item.evidenceVersion === origin.commit,
				)
			);
		}
		if (!proof.length || !record.sources.length) {
			if (strict) throw new MemoryError("MEMORY_REVIEW_REQUIRED", "待核验：缺少当前版本的验证证据");
			return false;
		}
		if (proof.some((item) => item.type !== "file_observed")) return true;
		const checked = new Set<string>();
		return [...proof]
			.sort((left, right) => right.verifiedAt - left.verifiedAt)
			.some((item) => {
				if (checked.has(item.evidenceRef)) return false;
				checked.add(item.evidenceRef);
				try {
					return this.observeFileProof(item).unchanged;
				} catch (error) {
					if (
						strict &&
						!(error instanceof MemoryError && (error.cause as NodeJS.ErrnoException)?.code === "ENOENT")
					)
						throw error;
					return false;
				}
			});
	}

	private observeFileProof(item: MemoryRecord["verifications"][number]) {
		if (item.evidenceRef.startsWith(KNOWLEDGE_PREFIX)) {
			const observedSha256 = this.readKnowledgeSource(item.evidenceRef)?.document.contentHash ?? null;
			return { observedSha256, unchanged: observedSha256 === item.evidenceVersion };
		}
		const { fileHash: observedSha256 } = this.readEvidenceFile(item.evidenceRef);
		return {
			observedSha256,
			unchanged: observedSha256 === item.evidenceVersion,
		};
	}

	private readEvidenceFile(relativePath: string): { pathFromRoot: string; fileContent: string; fileHash: string } {
		if (isAbsolute(relativePath)) throw validationError("Evidence path must be relative to the current project");
		try {
			const target = realpathSync.native(resolve(this.scope.rootPath, relativePath));
			const pathFromRoot = relative(this.scope.rootPath, target);
			if (!pathFromRoot || pathFromRoot.startsWith("..") || isAbsolute(pathFromRoot))
				throw validationError("Evidence path is outside the current project");
			const info = statSync(target);
			if (!info.isFile() || info.size > 1024 * 1024)
				throw validationError("Evidence must be a project file of at most 1 MiB");
			const bytes = readFileSync(target);
			return {
				pathFromRoot,
				fileContent: bytes.toString("utf8"),
				fileHash: createHash("sha256").update(bytes).digest("hex"),
			};
		} catch (error) {
			if (error instanceof MemoryError) throw error;
			throw new MemoryError("MEMORY_VALIDATION_ERROR", "File evidence could not be read", { cause: error });
		}
	}

	async review(
		id: string,
		action: MemoryReviewAction,
		expectedRevision: number,
		reason?: string,
	): Promise<MemoryRecord> {
		this.assertOpen();
		const memoryId = validateId(id);
		validateRevision(expectedRevision);
		const current = await this.require(memoryId);
		if (current.revision !== expectedRevision) throw revisionConflict();
		const target = reviewTarget(current.status, action);
		return this.provider.setStatus({
			id: memoryId,
			status: target,
			expectedRevision,
			reason: reason === undefined ? undefined : validateContent(validateText(reason, "Review reason", 500)),
			now: Date.now(),
		});
	}

	async delete(id: string, expectedRevision: number): Promise<void> {
		this.assertOpen();
		validateRevision(expectedRevision);
		await this.provider.delete(validateId(id), expectedRevision);
	}

	async updateMetadata(
		id: string,
		expectedRevision: number,
		patch: {
			category?: MemoryCategory;
			subjectKey?: string | null;
			tags?: readonly string[];
			importance?: 0 | 1 | 2 | 3;
			validFrom?: number | null;
			validUntil?: number | null;
		},
	): Promise<MemoryRecord> {
		this.assertOpen();
		validateRevision(expectedRevision);
		const validated = validateMetadataPatch(patch);
		const memoryId = validateId(id);
		const current = await this.require(memoryId);
		if (
			dreamOrigins(current).length &&
			validated.validUntil !== undefined &&
			(validated.validUntil === null || validated.validUntil > (current.validUntil ?? 0))
		)
			throw validationError("Task Dream expiration cannot be extended without fresh evidence");
		return this.provider.setMetadata({ id: memoryId, expectedRevision, ...validated, now: Date.now() });
	}

	async archive(id: string, expectedRevision: number): Promise<MemoryRecord> {
		return this.setLifecycle(id, expectedRevision, "archived");
	}

	async restore(id: string, expectedRevision: number): Promise<MemoryRecord> {
		return this.setLifecycle(id, expectedRevision, "active");
	}

	async recordUsage(id: string): Promise<void> {
		this.assertOpen();
		await this.provider.recordUsage(validateId(id), Date.now());
	}

	async inspect(id: string) {
		const memoryId = validateId(id);
		const record = await this.require(memoryId);
		return {
			record,
			relations: await this.provider.listRelations(memoryId),
			...(record.status === "verified" ? { modelReview: this.modelReview(record) } : {}),
		};
	}

	async doctor(config: MemoryGovernanceConfig): Promise<MemoryDoctorReport> {
		return (await this.planMaintenance(config, false)).report;
	}

	async planMaintenance(config: MemoryGovernanceConfig, persistDrafts = true): Promise<GovernancePlan> {
		this.assertOpen();
		const records = await this.provider.list({
			limit: config.maximumScanRecords,
			statuses: [...MEMORY_STATUSES],
			lifecycles: [...MEMORY_LIFECYCLES],
		});
		const coreBytes = Object.fromEntries(
			CORE_MEMORY_NAMES.map((name) => [name, Buffer.byteLength(this.coreMemory.get(name)?.content ?? "", "utf8")]),
		) as Record<CoreMemoryName, number>;
		const plan = planMemoryGovernance({ projectId: this.scope.projectId, records, coreBytes, config });
		const invalidEvidenceIds = records
			.filter((record) => record.status === "verified" && !this.isTrustedForModel(record))
			.map(({ id }) => id);
		Object.assign(plan.report, {
			invalidEvidenceIds,
			totalRecords: this.provider.countAll(),
			vectorSync: this.provider.vectorOutbox.stats(),
		});
		if (persistDrafts) await this.provider.replaceDraftProposals(plan.proposals);
		return plan;
	}

	async getMaintenanceProposal(id: string): Promise<MaintenanceProposal | null> {
		this.assertOpen();
		return this.provider.getProposal(validateId(id));
	}

	async applyMaintenanceProposal(id: string): Promise<MaintenanceProposal> {
		this.assertOpen();
		const proposal = await this.provider.getProposal(validateId(id));
		if (!proposal) throw new MemoryError("MEMORY_NOT_FOUND", "Maintenance proposal does not exist");
		if (!MAINTENANCE_ACTIONS.includes(proposal.action)) throw validationError("Unsupported maintenance action");
		if (proposal.proposedContent !== undefined) validateContent(proposal.proposedContent);
		if (proposal.proposedCategory !== undefined && !MEMORY_CATEGORIES.includes(proposal.proposedCategory))
			throw validationError("Unsupported proposal category");
		return this.provider.applyProposal(proposal.id, Date.now());
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.provider.close();
	}

	private async require(id: string): Promise<MemoryRecord> {
		const record = await this.provider.get(id);
		if (!record) throw new MemoryError("MEMORY_NOT_FOUND", "Memory does not exist in the current project");
		return record;
	}

	private async setLifecycle(id: string, expectedRevision: number, lifecycle: MemoryLifecycle): Promise<MemoryRecord> {
		this.assertOpen();
		validateRevision(expectedRevision);
		const memoryId = validateId(id);
		const current = await this.require(memoryId);
		if (current.revision !== expectedRevision) throw revisionConflict();
		if (current.lifecycle === lifecycle) return current;
		return this.provider.setMetadata({ id: memoryId, expectedRevision, lifecycle, now: Date.now() });
	}

	private assertOpen(): void {
		if (this.closed) throw new MemoryError("MEMORY_RUNTIME_CLOSED", "Memory runtime is closed");
	}
}

export async function openMemoryService(
	scope: ProjectScope,
	knowledge?: () => KnowledgeService | undefined,
): Promise<MemoryService> {
	const provider = await openLocalMemoryProvider(scope);
	try {
		return new MemoryService(scope, provider, knowledge);
	} catch (error) {
		await provider.close();
		throw error;
	}
}

export function normalizeMemoryText(content: string): string {
	return content.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function hashNormalizedContent(content: string, taskId?: string): string {
	const normalized = normalizeMemoryText(content);
	return createHash("sha256")
		.update(taskId ? JSON.stringify([taskId, normalized]) : normalized)
		.digest("hex");
}

function validateMemoryScope(scope?: MemoryScope): MemoryScope | undefined {
	if (scope === undefined) return undefined;
	if (scope?.kind === "project") return { kind: "project" };
	if (scope?.kind !== "session" && scope?.kind !== "task") throw validationError("Unsupported memory scope");
	return { kind: scope.kind, id: validateText(scope.id, "Memory scope id", 200) };
}

function validateMemoryData(type: MemoryType, data?: MemoryData): MemoryData | undefined {
	if (data === undefined) return undefined;
	const allowed: Record<MemoryType, readonly string[]> = {
		working: ["taskId"],
		semantic: [],
		preference: ["value"],
		episodic: ["outcome", "occurredAt", "causes"],
		procedural: ["conditions", "steps", "prerequisites"],
	};
	if (
		!data ||
		typeof data !== "object" ||
		Array.isArray(data) ||
		Object.keys(data).some((key) => !allowed[type].includes(key))
	)
		throw validationError("Memory structured data is invalid");
	const { value, conditions, outcome, occurredAt, taskId, causes, steps, prerequisites } = data;
	if (value !== undefined && typeof value !== "string" && typeof value !== "boolean" && !Number.isFinite(value))
		throw validationError("Memory preference value is invalid");
	if (outcome !== undefined && !MEMORY_OUTCOMES.includes(outcome))
		throw validationError("Memory episode outcome is invalid");
	if (occurredAt !== undefined && (!Number.isSafeInteger(occurredAt) || occurredAt < 0))
		throw validationError("Memory episode time is invalid");
	const normalizedConditions = validateDataList(conditions, "Condition", MAX_CONDITION_LENGTH)?.sort();
	if (normalizedConditions && new Set(normalizedConditions).size !== normalizedConditions.length)
		throw validationError("Memory applicability conditions must be unique");
	const normalizedSteps = validateDataList(steps, "Step", 700);
	const normalizedPrerequisites = validateDataList(prerequisites, "Prerequisite", 400);
	const normalizedCauses = validateDataList(causes, "Cause reference", MAX_SUBJECT_KEY_LENGTH);
	return {
		...(value === undefined ? {} : { value: typeof value === "string" ? validateContent(value) : value }),
		...(taskId === undefined ? {} : { taskId: validateText(taskId, "Task ID", 200) }),
		...(normalizedConditions ? { conditions: normalizedConditions } : {}),
		...(normalizedSteps ? { steps: normalizedSteps } : {}),
		...(normalizedPrerequisites ? { prerequisites: normalizedPrerequisites } : {}),
		...(normalizedCauses ? { causes: normalizedCauses } : {}),
		...(outcome === undefined ? {} : { outcome }),
		...(occurredAt === undefined ? {} : { occurredAt }),
	};
}

function validateDataList(values: readonly string[] | undefined, label: string, limit: number): string[] | undefined {
	if (values === undefined) return undefined;
	if (!Array.isArray(values) || values.length > MAX_TAGS) throw validationError("Memory structured list is invalid");
	return values.map((value) => validateContent(validateText(value, label, limit)));
}

function validateContent(content: string): string {
	const value = validateText(content, "Memory content", MAX_CONTENT_LENGTH);
	if (SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
		throw validationError("Memory content appears to contain a credential or private key");
	}
	return value;
}

function validateText(value: string, label: string, maximum: number): string {
	if (typeof value !== "string") throw validationError(`${label} must be a string`);
	const trimmed = value.trim();
	if (!trimmed) throw validationError(`${label} must not be empty`);
	if (trimmed.length > maximum) throw validationError(`${label} is too long`);
	if (trimmed.includes("\0")) throw validationError(`${label} contains an invalid null character`);
	return trimmed;
}

function validateId(id: string): string {
	return validateText(id, "Memory id", 200);
}

function validateRevision(revision: number): void {
	if (!Number.isSafeInteger(revision) || revision < 1)
		throw validationError("Expected revision must be a positive integer");
}

function validateMetadata(metadata: NewMemoryInput["metadata"]): NonNullable<NewMemoryInput["metadata"]> & {
	category: MemoryCategory;
	tags: readonly string[];
	importance: 0 | 1 | 2 | 3;
} {
	const patch = validateMetadataPatch(metadata ?? {});
	return {
		category: patch.category ?? "other",
		tags: patch.tags ?? [],
		importance: patch.importance ?? 1,
		...(patch.subjectKey ? { subjectKey: patch.subjectKey } : {}),
		...(patch.validFrom === undefined || patch.validFrom === null ? {} : { validFrom: patch.validFrom }),
		...(patch.validUntil === undefined || patch.validUntil === null ? {} : { validUntil: patch.validUntil }),
	};
}

function validateMetadataPatch<
	T extends {
		category?: MemoryCategory;
		subjectKey?: string | null;
		tags?: readonly string[];
		importance?: 0 | 1 | 2 | 3;
		validFrom?: number | null;
		validUntil?: number | null;
	},
>(patch: T): T {
	if (patch.category !== undefined && !MEMORY_CATEGORIES.includes(patch.category))
		throw validationError("Unsupported memory category");
	if (patch.subjectKey !== undefined && patch.subjectKey !== null)
		validateText(patch.subjectKey, "Subject key", MAX_SUBJECT_KEY_LENGTH);
	if (patch.tags !== undefined) {
		if (!Array.isArray(patch.tags) || patch.tags.length > MAX_TAGS) throw validationError("Memory tags are invalid");
		for (const tag of patch.tags) validateText(tag, "Memory tag", MAX_TAG_LENGTH);
		if (new Set(patch.tags).size !== patch.tags.length) throw validationError("Memory tags must be unique");
	}
	if (patch.importance !== undefined && !([0, 1, 2, 3] as readonly number[]).includes(patch.importance))
		throw validationError("Memory importance is invalid");
	for (const value of [patch.validFrom, patch.validUntil]) {
		if (value !== undefined && value !== null && (!Number.isSafeInteger(value) || value < 0))
			throw validationError("Memory validity timestamp is invalid");
	}
	if (
		patch.validFrom !== undefined &&
		patch.validFrom !== null &&
		patch.validUntil !== undefined &&
		patch.validUntil !== null &&
		patch.validFrom > patch.validUntil
	)
		throw validationError("Memory validity range is invalid");
	return patch;
}

function reviewTarget(status: MemoryStatus, action: MemoryReviewAction): MemoryStatus {
	if (action === "reject" && status !== "rejected") return "rejected";
	if (action === "mark_stale" && status === "verified") return "stale";
	if (action === "restore_candidate" && (status === "stale" || status === "rejected")) return "candidate";
	throw validationError(`Action ${action} is not allowed from ${status}`);
}

function validationError(message: string): MemoryError {
	return new MemoryError("MEMORY_VALIDATION_ERROR", message);
}

function revisionConflict(): MemoryError {
	return new MemoryError("MEMORY_REVISION_CONFLICT", "Memory changed since it was read");
}
