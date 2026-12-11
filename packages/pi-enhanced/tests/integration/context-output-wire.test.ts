import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { AuthStorage } from "../../../coding-agent/src/core/auth-storage.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../../../coding-agent/test/model-runtime-test-utils.ts";
import { createTestUiContext } from "../../../coding-agent/test/suite/harness.ts";
import { startBudgetGateway } from "../../benchmarks/real-agent/budget-gateway.ts";
import { createContextExtension } from "../../src/context/extension.ts";
import { CONTEXT_ORIGIN, CONTEXT_RESTORE } from "../../src/context/offload.ts";
import type { ContextHostRestore } from "../../src/context/runtime.ts";
import { SANDBOX_RESTORE_CHECK } from "../../src/sandbox/protocol.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import { createTaskManagerExtension } from "../../src/task-manager/extension.ts";
import { textSse, toolCallSse, toolCallsSse } from "../fixtures/runner-support.ts";

const MODEL = "deepseek-flash";
const CALL_ID = "call-read-12";
const MIDDLE = "CTX_REQUIRED_MIDDLE_Q712";
const REASON = "fixture reasoning for the original file read";
const BOGUS_REFERENCE = "v1:" + "f".repeat(64);
const LONG = ["file begins", "row,0123456789\n".repeat(320), MIDDLE, "row,0123456789\n".repeat(320), "file ends"].join(
	"\n",
);
const SHORT = "fixture result";
const FIXTURE_TOKEN = "ghp_" + "x".repeat(30);
const REF = /v1:[0-9a-f]{64}/gu;

interface WireMessage {
	role: string;
	content?: string | { type: string; text?: string }[];
	tool_call_id?: string;
	tool_calls?: { id: string; function: { name: string } }[];
	reasoning_content?: string;
}
interface WireBody {
	messages: WireMessage[];
	tools?: { function: { name: string } }[];
}
type Wire = { raw: Buffer; body: WireBody };

function toolText(body: WireBody | undefined, id = CALL_ID): string | undefined {
	const content = body?.messages.find((message) => message.tool_call_id === id)?.content;
	return typeof content === "string" ? content : undefined;
}
type Scenario =
	| "short"
	| "ordinary"
	| "enhanced"
	| "unavailable"
	| "revoked"
	| "denied"
	| "budget-trim"
	| "late-extension"
	| "host"
	| "multi"
	| "unverified"
	| "catalog"
	| "catalog-enhanced"
	| "catalog-baseline"
	| "catalog-too-small"
	| "catalog-revoked"
	| "catalog-tampered"
	| "catalog-budget";

function assertPaired(body: WireBody): void {
	const results = body.messages.flatMap((message) => (message.role === "tool" ? [message.tool_call_id] : []));
	const calls = body.messages.flatMap((message) => message.tool_calls?.map(({ id }) => id) ?? []);
	expect(new Set(calls).size).toBe(calls.length);
	expect(results.toSorted()).toEqual(calls.toSorted());
	for (const [index, message] of body.messages.entries()) {
		if (!message.tool_calls?.length) continue;
		const next = body.messages.slice(index + 1, index + 1 + message.tool_calls.length);
		expect(next.map(({ role }) => role)).toEqual(message.tool_calls.map(() => "tool"));
		expect(next.map(({ tool_call_id }) => tool_call_id).toSorted()).toEqual(
			message.tool_calls.map(({ id }) => id).toSorted(),
		);
	}
}

async function runScenario(scenario: Scenario, recovery?: { root: string; phase: "write" | "resume" }) {
	const root = recovery?.root ?? mkdtempSync(join(tmpdir(), "pi-ctx-output-wire-"));
	const resuming = recovery?.phase === "resume";
	const stopping = recovery?.phase === "write";
	const handoff = join(root, "catalog-restore.json");
	const checkpoint = resuming ? JSON.parse(readFileSync(handoff, "utf8")) as {
		path:string; sessionId:string; pid:number; taskId:string; port:number; deadline:number; settled:number;
	} : undefined;
	const deadline = checkpoint?.deadline ?? Date.now()+180000;
	const agentDir = join(root, "agent");
	const fixtureFiles: Partial<Record<Scenario, string>> = {
		short: SHORT,
		unverified: BOGUS_REFERENCE + "\n" + LONG,
		unavailable: LONG + "\n" + FIXTURE_TOKEN,
	};
	const file = fixtureFiles[scenario] ?? LONG;
	const wire: Wire[] = [];
	const catalogActive = scenario.startsWith("catalog");
	const catalogHeader = "Historical references for this task.";
	const canUseCatalog = scenario === "catalog" || scenario === "catalog-enhanced";
	const readReply = toolCallSse("read", { path: "evidence.txt" }, 12, 1).replace(
		'"tool_calls":[',
		'"reasoning_content":' + JSON.stringify(REASON) + ',"tool_calls":[',
	);
	const replies = [readReply, textSse("Read completed.", 20, 1), textSse("Follow-up completed.", 14, 1)];
	if (scenario === "catalog-enhanced") {
		replies.splice(2, 0, toolCallSse("read", { path: "short.txt" }, 14, 1), textSse("Short read completed.", 15, 2));
	}
	if (scenario === "multi") {
		const multipleReads = toolCallsSse(
			[
				{ name: "read", args: { path: "evidence.txt" } },
				{ name: "read", args: { path: "short.txt" } },
			],
			16,
			1,
			true,
		).replace('"tool_calls":[', '"reasoning_content":"fixture reasoning before parallel reads","tool_calls":[');
		replies.splice(1, 0, multipleReads);
	}
	if (resuming) replies.splice(0, replies.length, textSse("No Catalog was supplied.", 15, 2));
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const raw = Buffer.concat(chunks);
		wire.push({ raw, body: JSON.parse(raw.toString("utf8")) as WireBody });
		let reply = replies.shift();
		if (canUseCatalog && wire.length === (resuming ? 1 : scenario === "catalog-enhanced" ? 5 : 3)) {
			const ref = raw.toString("utf8").split(catalogHeader).at(1)?.match(REF)?.[0];
			if (ref) {
				reply = toolCallSse(CONTEXT_RESTORE, {
					reference: ref, offset: LONG.indexOf(MIDDLE), limit: MIDDLE.length,
				}, 14, 1);
				replies.push(textSse("Restored the source.", 15, 2));
			}
		}
		if (!reply || req.method !== "POST" || req.headers.authorization !== "Bearer fixture-upstream") {
			res.writeHead(400).end("Unexpected loopback request");
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" }).end(reply);
	});
	let gateway: Awaited<ReturnType<typeof startBudgetGateway>> | undefined;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	const views: string[] = [];
	const modes: string[] = [];
	const host: ContextHostRestore = {};
	let requestVerification = false;
	let revokedAtHandoff = false;
	let revokeDuringHandoff = scenario === "revoked";
	let removePairDuringHandoff = scenario === "late-extension";
	let removedPair = false;
	let beforeReauthorization: number | undefined;
	let denyRestore = scenario === "unavailable" || scenario === "denied" || scenario === "host";
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(checkpoint?.port ?? 0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing loopback listener");
		const budgetDB = join(root,"catalog-budget.sqlite3");
		if (stopping) writeFileSync(budgetDB,"",{flag:"wx"});
		gateway = await startBudgetGateway({
			...(recovery && {persistence:{databasePath:budgetDB,id:"catalog-cold",scope:"session",mode:resuming?"resume":"create",deadlineAt:deadline}}),
			runId: "context-protection-wire",
			upstreamBaseUrl: "http://127.0.0.1:" + address.port,
			upstreamApiKey: "fixture-upstream",
			clientToken: "fixture-client",
			adminToken: "fixture-admin",
			allowedModel: MODEL,
			pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
			limits: {
				maxRequests: scenario === "catalog-budget" ? 2 : 8,
				maxConcurrency: 1,
				maxTotalTokens: scenario === "denied" ? 19_000 : 100_000,
				maxTotalCostUsd: 1,
				maxRequestBytes: 100_000,
				maxOutputTokensPerRequest: 512,
				requestTimeoutMs: 3_000,
			},
		});
		if (!resuming) {
		mkdirSync(agentDir);
		writeFileSync(join(root, "evidence.txt"), file);
		writeFileSync(join(root, "short.txt"), SHORT);
		writeFileSync(
			join(agentDir, ENHANCED_CONFIG_FILE),
			JSON.stringify({
				modules: {
					"task-manager": { enabled: true },
					context: {
						enabled: true,
						mode: "select",
						compaction: { enabled: scenario === "enhanced" || scenario === "budget-trim" || scenario === "catalog-enhanced" },
						toolOutput: { enabled: true, offload: true, maximumTextCharacters: 500, ...(catalogActive && {
							referenceCatalogEntries: scenario === "catalog-baseline" ? 0 : 2, referenceCatalogCharacters: scenario === "catalog-too-small" ? 120 : 420,
						}) },
						budget: { maximumEstimatedTokens: 1_000, reserveEstimatedTokens: 0, recentMessagesToKeep: 1 },
						memoryInjection: { enabled: false },
						taskInjection: { enabled: false },
					},
				},
			}),
		);
		}
		const manager = checkpoint ? SessionManager.open(checkpoint.path, join(root, "sessions"), root) :
			SessionManager.create(root, join(root, "sessions"));
		if (checkpoint) {
			expect(checkpoint.pid).not.toBe(process.pid);
			expect(manager.getSessionId()).toBe(checkpoint.sessionId);
		}
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false, provider: { maxRetries: 0 } },
		});
		settingsManager.setProjectTrusted(true);
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			systemPromptOverride: () => "Offline Context verification.",
			extensionFactories: [
				createTaskManagerExtension({ agentDir }),
				createContextExtension({
					agentDir,
					...(scenario === "host" && { hostRestore: host }),
					requestBudget: {
						preview: gateway.preview!,
						status: gateway.status,
						readOnly: scenario === "budget-trim",
						verifyReadOnly: () => requestVerification,
						onProjection: ({ observation }) => modes.push(observation.mode),
					},
					onView: (_before, after) => views.push(JSON.stringify(after)),
				}),
				(pi: ExtensionAPI) => {
					if (scenario === "budget-trim")
						pi.registerTool({
							name: "run_tests",
							label: "Verify fixture",
							description: "Verify the fixture.",
							parameters: Type.Object({}),
							async execute() {
								throw new Error("No tool execution expected in this scenario");
							},
						});
					pi.events.on(SANDBOX_RESTORE_CHECK, (reject) => {
						if (denyRestore && typeof reject === "function") reject();
					});
					pi.on("before_provider_request", ({ payload }) => {
						if (scenario === "catalog-revoked" && views.at(-1)?.includes(catalogHeader)) {
							revokedAtHandoff = true;
							denyRestore = true;
						}
						if (scenario === "catalog-tampered" && payload && typeof payload === "object" &&
							"messages" in payload && Array.isArray(payload.messages)) {
							const messages = (payload.messages as WireMessage[]).filter(m => !(JSON.stringify(m.content) ?? "").includes(catalogHeader));
							if (messages.length < payload.messages.length) {
								removedPair = true;
								return { ...payload, messages };
							}
						}
						if (revokeDuringHandoff && views.at(-1)?.includes("v1:")) {
							revokedAtHandoff = true;
							denyRestore = true;
						}
						if (removePairDuringHandoff && payload && typeof payload === "object" && "messages" in payload && Array.isArray(payload.messages)) {
							const messages = (payload.messages as WireMessage[]).filter((message) =>
								message.tool_call_id !== CALL_ID && !message.tool_calls?.some(({ id }) => id === CALL_ID));
							if (messages.length < payload.messages.length) {
								removedPair = true;
								return { ...payload, messages };
							}
						}
					});
				},
			],
		});
		await resourceLoader.reload();
		const auth = AuthStorage.inMemory();
		const registry = await createInMemoryModelRegistry(auth);
		const model = {
			...getModel("openai", "gpt-4o"),
			id: MODEL,
			provider: "context-fixture",
			baseUrl: gateway.url + "/v1",
			api: "openai-completions" as const,
			maxTokens: 512,
		};
		registry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			apiKey: "fixture-client",
			models: [model],
		});
		({ session } = await createAgentSession({
			cwd: root,
			agentDir,
			resourceLoader,
			settingsManager,
			modelRuntime: getModelRuntime(registry),
			sessionManager: manager,
			model,
			tools: [
				"read",
				...(scenario === "host" ? [] : [CONTEXT_RESTORE]),
				...(scenario === "budget-trim" ? ["run_tests"] : []),
			],
		}));
		if (scenario === "host") session.setActiveToolsByName(["read"]);
		if (checkpoint) {
			expect(gateway.status().requestsCompleted).toBe(checkpoint.settled);
			expect(gateway.deadlineAt).toBe(checkpoint.deadline);
		}
		const notes: string[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ confirm: async () => true, notify: (note) => notes.push(note) }),
		});
		let taskId = checkpoint?.taskId;
		if (checkpoint) await session.prompt("/enhanced-task-rebind " + checkpoint.taskId + " inspect");
		if (!resuming && scenario !== "short" && scenario !== "unverified") {
			await session.prompt(
				"/enhanced-task-create " +
					JSON.stringify({
						goal: "Read the fixture.",
						steps: [{ stepId: "inspect", title: "Inspect", expectedOutcome: "Observed file" }],
					}),
			);
			const { task } = JSON.parse(notes.at(-1)!);
			taskId = task.taskId;
			await session.prompt("/enhanced-task-approve " + task.taskId + " " + task.revision);
			await session.prompt("/enhanced-task-step " + task.taskId + " inspect bind");
			await session.prompt("/enhanced-task-step " + task.taskId + " inspect start 1");
		}
		if (!resuming) {
			await session.prompt("Read evidence.txt.");
			expect(wire.length, JSON.stringify(session.messages.at(-1))).toBeGreaterThanOrEqual(1);
		}
		if (stopping) {
			await session.prompt("/enhanced-task-checkpoint " + taskId);
			writeFileSync(handoff, JSON.stringify({
				path:manager.getSessionFile(),sessionId:manager.getSessionId(),pid:process.pid, taskId,
				port:address.port, deadline, settled:gateway.status().requestsCompleted,
			}),{flag:"wx"});
		}
		const originals = manager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === CONTEXT_ORIGIN);
		expect(originals).toHaveLength(
			scenario === "multi" ? 2 : scenario === "short" || scenario === "unverified" ? 0 : 1,
		);
		const result = session.messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === CALL_ID);
		expect(result?.role === "toolResult" && result.content[0]).toMatchObject({ type: "text", text: file });
		if (scenario === "catalog-enhanced") await session.prompt("Read short.txt.");
		const afterRead = wire.length;
		if (scenario === "host") {
			const preview = toolText(wire[1]?.body) ?? "";
			const reference = preview.match(REF)?.[0];
			expect(reference).toBeDefined();
			host.page = { reference: reference!, offset: LONG.indexOf(MIDDLE), limit: MIDDLE.length };
		}
		requestVerification = true;
		if (!stopping && scenario !== "short" && scenario !== "revoked" && scenario !== "late-extension" && scenario !== "multi") {
			await session.prompt("Review the prior evidence. " + (scenario === "host" ? "" : "more context ".repeat(scenario === "catalog-enhanced" ? 273 : catalogActive ? 284 : 400)));
		}
		const last = session.messages.at(-1);
		if (scenario === "revoked" || scenario === "late-extension") {
			beforeReauthorization = wire.length;
			revokeDuringHandoff = false;
			removePairDuringHandoff = false;
			denyRestore = false;
			await session.prompt("The restore route is available again. Review the prior evidence.");
		}
		return {
			wire,
			views,
			afterRead,
			denials: gateway.status().denials,
			settled: gateway.status().requestsCompleted,
			modes,
			revokedAtHandoff,
			removedPair,
			beforeReauthorization,
			last,
		};
	} finally {
		const evidence = process.env.PI_CTX_WIRE_DIR;
		if (evidence) {
			mkdirSync(evidence, { recursive: true });
			writeFileSync(
				join(evidence, scenario + (recovery ? "-" + recovery.phase : "") + ".json"),
				JSON.stringify(
					{
						scenario,
						pid: process.pid,
						beforeReauthorization,
						root,
						requests: wire.map(({ raw }) => ({
							bytes: raw.length,
							sha256: createHash("sha256").update(raw).digest("hex"),
							body: raw.toString("utf8"),
						})),
						denials: gateway?.status().denials,
					},
					null,
					2,
				),
			);
		}
		if (session) {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
		await gateway?.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		if (!recovery) rmSync(root, { recursive: true, force: true });
	}
}

it("preserves the short result and reasoning in the actual Gateway request", async () => {
	const { wire } = await runScenario("short");
	expect(wire).toHaveLength(2);
	const body = wire[1]!.body;
	assertPaired(body);
	expect(toolText(body)).toBe(SHORT);
	expect(body.messages.find((message) => message.tool_calls?.length)?.reasoning_content).toBe(REASON);
});

it.each(["ordinary", "enhanced"] as const)(
	"retains the verified reference and tool group in %s selection under pressure",
	async (scenario) => {
		const { wire } = await runScenario(scenario);
		expect(wire).toHaveLength(3);
		const first = toolText(wire[1]!.body) ?? "";
		const references = [...first.matchAll(REF)].map(([match]) => match);
		expect(references).toHaveLength(1);
		expect(first.length).toBeLessThanOrEqual(500);
		expect(first).not.toContain("original remains in Session");
		for (const { body } of wire.slice(1)) {
			assertPaired(body);
			expect(toolText(body)).toBe(first);
			expect(body.messages.find((message) => message.tool_calls?.length)?.reasoning_content).toBe(REASON);
			expect(body.tools?.map(({ function: fn }) => fn.name)).toContain(CONTEXT_RESTORE);
		}
	},
);

it("retains the authorized original in HTTP when a later turn needs selection and no restore route exists", async () => {
	const { wire } = await runScenario("unavailable");
	expect(wire).toHaveLength(3);
	for (const { body } of wire.slice(1)) {
		assertPaired(body);
		expect(toolText(body)).toBe(LONG + "\n[REDACTED_TOKEN]");
	}
	expect(wire.some(({ raw }) => raw.includes(FIXTURE_TOKEN))).toBe(false);
});

it("keeps the authorized original or stops when the sandbox revokes restore after selection", async () => {
	const { wire, views, revokedAtHandoff, beforeReauthorization, last } = await runScenario("revoked");
	expect(views.at(-1)).toContain("v1:");
	expect(revokedAtHandoff).toBe(true);
	if (beforeReauthorization === 1) {
		expect(last).toMatchObject({ role: "assistant", stopReason: "error" });
	} else {
		expect(beforeReauthorization).toBe(2);
		expect(toolText(wire[1]!.body)).toBe(LONG);
	}
	expect(wire.length).toBe(beforeReauthorization! + 1);
	expect(toolText(wire.at(-1)?.body)?.match(REF)).toHaveLength(1);
});

it("makes no upstream request when the necessary original exceeds the actual Gateway budget", async () => {
	const { wire, afterRead, denials, last } = await runScenario("denied");
	expect(afterRead).toBe(2);
	expect(wire).toHaveLength(afterRead);
	expect(denials).toContainEqual(expect.objectContaining({ code: "GATEWAY_TOKEN_BUDGET", upstreamForwarded: false }));
	expect(last).toMatchObject({ role: "assistant", stopReason: "error" });
});

it("stops before HTTP when a later extension removes a protected pair, then allows the intact request", async () => {
	const { wire, removedPair, beforeReauthorization, last } = await runScenario("late-extension");
	expect(removedPair).toBe(true);
	expect(beforeReauthorization).toBe(1);
	expect(last).toMatchObject({ role: "assistant", stopReason: "error" });
	expect(wire).toHaveLength(2);
	assertPaired(wire[1]!.body);
	expect(toolText(wire[1]!.body)?.match(REF)).toHaveLength(1);
});

it("protects required output during the late read-only budget projection", async () => {
	const { wire, views, modes, last } = await runScenario("budget-trim");
	expect(views.at(-1)).toContain("v1:");
	if (wire.length === 2) {
		expect(last).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringMatching(/context|restor|protect/i),
		});
		return;
	}
	expect(wire).toHaveLength(3);
	const body = wire[2]!.body;
	assertPaired(body);
	const result = toolText(body);
	if (modes.at(-1) === "test-only" || !body.tools?.some(({ function: fn }) => fn.name === CONTEXT_RESTORE)) {
		expect(result).toBe(LONG);
	} else {
		const reference = toolText(wire[1]!.body)?.match(REF);
		expect(reference).toHaveLength(1);
		expect(result?.match(REF)).toEqual(reference);
	}
});

it("reopens the host-held reference as a bounded page without exposing the restore tool", async () => {
	const { wire } = await runScenario("host");
	expect(wire).toHaveLength(3);
	const body = wire[2]!.body;
	assertPaired(body);
	expect(body.tools?.map(({ function: fn }) => fn.name)).not.toContain(CONTEXT_RESTORE);
	expect(toolText(body)).not.toContain(MIDDLE);
	expect(
		body.messages.some(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((part) => part.text?.includes(MIDDLE)),
		),
	).toBe(true);
});

it("retains all parallel results and each consecutive assistant reasoning_content on the wire", async () => {
	const { wire } = await runScenario("multi");
	expect(wire).toHaveLength(3);
	const body = wire[2]!.body;
	assertPaired(body);
	const assistants = body.messages.filter((message) => message.tool_calls?.length);
	expect(assistants.map((message) => message.reasoning_content)).toEqual([
		REASON,
		"fixture reasoning before parallel reads",
	]);
	expect(assistants[1]?.tool_calls?.map(({ id }) => id)).toEqual(["call-read-16-0", "call-read-16-1"]);
	expect(toolText(body, "call-read-16-0")?.match(REF)).toHaveLength(1);
	expect(toolText(body, "call-read-16-1")).toBe(SHORT);
});

it("treats reference-shaped text from an unbound file as ordinary output in the final HTTP request", async () => {
	const { wire } = await runScenario("unverified");
	expect(wire).toHaveLength(3);
	expect(toolText(wire[1]!.body)).toContain(BOGUS_REFERENCE);
	expect(toolText(wire[2]!.body)).toBeUndefined();
	expect(wire[2]!.raw.includes(BOGUS_REFERENCE)).toBe(false);
});

it.each(["catalog", "catalog-enhanced"] as const)("discovers and restores a pruned pair in the actual %s HTTP flow", async scenario => {
	const {wire} = await runScenario(scenario);
	const index = scenario === "catalog-enhanced" ? 4 : 2;
	expect(wire).toHaveLength(index + 2);
	const third = wire[index].body;
	expect(third.messages.some(m => JSON.stringify(m.content).includes("Historical references for this task."))).toBe(true);
	expect(toolText(third)).toBeUndefined();
	expect(third.messages.some(m=>m.tool_calls?.some(call=>call.id===CALL_ID))).toBe(false);
	for (const {body} of wire) assertPaired(body);
	expect(wire[index + 1].raw.toString("utf8")).toContain(MIDDLE);
});

it("retains the original pair when the catalog cannot hold a reference", async () => {
	const {wire} = await runScenario("catalog-too-small");
	expect(wire).toHaveLength(3);
	expect(toolText(wire[2].body)).toContain("v1:");
	expect(wire[2].raw.toString("utf8")).not.toContain("Historical references for this task.");
});

it.each(["catalog-revoked","catalog-tampered","catalog-budget"] as const)(
	"refuses the catalog request before upstream on %s", async scenario => {
		const {wire,afterRead,views,last,revokedAtHandoff,removedPair}=await runScenario(scenario);
		expect(views.at(-1)).toContain("Historical references for this task.");
		expect(wire).toHaveLength(afterRead);
		expect(last).toMatchObject({role:"assistant",stopReason:"error"});
		if(scenario==="catalog-revoked")expect(revokedAtHandoff).toBe(true);
		if(scenario==="catalog-tampered")expect(removedPair).toBe(true);
	},
);

it("compares the Catalog with the same historical content and pressure without a Catalog", async () => {
	const {wire} = await runScenario("catalog-baseline");
	expect(wire).toHaveLength(3);
	assertPaired(wire[2].body);
	expect(toolText(wire[2].body)).toContain("v1:");
	expect(wire[2].raw.toString("utf8")).not.toContain("Historical references for this task.");
});

it.skipIf(!process.env.PI_CTX_CATALOG_COLD_PHASE)("runs the persisted Catalog checkpoint across separate processes", async ()=>{
	const root=process.env.PI_CTX_CATALOG_COLD_ROOT!;
	const phase=process.env.PI_CTX_CATALOG_COLD_PHASE;
	expect(phase==="write"||phase==="resume").toBe(true);
	const {wire,settled}=await runScenario("catalog",{root,phase:phase as "write"|"resume"});
	expect(settled).toBe(phase==="resume"?4:2);
	expect(wire).toHaveLength(2);
	if(phase==="resume"){
		expect(wire[0].raw.toString("utf8")).toContain("Historical references for this task.");
		expect(toolText(wire[0].body)).toBeUndefined();
		expect(wire[1].raw.toString("utf8")).toContain(MIDDLE);
	}
});
