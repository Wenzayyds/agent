export const MEMORY_TYPES = ["working", "semantic", "episodic", "procedural", "preference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export type MemoryScope = { kind: "project" } | { kind: "session" | "task"; id: string };
export interface MemoryVisibility {
	sessionId?: string;
	taskId?: string;
	conditions?: readonly string[];
	/** Branch entry recorded by the host when binding the active task. */
	taskBranchId?: string | null;
}

export const MEMORY_OUTCOMES = ["success", "failure", "partial"] as const;
export type MemoryOutcome = (typeof MEMORY_OUTCOMES)[number];

export interface MemoryData {
	value?: string | number | boolean;
	taskId?: string;
	conditions?: readonly string[];
	steps?: readonly string[];
	prerequisites?: readonly string[];
	outcome?: MemoryOutcome;
	occurredAt?: number;
	causes?: readonly string[];
}

export const MEMORY_KINDS = ["fact", "decision", "experience"] as const;
export const MEMORY_STATUSES = ["candidate", "verified", "stale", "rejected"] as const;
export const MEMORY_SOURCE_TYPES = ["user", "file", "session", "test", "git"] as const;
export const MEMORY_VERIFICATION_TYPES = ["user_confirmed", "file_observed", "test_passed", "git_observed"] as const;
export const MEMORY_CATEGORIES = [
	"architecture",
	"dependency",
	"environment",
	"convention",
	"bug_fix",
	"procedure",
	"test_insight",
	"preference",
	"temporary",
	"other",
] as const;
export const MEMORY_LIFECYCLES = ["active", "archived"] as const;
export const MEMORY_RELATION_TYPES = ["derived_from", "supersedes", "related_to"] as const;
export const MAINTENANCE_ACTIONS = ["keep", "retag", "merge", "compress", "archive", "mark_stale", "delete"] as const;
export const MAINTENANCE_PROPOSAL_STATUSES = ["draft", "reviewed", "applied", "rejected"] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type MemorySourceType = (typeof MEMORY_SOURCE_TYPES)[number];
export type MemoryVerificationType = (typeof MEMORY_VERIFICATION_TYPES)[number];
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export type MemoryLifecycle = (typeof MEMORY_LIFECYCLES)[number];
export type MemoryRelationType = (typeof MEMORY_RELATION_TYPES)[number];
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];
export type MaintenanceProposalStatus = (typeof MAINTENANCE_PROPOSAL_STATUSES)[number];

export interface ProjectScope {
	projectId: string;
	rootPath: string;
	identityKey: string;
	dataDir: string;
	manifestPath: string;
	databasePath: string;
}

export interface MemorySource {
	type: MemorySourceType;
	ref: string;
	commit?: string;
	observedAt: number;
}

export interface MemoryChange {
	source: NewMemoryInput["source"];
	reason: string;
}

export interface MemoryVerification {
	id: string;
	type: MemoryVerificationType;
	evidenceRef: string;
	evidenceVersion: string;
	verifiedContentRevision: number;
	verifiedAt: number;
}

export interface MemoryRecord {
	id: string;
	type?: MemoryType;
	scope?: MemoryScope | null;
	data?: MemoryData;
	projectId: string;
	kind: MemoryKind;
	content: string;
	status: MemoryStatus;
	category: MemoryCategory;
	subjectKey?: string;
	tags: readonly string[];
	importance: 0 | 1 | 2 | 3;
	validFrom?: number;
	validUntil?: number;
	lifecycle: MemoryLifecycle;
	lastUsedAt?: number;
	useCount: number;
	sources: readonly MemorySource[];
	verifications: readonly MemoryVerification[];
	contentHash: string;
	revision: number;
	contentRevision: number;
	createdAt: number;
	updatedAt: number;
}

const TASK_EXPERIENCE_SOURCE = /^task:([^:\s]+):experience:/u;

export function memoryTaskId(sources: readonly Pick<MemorySource, "ref">[]): string | undefined {
	const taskIds = new Set(
		sources.flatMap(({ ref }) => {
			const id = TASK_EXPERIENCE_SOURCE.exec(ref)?.[1];
			return id ? [id] : [];
		}),
	);
	return taskIds.size === 1 ? taskIds.values().next().value : undefined;
}

export function inferMemoryType(kind: MemoryKind, category: MemoryCategory, taskScoped = false): MemoryType {
	if (category === "temporary") return "working";
	if (category === "preference") return "preference";
	if (taskScoped) return "episodic";
	if (category === "procedure") return "procedural";
	return kind === "experience" ? "episodic" : "semantic";
}

const DREAM_SOURCE = /^task:([^:\s]+):dream:v1:(\d+):([^:\s]+):(\d+)$/u;

export function parseTaskDreamSource(ref: string) {
	const match = DREAM_SOURCE.exec(ref);
	if (!match) return undefined;
	return { taskId: match[1]!, taskRevision: Number(match[2]), memoryId: match[3]!, memoryRevision: Number(match[4]) };
}

export function inferMemoryScope(
	sources: readonly Pick<MemorySource, "ref">[],
	category: MemoryCategory,
): MemoryScope | undefined {
	const taskId = memoryTaskId(sources);
	if (taskId) return { kind: "task", id: taskId };
	if (category === "temporary" || sources.some(({ ref }) => TASK_EXPERIENCE_SOURCE.test(ref))) return undefined;
	return { kind: "project" };
}

export function recordScope(record: MemoryRecord): MemoryScope | undefined {
	return record.scope === undefined ? inferMemoryScope(record.sources, record.category) : (record.scope ?? undefined);
}

export function restrictMemoryVisibility(actual: MemoryVisibility, requested?: MemoryVisibility): MemoryVisibility {
	if (!requested) return actual;
	return {
		sessionId: requested.sessionId === actual.sessionId ? actual.sessionId : undefined,
		taskId: requested.taskId === actual.taskId ? actual.taskId : undefined,
		conditions: (actual.conditions ?? []).filter(
			(condition) => !requested.conditions || requested.conditions.includes(condition),
		),
	};
}

export function matchesMemoryScope(record: MemoryRecord, context: MemoryVisibility = {}): boolean {
	const scope = recordScope(record);
	if (!scope) return false;
	if (scope.kind === "project") return true;
	if (record.type === "working" && record.data?.taskId && record.data.taskId !== context.taskId) return false;
	return scope.id === (scope.kind === "task" ? context.taskId : context.sessionId);
}

export function memoryTypeOf(record: MemoryRecord): MemoryType {
	return record.type ?? inferMemoryType(record.kind, record.category, recordScope(record)?.kind === "task");
}

export function matchesMemoryQuery(record: MemoryRecord, query: ScopedSearchQuery): boolean {
	const type = memoryTypeOf(record);
	if (query.types && !query.types.includes(type)) return false;
	if (query.kinds?.length && !query.kinds.includes(record.kind)) return false;
	if (query.categories?.length && !query.categories.includes(record.category)) return false;
	if (query.lifecycles?.length && !query.lifecycles.includes(record.lifecycle)) return false;
	if (query.sourceTypes?.length && !record.sources.some((source) => query.sourceTypes?.includes(source.type)))
		return false;
	if (query.preferenceKey !== undefined) return type === "preference" && record.subjectKey === query.preferenceKey;
	if (query.episodeOutcome !== undefined && (type !== "episodic" || record.data?.outcome !== query.episodeOutcome))
		return false;
	const occurredAt = record.data?.occurredAt ?? record.createdAt;
	if (
		(query.occurredAfter !== undefined && (type !== "episodic" || occurredAt < query.occurredAfter)) ||
		(query.occurredBefore !== undefined && (type !== "episodic" || occurredAt >= query.occurredBefore))
	)
		return false;
	if (type === "preference" && record.data?.value !== undefined && record.subjectKey !== query.text) return false;
	return (
		type !== "procedural" || !record.data?.conditions?.some((condition) => !query.conditions?.includes(condition))
	);
}

export function isVisibleVerifiedMemory(record: MemoryRecord, context?: MemoryVisibility, now = Date.now()): boolean {
	return (
		matchesMemoryScope(record, context) &&
		record.status === "verified" &&
		record.lifecycle === "active" &&
		(record.validFrom === undefined || record.validFrom <= now) &&
		(record.validUntil === undefined || record.validUntil > now)
	);
}

export function sameMemoryRevision(before: MemoryRecord, current: MemoryRecord): boolean {
	return (
		before.id === current.id &&
		before.projectId === current.projectId &&
		before.revision === current.revision &&
		before.contentRevision === current.contentRevision &&
		before.contentHash === current.contentHash
	);
}

export function classifyMemory(record: MemoryRecord): "profile" | "preference" | "long-term" | "task" {
	if (recordScope(record)?.kind !== "project" || record.type === "working") return "task";
	if (record.type === "preference" || record.category === "preference") return "preference";
	if (record.subjectKey?.startsWith("profile:") && record.sources.some(({ type }) => type === "user"))
		return "profile";
	return "long-term";
}

export interface NewMemoryInput {
	type?: MemoryType;
	scope?: MemoryScope;
	data?: MemoryData;
	kind: MemoryKind;
	content: string;
	source: {
		type: MemorySourceType;
		ref: string;
		commit?: string;
	};
	metadata?: {
		category?: MemoryCategory;
		subjectKey?: string;
		tags?: readonly string[];
		importance?: 0 | 1 | 2 | 3;
		validFrom?: number;
		validUntil?: number;
	};
}

export const MAX_MEMORY_QUERY_LENGTH = 500;

export interface ScopedSearchQuery {
	/** Full question when retrying a shorter search term. */
	originalQuestion?: string;
	automatic?: boolean;
	text: string;
	types?: MemoryType[];
	visibility?: MemoryVisibility;
	preferenceKey?: string;
	conditions?: readonly string[];
	order?: "relevance" | "recent" | "successful" | "priority";
	episodeOutcome?: MemoryOutcome;
	occurredAfter?: number;
	occurredBefore?: number;
	limit?: number;
	kinds?: MemoryKind[];
	statuses?: MemoryStatus[];
	sourceTypes?: MemorySourceType[];
	categories?: MemoryCategory[];
	lifecycles?: MemoryLifecycle[];
}

export interface MemoryRelation {
	sourceMemoryId: string;
	targetMemoryId: string;
	relation: MemoryRelationType;
	createdAt: number;
}

export interface MaintenanceProposal {
	id: string;
	projectId: string;
	action: MaintenanceAction;
	sourceIds: readonly string[];
	expectedRevisions: readonly number[];
	proposedContent?: string;
	proposedCategory?: MemoryCategory;
	justification: string;
	evidenceRefs: readonly string[];
	status: MaintenanceProposalStatus;
	createdAt: number;
	reviewedAt?: number;
	appliedAt?: number;
}

export interface MemoryDoctorReport {
	recordCount: number;
	totalRecords?: number;
	activeCount: number;
	archivedCount: number;
	expiredActiveIds: readonly string[];
	invalidEvidenceIds?: readonly string[];
	vectorSync?: { pending: number; failed: number };
	vectorIndex?: {
		orphanIds: readonly string[];
		staleIds: readonly string[];
		missingIds: readonly string[];
		truncated: boolean;
	};
	exactDuplicateGroups: readonly (readonly string[])[];
	nearDuplicateGroups: readonly (readonly string[])[];
	conflictGroups: readonly (readonly string[])[];
	uncategorizedIds: readonly string[];
	archiveCandidateIds: readonly string[];
	coreBytes: Readonly<Record<CoreMemoryName, number>>;
	warnings: readonly string[];
}

export interface FileEvidenceInput {
	relativePath: string;
	exactExcerpt: string;
	expectedFileHash?: string;
}

export const CORE_MEMORY_NAMES = ["project", "architecture", "decisions"] as const;
export type CoreMemoryName = (typeof CORE_MEMORY_NAMES)[number];

export interface CoreMemoryDocument {
	projectId: string;
	name: CoreMemoryName;
	relativePath: string;
	content: string;
	contentHash: string;
	modifiedAt: number;
}

export interface CoreMemoryWriteResult {
	document: CoreMemoryDocument;
	visibilityWarning?: string;
}

export type ReadonlyMemoryQuery = Omit<ScopedSearchQuery, "statuses" | "lifecycles">;

export interface ScopedMemoryReader {
	searchEvidence?(query: ScopedSearchQuery, characterBudget: number, check?: () => void): ReturnType<typeof import("./evidence-tool.ts").searchEvidenceTool>;
	visibility?(): Promise<MemoryVisibility>;
	search(query: ReadonlyMemoryQuery): Promise<readonly MemoryRecord[]>;
	get(id: string, visibility?: MemoryVisibility): Promise<MemoryRecord | null>;
	getCore(name: CoreMemoryName): Promise<CoreMemoryDocument | null>;
}

export interface VerifiedMemorySnapshot {
	records: readonly MemoryRecord[];
	truncated: boolean;
}

export type MemoryIntelligenceState = "disabled" | "unavailable" | "ready" | "degraded";

export interface MemoryIntelligenceStatus {
	state: MemoryIntelligenceState;
	configuredMode: "lexical" | "semantic" | "hybrid";
	activeMode: "lexical" | "semantic" | "hybrid";
	modelId?: string;
	modelRevision?: string;
	vectorDimensions?: number;
	indexSize?: number;
	reranker: "disabled" | "unavailable";
	lastErrorCode?: string;
}

export interface MemorySearchResult {
	records: readonly MemoryRecord[];
	mode: "lexical" | "semantic" | "hybrid";
	fallbackReason?: string;
}

export const SESSION_RECALL_MODES = ["raw-active-branch", "model-visible"] as const;
export type SessionRecallMode = (typeof SESSION_RECALL_MODES)[number];
export type SessionRecallRole = "user" | "assistant" | "toolResult" | "custom";

export interface SessionRecallQuery {
	text: string;
	mode?: SessionRecallMode;
	limit?: number;
}

export interface SessionRecallHit {
	projectId: string;
	sessionId: string;
	entryId: string;
	branchLeafId: string | null;
	entryType: string;
	role: SessionRecallRole;
	projection: SessionRecallMode;
	content: string;
	contentHash: string;
	entryTimestamp: string;
	truncated: boolean;
}

export interface SessionRecallResult {
	projectId: string;
	sessionId: string;
	branchLeafId: string | null;
	projection: SessionRecallMode;
	hits: readonly SessionRecallHit[];
	scannedEntries: number;
	scannedTexts: number;
	scanLimitReached: boolean;
	sourceLimitReached: boolean;
	resultLimitReached: boolean;
}

export type MemorySearchStatus = "fts-ready" | "degraded";

export interface MemoryRuntimeInfo {
	state: "disabled" | "blocked" | "ready" | "error";
	scope?: ProjectScope;
	searchStatus?: MemorySearchStatus;
	error?: string;
}
