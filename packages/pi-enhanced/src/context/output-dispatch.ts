import { getCurrentTools } from "@earendil-works/pi-ai";
import { object, sourceDigest } from "../memory/disclosure.ts";
import type { ContextMessage, ToolOutputProtection } from "./contracts.ts";
import { CONTEXT_RESTORE } from "./source-history.ts";

function deny(): never {
	throw new Error("Protected Context output is unavailable for this model request");
}

function textContent(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!Array.isArray(value) || !value.every((part) => part?.type === "text" && typeof part.text === "string")) return;
	return value.map((part) => part.text).join("\n");
}

function messagesAdapter(body: Record<string, unknown>, api: string): Record<string, unknown> {
	const messages: Record<string, unknown>[] = [];
	let tools: unknown[] = Array.isArray(body.tools) ? body.tools : [];
	const choice = object(body.tool_choice);
	if (api === "anthropic-messages") {
		if (!Array.isArray(body.messages)) deny();
		for (const msg of body.messages) {
			if (!object(msg)) deny();
			const parts: unknown[] = Array.isArray(msg.content) ? msg.content : [];
			if (msg.role === "assistant") {
				const uses = parts.map(object).filter((p) => p?.type === "tool_use");
				messages.push({ ...msg, tool_calls: uses.map((p) => ({ id: p!.id, function: { name: p!.name } })) });
			} else if (msg.role === "user" && parts.some((part) => object(part)?.type === "tool_result")) {
				for (const part of parts) {
					const block = object(part);
					messages.push(
						block?.type === "tool_result"
							? { role: "tool", tool_call_id: block.tool_use_id, content: block.content }
							: { role: "user", content: [part] },
					);
				}
			} else {
				if (msg.role === "system")
					for (const part of parts) {
						const block = object(part);
						const tool = object(block?.tool);
						if (block?.type === "tool_removal") tools = tools.filter((t) => object(t)?.name !== tool?.name);
						if (block?.type === "tool_addition" && tool?.type === "tool_definition") {
							const definition = object(tool.definition);
							tools = [...tools.filter((t) => object(t)?.name !== definition?.name), definition];
						}
					}
				messages.push(msg);
			}
		}
	} else {
		if (!Array.isArray(body.input)) deny();
		let assistant: Record<string, unknown>[] = [];
		const flush = () => {
			if (!assistant.length) return;
			const calls = assistant.filter((part) => part.type === "function_call" || part.type === "custom_tool_call");
			messages.push({
				role: "assistant",
				replay: assistant,
				tool_calls: calls.map((part) => ({
					id: part.call_id,
					function: { name: part.name },
				})),
			});
			assistant = [];
		};
		for (const part of body.input) {
			if (!object(part)) deny();
			if (
				part.type === "reasoning" ||
				part.role === "assistant" ||
				part.type === "function_call" ||
				part.type === "custom_tool_call"
			) {
				assistant.push(part);
				continue;
			}
			flush();
			if (part.type === "function_call_output" || part.type === "custom_tool_call_output") {
				messages.push({ role: "tool", tool_call_id: part.call_id, content: part.output });
			} else {
				if ((part.type === "additional_tools" || part.type === "tool_search_output") && Array.isArray(part.tools))
					tools = [...tools, ...part.tools];
				messages.push(
					part.role === "user" && Array.isArray(part.content)
						? {
								...part,
								content: part.content.map((p: Record<string, unknown>) =>
									p?.type === "input_text" ? { ...p, type: "text" } : p,
								),
							}
						: part,
				);
			}
		}
		flush();
	}
	return {
		messages,
		tools: tools
			.filter((tool) => api === "anthropic-messages" || object(tool)?.type === "function")
			.map((tool) => ({ type: "function", function: tool })),
		tool_choice: choice
			? choice.type === "auto" || choice.type === "any"
				? "auto"
				: { function: { name: choice.name } }
			: body.tool_choice,
	};
}

/** Bind the authorized result to its assistant call and recovery channel in one provider request. */
export function createOutputPayloadCheck(
	items: readonly ToolOutputProtection[],
	transcript: readonly ContextMessage[] = [],
) {
	const paired = items.filter((item) => !item.carrier);
	const carriers = new Map(items.flatMap(item => item.carrier ? [[item.textDigest, item.carrier] as const] : []));
	const carrierCounts = new Map<string, number>();
	if (carriers.size) {
		const trusted = new Set<string>();
		for (const message of transcript) {
			if (message.role !== "user" && message.role !== "custom") continue;
			const content = textContent(message.content);
			if (content === undefined) continue;
			const digest = sourceDigest(content);
			if (!carriers.has(digest)) continue;
			carrierCounts.set(digest, (carrierCounts.get(digest) ?? 0) + 1);
			const expected = carriers.get(digest) === "catalog" ? "pi-enhanced-context-reference-catalog" : "pi-enhanced-context-task";
			if (message.role === "custom" && message.customType === expected) trusted.add(digest);
		}
		if (trusted.size !== carriers.size) deny();
	}
	const direct = items.some((item) => item.reference && !item.hostRestore);
	let initial: string | undefined;
	return (payload: unknown, api: string) => {
		let body = object(payload);
		const native = api === "pi-messages" || api.startsWith("faux:");
		const responses = ["openai-responses", "azure-openai-responses", "openai-codex-responses"].includes(api);
		if (!body) deny();
		if (responses || api === "anthropic-messages") body = messagesAdapter(body, api);
		else if (!native && api !== "openai-completions") deny();
		const required = new Map(
			paired.map((item) => [responses ? item.toolCallId.split("|", 1)[0] : item.toolCallId, item]),
		);
		if (required.size !== paired.length) deny();
		const messages = native ? object(body.context)?.messages : body.messages;
		if (!Array.isArray(messages)) deny();
		const results = new Map<string, string>();
		const calls = new Map<string, string>();
		const summaryCounts = new Map<string, number>();
		for (const [index, message] of messages.entries()) {
			if (message?.role === "user" && carriers.size) {
				const text = textContent(message.content);
				if (text !== undefined) {
					const digest = sourceDigest(text);
					if (carriers.has(digest)) summaryCounts.set(digest, (summaryCounts.get(digest) ?? 0) + 1);
				}
			}
			if (message?.role === (native ? "toolResult" : "tool")) {
				const id = native ? message.toolCallId : message.tool_call_id;
				const item = required.get(id);
				if (!item) continue;
				const text = textContent(message.content);
				if (text === undefined || results.has(id)) deny();
				const digest = sourceDigest(text);
				if (digest !== item.textDigest) deny();
				results.set(id, digest);
			}
			if (message?.role !== "assistant") continue;
			const group: unknown =
				native && Array.isArray(message.content)
					? message.content.filter((part: unknown) => object(part)?.type === "toolCall")
					: message.tool_calls;
			if (!Array.isArray(group) || !group.some((call) => required.has(call?.id))) continue;
			const ids = new Set(group.map((call) => call?.id));
			if (ids.size !== group.length || ids.has(undefined)) deny();
			for (let j = 1; j <= group.length; j++) {
				const result = messages[index + j];
				if (
					result?.role !== (native ? "toolResult" : "tool") ||
					!ids.delete(native ? result.toolCallId : result.tool_call_id)
				)
					deny();
			}
			const digest = sourceDigest(JSON.stringify(message));
			for (const call of group) {
				const item = required.get(call.id);
				if (!item) continue;
				if (calls.has(call.id) || (native ? call.name : call.function?.name) !== item.toolName) deny();
				calls.set(call.id, digest);
			}
		}
		if (calls.size !== required.size || results.size !== required.size || summaryCounts.size !== carriers.size)
			deny();
		for (const [digest, count] of carrierCounts) if (summaryCounts.get(digest) !== count) deny();
		let restore: unknown;
		if (direct) {
			const definitions = native
				? getCurrentTools(messages).filter((tool) => tool.name === CONTEXT_RESTORE)
				: Array.isArray(body.tools)
					? body.tools.filter((tool) => tool?.type === "function" && tool.function?.name === CONTEXT_RESTORE)
					: [];
			const choice = body.tool_choice;
			if (
				definitions.length !== 1 ||
				(choice !== undefined &&
					choice !== "auto" &&
					choice !== "required" &&
					object(object(choice)?.function)?.name !== CONTEXT_RESTORE)
			)
				deny();
			restore = definitions[0];
		}
		// Keep only a digest across callbacks. A provider replay field, sibling call, or trusted checkpoint
		// removed by a later hook changes the fingerprint even when the result text still appears elsewhere.
		const fingerprint = sourceDigest(JSON.stringify([[...calls], [...results], [...summaryCounts], restore]));
		if (initial !== undefined && fingerprint !== initial) deny();
		initial = fingerprint;
	};
}
