import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactMemoryOutput, truncateMemoryOutput } from "../src/memory/output-safety.ts";

const traceType = "enhanced-debug-trace";
const instruction =
	"调试期间，每次调用工具前，请用单独一行「操作说明：…」向用户简述本步目标及已观察到的依据。只写可核实的事实，省略凭据、文件正文和记忆原文。";

function fields(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function resultSummary(tool: string, result: unknown) {
	const { details, content } = fields(result);
	const data = fields(details);
	const summary: Record<string, string | number | null> = {};
	if (Array.isArray(content)) {
		summary.textBytes = content.reduce((bytes, block) => {
			const { type, text } = fields(block);
			return bytes + (type === "text" && typeof text === "string" ? Buffer.byteLength(text) : 0);
		}, 0);
	}
	if ((typeof data.exitCode === "number" && Number.isSafeInteger(data.exitCode)) || data.exitCode === null) {
		summary.exitCode = data.exitCode;
	}
	if (tool === "run_tests") {
		if (
			typeof data.status === "string" &&
			["passed", "failed", "timeout", "skipped", "execution_error", "sandbox_error", "unsupported"].includes(
				data.status,
			)
		) {
			summary.status = data.status;
		}
		for (const key of ["passed", "failed"] as const) {
			const n = data[key];
			if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) summary[key] = n;
		}
	}
	if (tool === "enhanced_memory_search") {
		const { mode, fallbackReason } = fields(data.retrieval);
		if (typeof mode === "string" && ["lexical", "semantic", "hybrid"].includes(mode)) summary.mode = mode;
		if (typeof data.count === "number" && Number.isSafeInteger(data.count) && data.count >= 0)
			summary.count = data.count;
		if (typeof fallbackReason === "string") {
			summary.fallbackReason =
				/^[a-z]+(?:-[a-z]+)+$/u.test(fallbackReason) && fallbackReason.length <= 64 ? fallbackReason : "other";
		}
	}
	return summary;
}

export default function debugTrace(pi: ExtensionAPI): void {
	let run: string;
	let turn = 0;
	pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${instruction}` }));
	pi.on("agent_start", () => {
		run = randomUUID();
		turn = 0;
	});
	pi.on("turn_start", (event) => {
		turn = event.turnIndex + 1;
		pi.appendEntry(traceType, { event: "turn_start", run, turn });
	});
	pi.on("tool_execution_start", (event) => {
		pi.appendEntry(traceType, {
			event: "tool_start",
			run,
			turn,
			tool: event.toolName,
			callId: event.toolCallId,
			parentCallId: event.parentToolCallId,
		});
	});
	pi.on("tool_execution_end", (event) => {
		pi.appendEntry(traceType, {
			event: "tool_end",
			run,
			turn,
			tool: event.toolName,
			callId: event.toolCallId,
			parentCallId: event.parentToolCallId,
			isError: event.isError,
			durationMs: event.durationMs,
			...resultSummary(event.toolName, event.result),
		});
	});
	pi.on("turn_end", (event, ctx) => {
		let note: string | undefined;
		if (event.message.role === "assistant") {
			for (const block of event.message.content) {
				if (block.type !== "text") continue;
				const line = /^操作说明[：:][ \t]*([^\r\n]+)/mu.exec(block.text)?.[1]?.trim();
				if (line) {
					note = truncateMemoryOutput(redactMemoryOutput(line, ctx.cwd), 300);
					break;
				}
			}
		}
		return {
			entries: [
				...event.entries,
				{
					type: "custom",
					customType: traceType,
					data: {
						event: "turn_end",
						run,
						turn,
						outcome: event.outcome,
						note,
						stopReason: event.message.role === "assistant" ? event.message.stopReason : undefined,
						assistantEntryId: event.messageEntryId,
						toolResultEntryIds: event.toolResultEntryIds,
					},
				},
			],
		};
	});
}
