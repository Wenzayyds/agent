import { describe, expect, it } from "vitest";
import { estimateContextMessages } from "../../src/context/budget.ts";
import type { ContextMessage, ToolOutputState } from "../../src/context/contracts.ts";
import { selectPreparedContext } from "../../src/context/selector.ts";
import { processToolOutputs } from "../../src/context/tool-output.ts";
import { selectPreparedContext as selectV22 } from "./fixtures/context-selector-v22.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function random(seed: number) {
	return (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
}

function selectionFixture(seed: number, wellPaired: boolean) {
	const next = random(seed);
	const messages: ContextMessage[] = [];
	const protectedResults: [number, boolean][] = [];
	const deferred: ContextMessage[] = [];
	let timestamp = 0;
	const text = () => "长 evidence ".repeat(1 + next(240));
	for (let turn = 0, turns = 6 + next(32); turn < turns; turn++) {
		messages.push({ role: "user", content: text(), timestamp: timestamp++ });
		messages.push(...deferred.splice(0));
		if (next(17) === 0) {
			messages.push({ role: "compactionSummary", summary: text(), tokensBefore: 1_024, timestamp: timestamp++ });
		}
		const count = next(4);
		const toolName = next(3) === 0 ? "finish_repair" : "read";
		const ids = Array.from({ length: count }, (_, position) => wellPaired ? `${turn}:${position}` : String(next(40)));
		messages.push({
			role: "assistant",
			content: [
				{ type: "text", text: text() },
				...ids.map((id) => ({ type: "toolCall" as const, id, name: toolName, arguments: {} })),
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "offline",
			usage,
			stopReason: count > 0 ? "toolUse" : "stop",
			timestamp: timestamp++,
		});
		for (const id of ids) {
			const result: ContextMessage = {
				role: "toolResult",
				toolName,
				toolCallId: id,
				content: [{ type: "text", text: text() }],
				timestamp: timestamp++,
				isError: next(17) === 0,
			};
			const rare = next(13);
			if (!wellPaired && rare === 0) continue;
			if (!wellPaired && rare === 1) {
				deferred.push(result);
				continue;
			}
			if (next(5) === 0) protectedResults.push([messages.length, next(2) === 0]);
			messages.push(result);
			if (!wellPaired && rare === 2) messages.push({ ...result, timestamp: timestamp++ });
		}
		if (next(11) === 0) {
			messages.push({ role: "custom", customType: "evidence", content: text(), display: false, timestamp: timestamp++ });
		}
	}
	const before = estimateContextMessages(messages);
	return { messages, before, protectedResults, next };
}

describe("CTX-V2.3 frozen V2.2 selection oracle", () => {
	it.each([false, true])("matches complete outputs with enhanced compaction %s", (compact) => {
		for (let i = 0; i < 300; i++) {
			const seed = ((i + 1) * 0x9e3779b1) >>> 0;
			const { messages, before, protectedResults, next } = selectionFixture(seed, i % 3 !== 0);
			const processed = processToolOutputs(messages, {
				compact,
				config: { enabled: i % 2 === 0, maximumTextCharacters: 360 },
			});
			for (const [index, recoverable] of protectedResults) {
				const message = processed.messages[index];
				if (message.role !== "toolResult") throw new Error("invalid fixture");
				const state: ToolOutputState = {
					representation: recoverable ? "offloaded" : "original",
					retention: recoverable ? "recoverable" : "required",
					recoveryAvailable: recoverable,
					protection: {
						toolName: message.toolName,
						toolCallId: message.toolCallId,
						textDigest: "fixture",
						reference: recoverable ? `v1:${"a".repeat(64)}` : undefined,
					},
				};
				processed.states.set(message, state);
			}
			for (const target of [1, next(before), before + 1]) {
				const opts = {
					compact,
					budget: {
						maximumEstimatedTokens: target,
						reserveEstimatedTokens: 0,
						recentMessagesToKeep: next(12),
					},
				};
				expect(
					selectPreparedContext(processed, opts, before),
					`seed=${seed} compact=${compact} target=${target}`,
				).toEqual(selectV22(processed, opts, before));
			}
		}
	});
});

it("re-estimates after removing a malformed imported system entry with non-finite cost", () => {
	const messages: ContextMessage[] = [
		{ role: "user", content: "start", timestamp: 1 },
		{ role: "system", content: "legacy", sections: { malformed: 123 }, timestamp: 2 } as unknown as ContextMessage,
		{ role: "user", content: "unaffected", timestamp: 3 },
		{ role: "user", content: "latest", timestamp: 4 },
	];
	const processed = processToolOutputs(messages, { config: { enabled: false, maximumTextCharacters: 100 } });
	const before = estimateContextMessages(messages);
	expect(before).toBeNaN();
	for (const compact of [false, true]) {
		const opts = { compact, budget: { maximumEstimatedTokens: 8, reserveEstimatedTokens: 0, recentMessagesToKeep: 0 } };
		const actual = selectPreparedContext(processed, opts, before);
		expect(actual).toEqual(selectV22(processed, opts, before));
		expect(Number.isFinite(actual.afterEstimatedTokens)).toBe(true);
	}
});

it("preserves a shared result when a duplicate call ID occurs in a different group", () => {
	const id = "shared";
	const call: ContextMessage = {
		role: "assistant",
		content: [{ type: "toolCall", name: "finish_repair", id, arguments: {} }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "offline",
		usage,
		stopReason: "toolUse",
		timestamp: 5,
	};
	const result: ContextMessage = {
		role: "toolResult",
		toolName: "finish_repair",
		toolCallId: id,
		content: [{ type: "text", text: "receipt ".repeat(100) }],
		isError: false,
		timestamp: 6,
	};
	const messages: ContextMessage[] = [
		{ role: "user", content: "old", timestamp: 1 },
		call,
		result,
		{ role: "user", content: "intermediate", timestamp: 2 },
		{ ...call },
		{ role: "user", content: "latest", timestamp: 3 },
	];
	const processed = processToolOutputs(messages, { config: { enabled: false, maximumTextCharacters: 100 } });
	for (const compact of [false, true]) {
		const opts = { compact, budget: { maximumEstimatedTokens: 1, reserveEstimatedTokens: 0, recentMessagesToKeep: 0 } };
		const before = estimateContextMessages(messages);
		const actual = selectPreparedContext(processed, opts, before);
		expect(actual).toEqual(selectV22(processed, opts, before));
		expect(actual.messages).toContain(result);
	}
});

it.each([false, true])("uses the exact V2.2 stop at unsafe aggregate boundaries (compact=%s)", compact => {
	const systemCost = (characters: number, timestamp: number): ContextMessage =>
		({ role: "system", content: "", sections: { imported: { length: characters } }, timestamp }) as unknown as ContextMessage;
	const user = (content: string, timestamp: number): ContextMessage => ({ role: "user", content, timestamp });
	const integerLimit = Number.MAX_SAFE_INTEGER;
	const messageSets = [-1, 0, 1, 2].map(delta => [
		user("abcd", 1), systemCost((integerLimit + delta - 2) * 4, 2), user("last", 3),
	]);
	messageSets.push([
		user("abcd", 1), systemCost(2 ** 57, 2), systemCost(-(2 ** 57), 3),
		user("short", 4), user("last".repeat(1_200), 5),
	]);
	for (const messages of messageSets) {
		const processed = processToolOutputs(messages, { config: { enabled: false, maximumTextCharacters: 100 } });
		const before = estimateContextMessages(messages);
		for (const maximumEstimatedTokens of [2, 1150, integerLimit, integerLimit + 7]) {
			const opts = { compact, budget: { maximumEstimatedTokens, reserveEstimatedTokens: 0, recentMessagesToKeep: 1 } };
			const actual = selectPreparedContext(processed, opts, before);
			expect(actual).toEqual(selectV22(processed, opts, before));
			expect(actual.afterEstimatedTokens).toBe(estimateContextMessages(actual.messages));
		}
	}
});
