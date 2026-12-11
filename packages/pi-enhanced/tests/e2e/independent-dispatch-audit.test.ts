import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { startBudgetGateway, type GatewayDispatchCheck } from "../../benchmarks/real-agent/budget-gateway.ts";
import { storedBudgetSnapshot } from "../../benchmarks/real-agent/budget-persistence.ts";
import { closeRole, createRoleIdentity, openRole } from "../../src/multi-local/roles.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import type { ScopedTaskSummary } from "../../src/task-manager/contracts.ts";
import { TaskService } from "../../src/task-manager/service.ts";
import { close, sandboxConfigForTesting, startStubProvider, textSse } from "../fixtures/runner-support.ts";

const cases = [
	"normal", "bodyChangedBeforeCheck", "observationChangedAfterDigest", "wrongSequence", "wrongReservation",
	"wrongHash", "replay", "wrongModel", "taskChanged", "roleChanged", "roleSessionChanged", "branchChanged",
	"asyncCheck", "rejectedThenAllowed", "tokenBudget", "costBudget",
] as const;
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
function readLedger(databasePath: string, id: string) {
	const snapshot = storedBudgetSnapshot({ databasePath, id });
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const row = db.prepare("SELECT body, checksum FROM gateway_budget_runs WHERE id=?").get(id);
		if (!row || typeof row.body !== "string") throw new Error("Missing SQLite ledger");
		expect(sha(row.body)).toBe(row.checksum);
		return { ...snapshot!, pending: (JSON.parse(row.body) as { pending: unknown[] }).pending };
	} finally {
		db.close();
	}
}

it.each(cases)("QA dispatch %s", async (mode) => {
	const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ctx-ma-independent-"));
	const work = join(dir, "work");
	const rolesDir = join(dir, "roles");
	mkdirSync(work);
	mkdirSync(rolesDir);
	writeFileSync(join(work, "counter.py"), "value = 1\n");
	const observed: { hash: string; sequence: number; payload: string }[] = [];
	const received: string[] = [];
	const upstream = await startStubProvider((_body, res, raw) => {
		received.push(raw.toString("utf8"));
		res.writeHead(200, { "content-type": "text/event-stream" }).end(textSse("Acknowledged", 12, 2));
	});
	const provider = new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: work, agentDir: dir }), dir));
	const task = new TaskService(provider, 4).create("Audit frozen dispatch",
		[{ title: "send", expectedOutcome: "Audit", riskClass: "read_only" }], randomUUID(), null);
	const ids = { runId: task.task.taskId, model: "deepseek-flash", token: randomUUID(), db: provider.scope.databasePath };
	let taskSummary: ScopedTaskSummary | null = mode === "taskChanged" ? {
		taskId: ids.runId, projectId: task.task.projectId, sessionId: task.task.sessionId,
		goal: task.task.goal, status: task.task.status, revision: task.task.revision,
		planRevision: task.task.planRevision, observedAt: task.task.updatedAt, branchLeafId: null,
		reconciliationCount: 0, steps: [],
	} : null;
	provider.close();
	const permits = new Map<string, GatewayDispatchCheck>();
	let faultInvoked = false;
	let rejected: ReturnType<typeof readLedger>;
	const elapsedChecksMs: number[] = [];
	let swap: { oldId: string; newId: string; oldLeaf: string | null; newLeaf: string | null } | undefined;
	const gateway = await startBudgetGateway({
		runId: ids.runId, upstreamBaseUrl: upstream.url, upstreamApiKey: "mock-upstream-key",
		allowedModel: ids.model, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
		clientToken: ids.token, adminToken: randomUUID(), guardedClientRetry: true,
		persistence: { databasePath: ids.db, id: ids.runId, mode: "create", deadlineAt: Date.now() + 60_000 },
		limits: { maxRequests: 4, maxConcurrency: 1, maxTotalTokens: mode === "tokenBudget" ? 200 : 100_000,
			maxTotalCostUsd: mode === "costBudget" ? 0.00001 : 1, maxRequestBytes: 96_000,
			maxOutputTokensPerRequest: 512, requestTimeoutMs: 10_000 },
		dispatchCheck(permit) {
			const check = permit && permits.get(permit);
			if (!check) return;
			return (modelId, body, dispatch) => {
				const begin = performance.now();
				try {
					if (mode === "wrongSequence" || (mode === "rejectedThenAllowed" && !faultInvoked)) {
						faultInvoked = true;
						check(modelId, body, { ...dispatch, requestSequence: dispatch.requestSequence + 99 });
					} else if (mode === "wrongReservation") {
						faultInvoked = true;
						check(modelId, body, { ...dispatch });
					} else if (mode === "asyncCheck") {
						faultInvoked = true;
						return Promise.resolve().then(() => check(modelId, body, dispatch));
					} else if (mode === "wrongHash") {
						faultInvoked = true;
						check(modelId, body, { ...dispatch, payloadSha256: "0".repeat(64) });
					} else if (mode === "bodyChangedBeforeCheck") {
						faultInvoked = true;
						check(modelId, body.replace("Fixture public text", "CHANGED"), dispatch);
					} else if (mode === "wrongModel") {
						faultInvoked = true;
						check("wrong-model", body, dispatch);
					} else {
						check(modelId, body, dispatch);
						if (mode === "replay") {
							faultInvoked = true;
							check(modelId, body, dispatch);
						}
					}
				} finally {
					elapsedChecksMs.push(performance.now() - begin);
				}
			};
		},
	});
	try {
		const identity = createRoleIdentity(work, rolesDir, "code");
		const role = await openRole({ identity, directory: rolesDir,
			agentDir: dir, sandbox: sandboxConfigForTesting({ workspace: work }), reads: ["counter.py"], edits: ["counter.py"],
			gateway, hostToken: ids.token, modelId: ids.model, permits, assertBudget: () => {}, canRead: () => true,
			task: () => taskSummary, startWrite: () => false, finishWrite: () => {},
			beforeUpstream(event) {
				observed.push({ hash: event.payloadSha256, sequence: event.requestSequence, payload: event.payloadJson });
				if (mode === "observationChangedAfterDigest") {
					faultInvoked = true;
					event.payloadJson = '{"tampered":true}';
					event.payloadSha256 = "0".repeat(64);
				}
				if (mode === "taskChanged" && taskSummary) {
					taskSummary = { ...taskSummary, taskId: randomUUID() };
					faultInvoked = true;
				}
				if (mode === "roleChanged") {
					identity.role = "test";
					faultInvoked = true;
				}
				if (mode === "branchChanged") {
					const manager = role.sessionManager;
					const leaf = manager.getLeafId();
					manager.resetLeaf();
					faultInvoked = leaf !== manager.getLeafId();
				}
				if (mode === "roleSessionChanged") {
					const manager = role.sessionManager;
					const oldId = manager.getSessionId();
					const oldLeaf = manager.getLeafId();
					const header = manager.getHeader();
					const swapped = join(rolesDir, "wrong-role-session.jsonl");
					writeFileSync(swapped, [{ ...header, id: randomUUID() }, ...manager.getEntries()]
						.map(entry => JSON.stringify(entry)).join("\n") + "\n");
					manager.setSessionFile(swapped);
					swap = { oldId, newId: manager.getSessionId(), oldLeaf, newLeaf: manager.getLeafId() };
					faultInvoked = oldId !== swap.newId && oldLeaf === swap.newLeaf;
				}
			},
		});
		try {
			await role.prompt("Fixture public text");
			if (mode === "rejectedThenAllowed") {
				rejected = readLedger(ids.db, ids.runId);
				expect(received).toHaveLength(0);
				expect(rejected?.status.actualTotalTokens).toBe(0);
				expect(rejected?.status.actualCostUsd).toBe(0);
				expect(rejected?.pending).toEqual([]);
				await role.prompt("Follow-up after rejected request.");
			}
		} finally {
			await closeRole(role);
		}
		const snapshot = readLedger(ids.db, ids.runId);
		const ledger = snapshot?.status;
		const status = gateway.status();
		const output = process.env.INDEPENDENT_DISPATCH_EVIDENCE;
		if (output) appendFileSync(output, JSON.stringify({
			mode, observed, received, ledger, pending: snapshot?.pending, rejected, status, faultInvoked, swap, elapsedChecksMs,
			permitsRemaining: permits.size,
			source: import.meta.resolve("../../src/multi-local/roles.ts"),
			gatewaySource: import.meta.resolve("../../benchmarks/real-agent/budget-gateway.ts"),
		}) + "\n");
		expect(ledger).toBeDefined();
		expect(permits.size).toBe(0);
		expect(snapshot?.pending).toEqual([]);
		expect(ledger?.requestsCompleted).toBe(received.length);
		expect(ledger?.reservedTokens).toBe(0);
		expect(ledger?.reservedCostUsd).toBe(0);
		if (mode === "normal" || mode === "observationChangedAfterDigest" || mode === "rejectedThenAllowed") {
			expect(received).toEqual([observed[0].payload]);
			expect(sha(received[0])).toBe(observed[0].hash);
			expect(observed[0].sequence).toBe(mode === "rejectedThenAllowed" ? 2 : 1);
		} else {
			if (mode !== "tokenBudget" && mode !== "costBudget") expect(faultInvoked).toBe(true);
			expect(received).toHaveLength(0);
			expect(ledger?.actualCostUsd).toBe(0);
			expect(ledger?.actualTotalTokens).toBe(0);
		}
	} finally {
		await gateway.close();
		const output = process.env.INDEPENDENT_DISPATCH_EVIDENCE;
		if (output) {
			const ledgerDir = join(dirname(output), "dispatch-sqlite");
			mkdirSync(ledgerDir, { recursive: true });
			copyFileSync(ids.db, join(ledgerDir, mode + ".sqlite3"));
		}
		await close(upstream.server);
		rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
	}
}, 30_000);
