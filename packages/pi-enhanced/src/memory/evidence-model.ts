/** Loopback OpenAI Chat Completions transport shared by both stages. The existing
 * budget gateway requires streaming, an explicit output cap and its scoped token. */
export interface EvidenceModelCall {
	operation: "understand" | "judge";
	inputTokens: number | null;
	outputTokens: number | null;
	latencyMs: number;
	ok: boolean;
	providerError?: EvidenceProviderError;
}

export interface EvidenceProviderError {
	httpStatus: number;
	type: string;
	message: string;
	param?: string;
}

export interface EvidenceModelOptions {
	endpoint: string;
	model: string;
	timeoutMs?: number;
	gateway?: { clientToken: string; dispatchPermit?: () => string | undefined; disableThinking?: boolean };
	onCall?: (call: EvidenceModelCall) => void;
}

export class EvidenceJudgeError extends Error {
	readonly code: "invalid-response" | "input-limit" | "unavailable" | "timeout" | "aborted" | "invalid-config";
	constructor(code: EvidenceJudgeError["code"]) {
		super(code === "invalid-response" ? "Invalid evidence response" : `Evidence judge: ${code}`);
		this.name = "EvidenceJudgeError";
		this.code = code;
	}
}

export const EVIDENCE_REQUEST_BYTES = 131_072;
const RESPONSE_BYTES = 3 * 1024 * 1024;
const ERROR_BODY_BYTES = 4096;
const PROVIDER_ERROR_PARAMS = new Set([
	"response_format",
	"max_tokens",
	"messages",
	"model",
	"stream_options",
	"temperature",
]);
const PROVIDER_ERROR_TYPES = new Set([
	"invalid_request_error",
	"authentication_error",
	"permission_error",
	"not_found_error",
	"rate_limit_error",
	"insufficient_quota",
	"server_error",
	"api_error",
	"overloaded_error",
]);

function rejectResponse(): never {
	throw new EvidenceJudgeError("invalid-response");
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function boundedStream(response: Response, limitBytes = RESPONSE_BYTES): Promise<string> {
	if (!response.body) return rejectResponse();
	const reader = response.body.getReader();
	const buffers: Uint8Array[] = [];
	let bytes = 0;
	try {
		if (Number(response.headers.get("content-length")) > limitBytes) return rejectResponse();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limitBytes) return rejectResponse();
			buffers.push(value);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers, bytes));
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

async function providerError(response: Response): Promise<EvidenceProviderError> {
	const diagnostic: EvidenceProviderError = {
		httpStatus: response.status,
		type: "unknown",
		message: "Provider error details unavailable.",
	};
	try {
		const envelope: unknown = JSON.parse(await boundedStream(response, ERROR_BODY_BYTES));
		if (!isObject(envelope) || !isObject(envelope.error)) return diagnostic;
		const { type, message, param, code } = envelope.error;
		if (typeof type === "string" && PROVIDER_ERROR_TYPES.has(type)) diagnostic.type = type;
		if (typeof param === "string" && PROVIDER_ERROR_PARAMS.has(param)) diagnostic.param = param;
		// Providers can echo prompts, headers or credentials in every free-text field.
		// Store a fixed summary only when we recognize the provider's complaint.
		const complaint = (typeof message === "string" ? message : "")
			.toLowerCase()
			.replace(/['"]/gu, "")
			.replace(/\s+/gu, " ")
			.trim()
			.replace(/^invalid parameter:\s*/u, "");
		if (
			code === "context_length_exceeded" ||
			/^(?:this models maximum context length is|the maximum context length of this model is) \d+ tokens\b/u.test(
				complaint,
			)
		) {
			diagnostic.message = "The requested context length exceeds the model limit.";
		} else if (
			/^(?:max_tokens is too large\b|invalid max_tokens: integer above maximum value\b|invalid max_tokens value, (?:the )?valid range of max_tokens is\b)/u.test(
				complaint,
			)
		) {
			diagnostic.message = "The requested max_tokens is outside the provider's supported limits.";
		} else if (
			/^(?:the )?messages (?:(?:field|parameter) )?must (?:contain|include) (?:the word )?json\b/u.test(complaint)
		) {
			diagnostic.message = "The provider requires messages to mention JSON when requesting JSON output.";
		} else if (/^response_format (?:of type json_object )?(?:is )?(?:not supported|unsupported)\b/u.test(complaint)) {
			diagnostic.message = "The requested response_format is unsupported.";
		}
	} catch {
		// Keep the observed HTTP status even when the body is incomplete, malformed or over budget.
	}
	return diagnostic;
}

function parseStream(text: string, call: EvidenceModelCall): unknown {
	const fragments: string[] = [];
	let done = false;
	let stopped = false;
	for (const block of text.replace(/\r\n/gu, "\n").split("\n\n")) {
		const data = block
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (!data) continue;
		if (done) return rejectResponse();
		if (data === "[DONE]") {
			done = true;
			continue;
		}
		const item: unknown = JSON.parse(data);
		if (!isObject(item) || item.error || !Array.isArray(item.choices) || item.choices.length > 1)
			return rejectResponse();
		if (isObject(item.usage)) {
			call.inputTokens = count(item.usage.prompt_tokens);
			call.outputTokens = count(item.usage.completion_tokens);
		}
		for (const choice of item.choices) {
			if (!isObject(choice) || choice.index !== 0 || stopped || !isObject(choice.delta)) return rejectResponse();
			if (choice.delta.tool_calls || choice.delta.function_call || choice.delta.refusal) return rejectResponse();
			if (choice.delta.content != null) {
				if (typeof choice.delta.content !== "string") return rejectResponse();
				fragments.push(choice.delta.content);
			}
			if (choice.finish_reason != null) {
				if (choice.finish_reason !== "stop") return rejectResponse();
				stopped = true;
			}
		}
	}
	if (!done || !stopped) return rejectResponse();
	return JSON.parse(fragments.join("")) as unknown;
}

export function createEvidenceRequest(options: EvidenceModelOptions) {
	const { endpoint, model, timeoutMs = 30_000, gateway, onCall } = options;
	// Match literal loopback, before URL normalization can reinterpret a hostname.
	if (
		!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/(?:v1(?:\/chat\/completions)?|chat\/completions)?)?\/?$/u.test(
			endpoint,
		) ||
		!/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/u.test(model) ||
		(!gateway && /cloud/i.test(model)) ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 120_000 ||
		(gateway && !/^[!-~]{1,1024}$/u.test(gateway.clientToken))
	)
		throw new EvidenceJudgeError("invalid-config");
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		throw new EvidenceJudgeError("invalid-config");
	}
	if (!["/", "/v1", "/v1/", "/v1/chat/completions", "/chat/completions"].includes(url.pathname))
		throw new EvidenceJudgeError("invalid-config");
	if (!url.pathname.endsWith("chat/completions")) url.pathname = "/v1/chat/completions";
	return async function request<T>(
		operation: EvidenceModelCall["operation"],
		instruction: string,
		input: unknown,
		maxTokens: number,
		validate: (value: unknown) => T,
		signal?: AbortSignal,
	): Promise<T> {
		const systemInstruction = /\b(?:return|output) only a (?:compact )?JSON object\b/iu.test(instruction)
			? instruction
			: `${instruction}\nReturn only a JSON object.`;
		const body = JSON.stringify({
			model,
			stream: true,
			stream_options: { include_usage: true },
			temperature: 0,
			...(gateway?.disableThinking && { thinking: { type: "disabled" } }),
			max_tokens: maxTokens,
			response_format: { type: "json_object" },
			messages: [
				{ role: "system", content: systemInstruction },
				{ role: "user", content: JSON.stringify(input) },
			],
		});
		if (Buffer.byteLength(body) > EVIDENCE_REQUEST_BYTES) throw new EvidenceJudgeError("input-limit");
		if (signal?.aborted) throw new EvidenceJudgeError("aborted");
		const timeout = AbortSignal.timeout(timeoutMs);
		const started = performance.now();
		const call: EvidenceModelCall = { operation, inputTokens: null, outputTokens: null, latencyMs: 0, ok: false };
		try {
			const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
			if (gateway) {
				headers.authorization = `Bearer ${gateway.clientToken}`;
				const permit = gateway.dispatchPermit?.();
				if (permit) headers["x-pi-budget-permit"] = permit;
			}
			// No await between the caller's authorization check and dispatch.
			const response = await fetch(url, {
				method: "POST",
				body,
				headers,
				redirect: "error",
				credentials: "omit",
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
			if (!response.ok) {
				call.providerError = await providerError(response);
				throw new EvidenceJudgeError("unavailable");
			}
			const text = await boundedStream(response);
			let result: T;
			try {
				result = validate(parseStream(text, call));
			} catch {
				return rejectResponse();
			}
			call.ok = true;
			return result;
		} catch (error) {
			if (signal?.aborted) throw new EvidenceJudgeError("aborted");
			if (timeout.aborted && !call.providerError) throw new EvidenceJudgeError("timeout");
			throw error instanceof EvidenceJudgeError ? error : new EvidenceJudgeError("unavailable");
		} finally {
			call.latencyMs = Math.round(performance.now() - started);
			onCall?.(call);
		}
	};
}
