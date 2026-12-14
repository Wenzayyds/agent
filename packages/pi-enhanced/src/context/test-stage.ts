import { createHash } from "node:crypto";
import type { ExtensionFactory, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { deduplicateRuntimeReads, previewToolOutput } from "./tool-output.ts";

export interface TestStageContext {
	stage: "generation" | "revision" | "diagnosis";
	sourceFiles?: readonly string[];
	prompt?: string;
	draftHash?: string;
}

export interface TestContextEvent {
	stage: TestStageContext["stage"];
	sequence: number;
	sessionId: string;
	leafId: string | null;
}

export const testDraftHash = (text: string) => createHash("sha256").update(text).digest("hex");

// The projection is conversation-local. Start a fresh transcript only at a host-issued
// revision or diagnosis prompt. Pi's durable branch and earlier tool chains stay intact.
export function createTestStageContext(
	profile: TestStageContext,
	onApplied?: (event: TestContextEvent) => void,
): ExtensionFactory {
	if (profile.stage !== "generation" && !profile.prompt) throw Error("MA4_CONTEXT_STAGE_MISMATCH");
	return (pi) => {
		let sequence = 0;
		pi.on("context", (event, ctx) => {
			const applied = () =>
				onApplied?.({
					stage: profile.stage,
					sequence: ++sequence,
					sessionId: ctx.sessionManager.getSessionId(),
					leafId: ctx.sessionManager.getLeafId(),
				});
			if (profile.stage === "generation" || !profile.prompt) {
				applied();
				return;
			}
			const pivot = event.messages.findLastIndex(
				(m) =>
					m.role === "user" &&
					(typeof m.content === "string"
						? m.content
						: m.content.map((b) => (b.type === "text" ? b.text : "")).join("")) === profile.prompt,
			);
			if (pivot < 0) return;
			const messages = event.messages.filter((m, i) => i >= pivot || (m.role === "system" && i < pivot));
			applied();
			return { messages };
		});
	};
}

// One tracker per Test Agent session stage. A complete read must have a matching
// successful tool result. Comparing the text before projection avoids preview collisions.
export function trackTestReads() {
	const latest = new Map<string, string>();
	let repeats = 0;
	return (event: Pick<TurnEndEvent, "message" | "toolResults" | "outcome">) => {
		const calls =
			event.message.role === "assistant" ? event.message.content.filter((b) => b.type === "toolCall") : [];
		let repeated = event.outcome === "completed" && calls.length > 0 && event.toolResults.length === calls.length;
		for (const [i, call] of calls.entries()) {
			const result = event.toolResults[i];
			const { path, offset, limit } = call.arguments;
			const block = result?.content[0];
			if (
				call.name !== "read" ||
				typeof path !== "string" ||
				offset !== undefined ||
				limit !== undefined ||
				!result ||
				result.toolCallId !== call.id ||
				result.toolName !== "read" ||
				result.isError ||
				result.content.length !== 1 ||
				block?.type !== "text" ||
				block.text.length > 4000 ||
				(result.details && typeof result.details === "object" && "truncation" in result.details)
			) {
				repeated = false;
				continue;
			}
			if (latest.get(path) !== block.text) repeated = false;
			latest.set(path, block.text);
		}
		repeats = repeated ? repeats + 1 : 0;
		return repeats >= 2;
	};
}

interface WireMessage {
	role: string;
	tool_call_id?: string;
	tool_calls?: { id: string; function: { name: string; arguments: string } }[];
	content?: string | { type: string; text?: string }[] | null;
}

// A short module of plain functions can be read without showing the proposed
// solution. Keep the normal read view when we can't summarize the interface.
function pythonInterfacePreview(text: string) {
	const signatures: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim() || /^\s|^#|^(?:from|import)\s/.test(line)) continue;
		const signature = /^(def\s+[a-zA-Z_]\w*\s*\([^()]*\)\s*(?:->[^:]+)?:)/.exec(line);
		if (!signature) return;
		signatures.push(signature[1]!);
	}
	if (!signatures.length) return;
	return [
		"[Signatures only. Derive expectations from the user contract. Use offset/limit for necessary source details.]",
		...signatures,
	].join("\n");
}

// Run at the trusted dispatch boundary as an additional check: extension exceptions
// must never silently send an unprojected, stale or incomplete branch.
export function projectTestRequest(body: Record<string, unknown>, profile: TestStageContext, hint = "") {
	const messages = body.messages as WireMessage[];
	const firstUser = messages.find((m) => m.role === "user");
	if (
		profile.stage !== "generation" &&
		profile.prompt &&
		(typeof firstUser?.content === "string"
			? firstUser.content
			: firstUser?.content?.map((p) => p.text ?? "").join("")) !== profile.prompt
	)
		throw Error("MA4_CONTEXT_STAGE_MISMATCH");
	const pending = new Map<string, { path?: string; paged?: boolean }>();
	const seen = new Set<string>();
	const shortened = messages.map((m, i) => {
		if (hint && i === 0 && m.role === "system" && typeof m.content === "string")
			return { ...m, content: m.content + "\n" + hint };
		if (m.role === "tool") {
			const id = m.tool_call_id;
			if (!id || !pending.has(id)) throw Error("MA4_CONTEXT_TOOL_PAIR");
			const call = pending.get(id)!;
			pending.delete(id);
			if (!call.paged && call.path && typeof m.content === "string") {
				if (profile.stage !== "diagnosis" && call.path.endsWith(".py") && profile.sourceFiles?.includes(call.path)) {
					const preview = pythonInterfacePreview(m.content);
					if (preview && preview.length <= 4000) return { ...m, content: preview };
				}
				if (m.content.length <= 4000) return m;
				const notice =
					"\n[Long read preview. Use read with path " +
					JSON.stringify(call.path) +
					" and line offset/limit for the complete authorized source.]\n";
				return { ...m, content: previewToolOutput(m.content, 4000, notice, 0.6) };
			}
		} else {
			if (pending.size) throw Error("MA4_CONTEXT_TOOL_PAIR");
			for (const c of m.tool_calls ?? []) {
				if (m.role !== "assistant" || !c.id || seen.has(c.id)) throw Error("MA4_CONTEXT_TOOL_PAIR");
				seen.add(c.id);
				const args = c.function.name === "read" ? JSON.parse(c.function.arguments) : {};
				pending.set(c.id, {
					path: typeof args.path === "string" ? args.path : undefined,
					paged: args.offset !== undefined || args.limit !== undefined,
				});
			}
		}
		return m;
	});
	if (pending.size) throw Error("MA4_CONTEXT_TOOL_PAIR");
	// Deduplicate only complete identical original reads, never two similar previews.
	const compact = deduplicateRuntimeReads(body)?.messages as WireMessage[] | undefined;
	return { ...body, messages: shortened.map((m, i) => (compact && compact[i] !== messages[i] ? compact[i] : m)) };
}
