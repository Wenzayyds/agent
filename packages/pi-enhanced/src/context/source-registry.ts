import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KnowledgeService } from "../knowledge/service.ts";

type Session = ExtensionContext["sessionManager"];
type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;

interface SourceRegistry {
	owners: WeakMap<Session, ExtensionAPI>;
	pages: WeakMap<Session, (host: boolean) => boolean>;
	knowledge: WeakMap<Session, () => KnowledgeService | undefined>;
	legacyBoundaries: WeakMap<Session, number>;
	memoryViews: WeakSet<ToolResult>;
	knowledgeHints?: WeakMap<object, { reference: string; host: boolean }>;
	referenceCatalogs?: WeakMap<Session, AgentMessage>;
	knowledgeOnlyPaging?: WeakSet<Session>;
}

// Pi loads separate extension entry points with separate module caches. The registry
// uses the host's session identity and weak references, and is never serialized.
const key = Symbol.for("wz-agent.pi-enhanced.source-registry.v1");
const host: typeof globalThis & { [key]?: SourceRegistry } = globalThis;

host[key] ??= {
	owners: new WeakMap(),
	pages: new WeakMap(),
	knowledge: new WeakMap(),
	legacyBoundaries: new WeakMap(),
	memoryViews: new WeakSet(),
};

export const sourceRegistry = host[key];
// Only details objects created for this request can carry a Knowledge paging hint.
export const knowledgeHints = (sourceRegistry.knowledgeHints ??= new WeakMap());
export const REFERENCE_CATALOG_TYPE = "pi-enhanced-context-reference-catalog";
// A saved or model-supplied message cannot impersonate the current Context projection.
export const referenceCatalogs = (sourceRegistry.referenceCatalogs ??= new WeakMap());
export const knowledgeOnlyPaging = (sourceRegistry.knowledgeOnlyPaging ??= new WeakSet());

export function withKnowledgeHint(details: ToolResult["details"], hint: { reference: string; host: boolean }) {
	const view = details && typeof details === "object" ? structuredClone(details) : {};
	knowledgeHints.set(view, hint);
	return view;
}
