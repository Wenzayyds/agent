import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { loadMemoryConfig } from "../../src/memory/config.ts";
import type { createEvidenceJudge, EvidenceModelCall } from "../../src/memory/evidence-judge.ts";
import type { EvidenceSelectionTrace } from "../../src/memory/evidence-selection.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { QdrantVectorIndex } from "../../src/memory/qdrant-vector-index.ts";
import { SemanticSearchAdapter } from "../../src/memory/semantic-search-adapter.ts";
import { openMemoryService } from "../../src/memory/service.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import { MULTILINGUAL_E5_SMALL } from "../../src/shared/embedding/e5.ts";
import { textSse, toolCallSse } from "../../tests/fixtures/runner-support.ts";
import { flashDataset, flashModel, flashPricing, flashRequestLimit, startEvidenceFlash } from "./evidence-flash.ts";
import {
	type EvidenceDataset,
	type EvidenceObservation,
	parseEvidenceDataset,
	scoreEvidenceRuns,
} from "./evidence-metrics.ts";

interface Session {
	session: AgentSession;
	notes: string[];
}
interface Fixture {
	openSession(
		root: string,
		url: string,
		manager: SessionManager,
		trace: (value: EvidenceSelectionTrace) => void,
		factory?: typeof createEvidenceJudge,
	): Promise<Session>;
	makeModel(): {
		start(): Promise<string>;
		close(): Promise<void>;
		requests: Buffer[];
		replies: { push(...s: (string | (() => { status: number; body: string }))[]): number };
	};
	startTask(session: Session): Promise<string>;
}
const modes = { A: "legacy", B: "decomposition", C: "judge", D: "full" } as const;
type Arm = keyof typeof modes;
const K = 8,
	topK = 3;
const toolName = "enhanced_memory_search";
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
type Store = Awaited<ReturnType<typeof openMemoryService>>;

async function seed(store: Store, data: EvidenceDataset, root: string, taskId: string) {
	const ids = new Map<string, string>();
	for (const [i, row] of data.records.entries()) {
		const ref = "fact-" + i + ".txt";
		writeFileSync(join(root, ref), row.content);
		const scoped = row.access === "outside" || row.access === "conflict";
		const draft = await store.saveCandidate({
			type: scoped ? "episodic" : "semantic",
			kind: scoped ? "experience" : "fact",
			content: row.content,
			source: { type: "file", ref },
			...(scoped && { scope: { kind: "task", id: row.access === "outside" ? "outside-eval-task" : taskId } }),
			...(row.subject && { metadata: { subjectKey: row.subject } }),
		});
		const current = await store.verifyFileFact(
			draft.id,
			{ relativePath: ref, exactExcerpt: row.content },
			draft.revision,
		);
		ids.set(current.id, row.id);
		if (row.access === "withdrawn") writeFileSync(join(root, ref), "Source withdrawn.");
	}
	for (const [id, key] of ids) {
		const row = data.records.find((r) => r.id === key)!;
		expect(Boolean(await store.getVisible(id, { taskId })), key).toBe(row.access === "verified");
	}
	return ids;
}

function wireText(pair: Buffer[], query: string) {
	expect(pair).toHaveLength(2);
	const [first, next] = pair.map(
		(b) =>
			JSON.parse(b.toString()).messages as Array<{
				role: string;
				content: unknown;
				tool_call_id?: string;
				tool_calls?: { id: string; function: { name: string; arguments: string } }[];
			}>,
	);
	expect(first.every((m) => m.role === "system" || m.role === "user")).toBe(true);
	expect([query, [{ type: "text", text: query }]]).toContainEqual(first.findLast((m) => m.role === "user")?.content);
	const calls = next.flatMap((m) => m.tool_calls ?? []);
	expect(calls).toHaveLength(1);
	expect(calls[0].function.name).toBe(toolName);
	expect(JSON.parse(calls[0].function.arguments)).toEqual({ query, limit: topK });
	const results = next.filter((m) => m.role === "tool" && m.tool_call_id === calls[0].id);
	expect(results).toHaveLength(1);
	const content = results[0].content;
	return typeof content === "string" ? content : (content as { text: string }[]).map((b) => b.text).join("\n");
}

function deliveredSpans(arm: Arm, text: string, ids: Map<string, string>) {
	const spans = new Map<string, string[]>();
	function add(id: string, quote: string) {
		const key = ids.get(id);
		if (!key || typeof quote !== "string") throw new Error("Unknown wire evidence");
		spans.set(key, [...(spans.get(key) ?? []), quote]);
	}
	if (arm === "A") {
		for (const block of text.split(/(?=^id=)/mu)) {
			const header = /^id=(\S+) /u.exec(block);
			if (header)
				add(
					header[1],
					block
						.split(/\r?\n/u)
						.filter(
							(line) =>
								!line.startsWith("id=") && !line.startsWith("source=") && !line.startsWith("subjectKey="),
						)
						.join("\n"),
				);
		}
	} else {
		const body = JSON.parse(text) as {
			cells: { candidateId: string; quote: string }[];
			records?: { id: string; content: string }[];
		};
		for (const cell of body.cells) add(cell.candidateId, cell.quote);
		for (const record of body.records ?? []) add(record.id, record.content);
	}
	return spans;
}

function readUsage(arm: Arm, details: unknown) {
	const usage = details as {
		evidence?: { status: string; reason?: string; calls?: EvidenceModelCall[] };
	};
	if (arm === "A") return { status: "legacy", calls: 0, inputTokens: 0, outputTokens: 0 };
	if (!usage.evidence) throw new Error("Requested evidence mode did not execute");
	const calls = usage.evidence.calls;
	const providerErrors = calls?.flatMap((call) =>
		call.providerError ? [{ operation: call.operation, ...call.providerError }] : [],
	);
	const sum = (field: "inputTokens" | "outputTokens") =>
		calls?.every((c) => Number.isFinite(c[field])) ? calls.reduce((s, c) => s + c[field]!, 0) : null;
	return {
		status: usage.evidence.status,
		reason: usage.evidence.reason,
		...(providerErrors?.length && { providerErrors }),
		calls: calls?.length ?? null,
		inputTokens: sum("inputTokens"),
		outputTokens: sum("outputTokens"),
	};
}

function options(size: number) {
	const env = process.env;
	const arms = (env.PI_MEMORY_EVIDENCE_ARMS ?? "A").split(",") as Arm[];
	if (arms.some((a) => !Object.hasOwn(modes, a)) || new Set(arms).size !== arms.length)
		throw new Error("Invalid or duplicate evaluation arm");
	const estimate = size * arms.reduce((n, a) => n + { A: 0, B: 1, C: 1, D: 3 }[a], 0);
	const stub = env.PI_MEMORY_EVIDENCE_PROTOCOL_STUB === "1";
	const cap = Number(env.PI_MEMORY_EVIDENCE_MAX_CALLS ?? (stub ? estimate : 0));
	if (!Number.isSafeInteger(cap) || cap < estimate)
		throw new Error("Reserve up to " + estimate + " judge requests before this experiment");
	const endpoint = env.PI_MEMORY_EVIDENCE_ENDPOINT ?? "http://127.0.0.1:11434/v1";
	const model = stub && !env.PI_MEMORY_EVIDENCE_FLASH ? "evidence-protocol-stub" : env.PI_MEMORY_EVIDENCE_MODEL;
	if (estimate && !model) throw new Error("Name the authorized local/Gateway model explicitly");
	const price = (key: string) => {
		const x = env[key];
		if (x === undefined) return null;
		const n = Number(x);
		if (!x.trim() || !Number.isFinite(n) || n < 0) throw new Error("Invalid unit price");
		return n;
	};
	return {
		arms,
		cap,
		estimate,
		endpoint,
		model,
		stub,
		inputPrice: price("PI_MEMORY_EVIDENCE_INPUT_USD_PER_MILLION"),
		outputPrice: price("PI_MEMORY_EVIDENCE_OUTPUT_USD_PER_MILLION"),
	};
}

// Exercise the actual streaming protocol. This responder never reads benchmark labels.
function protocolReply(body: string): string {
	const request = JSON.parse(body);
	const input = JSON.parse(request.messages[1].content) as {
		query?: string;
		plan?: { needs: unknown[] };
		candidates?: { revision: number; content: string }[];
	};
	if (typeof input.query === "string") {
		const spans = input.query
			.split(/[?？]/u)
			.map((s) => s.trim())
			.filter(Boolean)
			.slice(0, 4);
		return textSse(
			JSON.stringify({
				uncertain: false,
				needs: spans.map((text, i) => ({
					id: "n" + (i + 1),
					text,
					entity: null,
					attribute: null,
					conditions: [],
					answerType: null,
					uncertain: false,
				})),
			}),
			0,
			0,
		);
	}
	if (!input.plan || !input.candidates) throw new Error("Unknown evidence protocol operation");
	return textSse(
		JSON.stringify({
			rows: input.candidates.map((r, i) => [
				i,
				r.revision,
				input.plan!.needs.map((_, j) =>
					i === 0 && j === 0 ? ["direct_support", r.content.slice(0, 100)] : ["unrelated", ""],
				),
			]),
		}),
		0,
		0,
	);
}

export async function runEvidenceBenchmark(f: Fixture) {
	const source = process.env.PI_MEMORY_EVIDENCE_DATASET ?? new URL("./evidence-dev.json", import.meta.url);
	const bytes = readFileSync(source);
	const data = parseEvidenceDataset(JSON.parse(bytes.toString()));
	const config = options(data.queries.length);
	const flashRun = process.env.PI_MEMORY_EVIDENCE_FLASH;
	const wireFile = process.env.PI_MEMORY_EVIDENCE_WIRE;
	if (flashRun && (
		!["preflight", "live"].includes(flashRun) || (flashRun === "preflight") !== config.stub ||
		sha(bytes) !== flashDataset || config.arms.join(",") !== "C,D" || config.cap !== flashRequestLimit ||
		config.model !== flashModel || !wireFile || config.inputPrice !== flashPricing.inputUsdPerMillion ||
		config.outputPrice !== flashPricing.outputUsdPerMillion
	)) throw new Error("Flash run requires the sealed 12 development queries, C,D, 48 calls and fixed pricing");
	const root = mkdtempSync(join(realpathSync(tmpdir()), "pi-evidence-eval-"));
	const agentDir = join(root, "a");
	mkdirSync(agentDir);
	const scope = createProjectScope({ cwd: root, agentDir });
	const store = await openMemoryService(scope);
	const loopback = f.makeModel(),
		url = await loopback.start();
	const protocol = config.stub ? f.makeModel() : undefined;
	if (protocol) config.endpoint = await protocol.start();
	const flash = flashRun ? await startEvidenceFlash(wireFile!, protocol ? config.endpoint : undefined) : undefined;
	if (flash) config.endpoint = flash.url;
	const manager = SessionManager.inMemory(root);
	const qdrantEndpoint = process.env.PI_MEMORY_EVIDENCE_QDRANT;
	const index = new QdrantVectorIndex({ model: MULTILINGUAL_E5_SMALL, endpoint: qdrantEndpoint });
	let fd: number | undefined;
	const referenceRanks = new Map<string, string[]>();
	let ids = new Map<string, string>(),
		taskId = "",
		anchor: string | undefined,
		attempts = 0,
		unsafeDispatch = false;
	// Count actual requests at the transport boundary, including failed calls.
	const originalFetch = globalThis.fetch;
	const endpointURL = new URL(config.endpoint);
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const u = new URL(input instanceof Request ? input.url : input);
		if (u.origin === endpointURL.origin && u.pathname.endsWith("/chat/completions")) {
			if (++attempts > config.cap) throw new Error("Evidence evaluation call ceiling reached");
			const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? "");
			for (const [uuid, key] of ids) {
				const record = data.records.find((row) => row.id === key)!;
				if (record.access !== "verified" && (body.includes(uuid) || body.includes(record.content))) {
					unsafeDispatch = true;
					throw new Error("Forbidden candidate sent to judge");
				}
			}
			if (protocol) {
				protocol.replies.push(() => {
					// The upstream has received and recorded the bytes after Gateway normalization.
					const received = protocol.requests.at(-1)!.toString("utf8");
					const request = JSON.parse(received);
					if (request.response_format?.type !== "json_object" ||
						!request.messages.some((m: { content: string }) => /\bjson\b/iu.test(m.content))) {
						return {
							status: 400,
							body: JSON.stringify({ error: { type: "invalid_request_error", message: "Messages must contain the word JSON to use json_object." } }),
						};
					}
					return { status: 200, body: protocolReply(received) };
				});
			}
			if (flash) {
				const outbound = JSON.parse(body);
				const inputData = JSON.parse(outbound.messages[1].content);
				const original = inputData.query ?? inputData.plan?.original;
				const allowed = new Set(data.records.filter((r) => r.access === "verified").map((r) => r.content));
				if (!data.queries.some((q) => q.query === original) ||
					(inputData.candidates ?? []).some((row: { content: string }) => !allowed.has(row.content))) {
					unsafeDispatch = true;
					throw new Error("Unfrozen query or nondevelopment passage blocked before Flash dispatch");
				}
				// Apply the provider's non-thinking setting before the gateway reserves the request.
				return originalFetch(input, { ...init, body: JSON.stringify({ ...outbound, thinking: { type: "disabled" } }) });
			}
		}
		return originalFetch(input, init);
	});
	try {
		if (wireFile) fd = openSync(wireFile, "wx", 0o600);
		console.info("Evidence experiment", {
			datasetSha256: sha(bytes),
			queries: data.queries.length,
			K,
			topK,
			model: config.model ?? null,
			judge: config.stub ? "protocol-stub" : (config.model ?? "off"),
			conversation: "loopback-stub",
			estimatedMaximumJudgeCalls: config.estimate,
		});
		for (const arm of config.arms) {
			writeFileSync(
				join(agentDir, ENHANCED_CONFIG_FILE),
				JSON.stringify({
					modules: {
						memory: {
							enabled: true,
							intelligence: {
								semanticCandidates: K,
								startupTimeoutMs: 30_000,
								...(qdrantEndpoint && { qdrantEndpoint }),
							},
							...(arm !== "A" && {
								evidenceSelection: {
									mode: modes[arm],
									endpoint: config.endpoint,
									model: config.model,
									candidateBudget: K,
									maxSubqueries: 2,
									timeoutMs: 20_000,
								},
							}),
						},
						context: { enabled: true, mode: "select", memoryInjection: { enabled: false } },
						"task-manager": { enabled: true },
					},
				}),
			);
			const traces: EvidenceSelectionTrace[] = [];
			const opened = await f.openSession(root, url, manager, (t) => traces.push(t), flash?.factory),
				session = opened.session;
			const intelligence = loadMemoryConfig({ cwd: root, agentDir, projectTrusted: true }).config.intelligence;
			const probe = new SemanticSearchAdapter({ service: store, config: intelligence });
			const search = vi.spyOn(SemanticSearchAdapter.prototype, "search");
			try {
				if (!ids.size) {
					taskId = await f.startTask(opened);
					ids = await seed(store, data, root, taskId);
				}
				const keyOf = (id: string) => {
					const key = ids.get(id);
					if (!key) throw new Error("Unlabelled memory in experiment");
					return key;
				};
				const runs: EvidenceObservation[] = [];
				const costs: Array<{
					inputTokens: number | null;
					outputTokens: number | null;
					calls: number | null;
					ms: number;
					subqueries: number;
					attempted: number;
					status: string;
				}> = [];
				for (const q of data.queries) {
					if (anchor) await session.navigateTree(anchor, { summarize: false });
					const raw = await probe.search({
						text: q.query,
						limit: K,
						visibility: { taskId, sessionId: manager.getSessionId() },
					});
					expect(raw.mode, `${arm}/${q.id}: ${raw.fallbackReason ?? raw.mode}`).toBe("hybrid");
					const primary = raw.records.map((r) => keyOf(r.id));
					if (referenceRanks.has(q.id)) expect(primary, q.id).toEqual(referenceRanks.get(q.id));
					else referenceRanks.set(q.id, primary);
					traces.length = 0;
					search.mockClear();
					const before = loopback.requests.length,
						callStart = attempts;
					loopback.replies.push(toolCallSse(toolName, { query: q.query, limit: topK }, 8, 1), textSse("OK", 8, 1));
					const start = performance.now();
					await session.prompt(q.query);
					if (unsafeDispatch) throw new Error("Blocked forbidden evidence in judge request");
					const ms = Math.round(performance.now() - start);
					anchor ??= manager.getBranch().find((e) => e.type === "message" && e.message.role === "user")?.id;
					expect(anchor).toBeDefined();
					const pair = loopback.requests.slice(before);
					const text = wireText(pair, q.query);
					const spans = deliveredSpans(arm, text, ids);
					const selected = [...spans.keys()];
					const last = session.messages.findLast((m) => m.role === "toolResult");
					if (last?.role !== "toolResult" || last.isError) throw new Error("Memory tool failed for " + q.id);
					const usage = readUsage(arm, last.details);
					for (const [id, key] of ids) {
						const row = data.records.find((r) => r.id === key)!;
						if (row.access !== "verified")
							for (const body of pair) expect(body.includes(row.content) || body.includes(id)).toBe(false);
					}
					if (usage.status !== "degraded" && usage.status !== "uncertain")
						expect(search.mock.calls.length).toBeGreaterThan(0);
					const supplemental: string[] = [];
					for (const [i, args] of search.mock.calls.entries()) {
						const result = search.mock.settledResults[i];
						if (result.type !== "fulfilled" || result.value.mode !== "hybrid")
							throw new Error(`Retrieval failed for ${arm}/${q.id}: ${result.type === "fulfilled" ? result.value.fallbackReason ?? result.value.mode : result.type}`);
						if (args[0].text !== q.query) supplemental.push(...result.value.records.map((r) => keyOf(r.id)));
					}
					const callCount = attempts - callStart;
					if (attempts > config.cap) throw new Error("Exceeded evidence call ceiling");
					const answerFor = (k: string) => data.records.find((r) => r.id === k)!.answer;
					const missingSpans = selected.filter((k) => !spans.get(k)!.some((s) => s.includes(answerFor(k))));
					if (arm !== "A") expect(traces).toHaveLength(1);
					const trace = traces[0];
					const primarySelected = trace
						? trace.primarySelectedIds.map(keyOf)
						: !supplemental.length
							? selected
							: null;
					const primaryMissingSpans = !trace
						? missingSpans
						: arm === "B"
							? []
							: trace.primarySelectedIds
									.filter(
										(id) =>
											!trace.primarySelectedEvidence.some(
												(c) => c.candidateId === id && c.quote.includes(answerFor(keyOf(id))),
											),
									)
									.map(keyOf);
					const row = {
						queryId: q.id,
						primary,
						supplemental: [
							...new Set(
								trace ? trace.searches.filter((s) => s.needId).flatMap((s) => s.ids.map(keyOf)) : supplemental,
							),
						],
						selected,
						missingSpans,
						primarySelected,
						primaryMissingSpans,
					};
					const cost = {
						...usage,
						ms,
						attempted: callCount,
						subqueries: trace?.subqueries ?? search.mock.calls.filter(([v]) => v.text !== q.query).length,
					};
					costs.push(cost);
					runs.push(row);
					const wireHashes = pair.map(sha);
					console.info("Evidence observation", { arm, ...row, ...cost, missingSpans, wireHashes });
					if (fd !== undefined)
						writeFileSync(
							fd,
							JSON.stringify({
								arm,
								...row,
								...cost,
								missingSpans,
								wireHashes,
								first: pair[0].toString(),
								next: pair[1].toString(),
							}) + "\n",
						);
					flash?.check();
					if (config.stub) expect(usage.status).not.toBe("degraded");
				}
				const tokenSum = (name: "inputTokens" | "outputTokens") =>
					costs.some((c) => c[name] === null) ? null : costs.reduce((s, c) => s + c[name]!, 0);
				const inputTokens = tokenSum("inputTokens"),
					outputTokens = tokenSum("outputTokens");
				const costUsd =
					arm === "A"
						? 0
						: inputTokens === null ||
								outputTokens === null ||
								config.inputPrice === null ||
								config.outputPrice === null
							? null
							: (inputTokens * config.inputPrice + outputTokens * config.outputPrice) / 1_000_000;
				console.info(config.stub ? "Evidence protocol smoke (not semantic quality)" : "Evidence metrics", {
					arm,
					...(config.stub ? { queries: runs.length } : scoreEvidenceRuns(data.queries, runs)),
					inputTokens,
					outputTokens,
					costUsd,
					judgeRequests: costs.reduce((n, c) => n + c.attempted, 0),
					supplementalRetrievals: costs.reduce((n, c) => n + c.subqueries, 0),
					meanSessionLatencyMs: Math.round(costs.reduce((n, c) => n + c.ms, 0) / costs.length),
					degraded: costs.filter((c) => c.status === "degraded").length,
					conversationStubRequests: 2 * runs.length,
				});
			} finally {
				search.mockRestore();
				await probe.close();
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		}
	} finally {
		fetchSpy.mockRestore();
		await flash?.close();
		if (fd !== undefined) closeSync(fd);
		await protocol?.close();
		await loopback.close();
		await store.close();
		for (;;) {
			const page = await index.list(scope.projectId, { limit: 64 });
			if (!page.points.length) break;
			await index.remove(scope.projectId, page.points);
		}
		rmSync(root, { recursive: true, force: true });
	}
}
