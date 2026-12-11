import { TaskService } from "../../src/task-manager/service.ts";
import { TaskProvider, createTaskStorageScope } from "../../src/task-manager/provider.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type GatewayRequestBudgetPolicy, startBudgetGateway } from "../../benchmarks/real-agent/budget-gateway.ts";
import { storedBudget } from "../../benchmarks/real-agent/budget-persistence.ts";
import { openRole, createRoleIdentity, closeRole } from "../../src/multi-local/roles.ts";
import { makeTestGenerationPrompt, parseTestGenerationReply } from "../../src/multi-local/test-generation.ts";
import {
	sandboxConfigForTesting,
	startStubProvider,
	textSse,
	toolCallSse,
	toolCallsSse,
	dockerImageAvailable,
	close,
} from "../fixtures/runner-support.ts";

it.skipIf(!dockerImageAvailable())(
	"checks generation and frozen-file edit permissions in real role HTTP turns sharing a durable parent budget",
	async () => {
		const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma45-boundary-"));
		const work = join(root, "src"),
			directory = join(root, "agents");
		mkdirSync(work);
		mkdirSync(directory);
		const source = "def readout(n): return n+1";
		const frozen = "from readout import readout\ndef test_readout(): assert readout(4)==5\n";
		writeFileSync(join(work, "readout.py"), source);
		writeFileSync(join(work, "test_readout.py"), frozen);
		const provider = new TaskProvider(
			createTaskStorageScope(createProjectScope({ cwd: work, agentDir: root }), root),
		);
		const id = new TaskService(provider, 4).create(
			"Verify worker boundary",
			[{ title: "test", expectedOutcome: "frozen", riskClass: "read_only" }],
			randomUUID(),
			null,
		).task.taskId;
		const db = provider.scope.databasePath;
		provider.close();
		const captured: Record<string, unknown>[] = [];
		const edit = (path: string, oldText: string) =>
			toolCallSse("edit", { path, edits: [{ oldText, newText: "modified" }] }, 40, 8);
		const clarification = { kind: "clarification", question: "How should negative input behave?" };
		const replies = [
			edit("readout.py", source),
			toolCallSse("read", { path: "readout.py" }, 36, 4),
			textSse(JSON.stringify(clarification), 40, 8),
			edit("test_readout.py", frozen),
			textSse("Stopped.", 30, 2),
		];
		const upstream = await startStubProvider((body, res) => {
			const reply = replies[captured.length];
			captured.push(body);
			res.writeHead(reply ? 200 : 500, { "Content-Type": "text/event-stream" }).end(reply);
		});
		const deadlineAt = Date.now() + 120_000;
		const permits = new Map<string, (model: string) => void>();
		const hostToken = randomUUID(),
			modelId = "deepseek-flash";
		const gateway = await startBudgetGateway({
			runId: id,
			upstreamBaseUrl: upstream.url,
			upstreamApiKey: "mock-upstream-key",
			allowedModel: modelId,
			pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
			clientToken: hostToken,
			adminToken: randomUUID(),
			dispatchCheck: (permit) => (permit ? permits.get(permit) : undefined),
			limits: {
				tier: "standard",
				maxTotalTokens: 30000,
				maxRequests: 5,
				maxOutputTokensPerRequest: 512,
				maxTotalCostUsd: 0.03,
				minOutputTokensPerRequest: 128,
				maxConcurrency: 1,
				maxRequestBytes: 96000,
				requestTimeoutMs: 20000,
			},
			runDeadlineAt: deadlineAt,
			persistence: { databasePath: db, id, mode: "create", deadlineAt },
		});
		try {
			for (const role of ["test", "code"] as const) {
				const session = await openRole({
					identity: createRoleIdentity(work, directory, role),
					directory,
					agentDir: root,
					sandbox: sandboxConfigForTesting({ workspace: work, runId: randomUUID(), containerOwner: randomUUID() }),
					reads: ["readout.py", "test_readout.py"],
					edits: ["readout.py", "test_readout.py"],
					protectedPaths: ["test_readout.py"],
					...(role === "test" ? { testPhase: "generate" as const } : {}),
					gateway,
					hostToken,
					modelId,
					permits,
					assertBudget: () => {},
					canRead: () => true,
					task: () => null,
					startWrite: () => {
						throw Error("protected write reached mutation hook");
					},
					finishWrite: () => {},
				});
				try {
					await session.prompt(
						role === "test"
							? makeTestGenerationPrompt({
									goal: "Clarify negative input.",
									sourceFiles: ["readout.py"],
									existingTests: ["test_readout.py"],
									mode: "auto",
								})
							: "Read the frozen output and respond.",
					);
					if (role === "test")
						expect(
							session.getLastAssistantText(),
							JSON.stringify({ messages: session.messages.slice(-2), gateway: gateway.status().lastError }),
						).toBeTruthy();
					if (role === "test")
						expect(parseTestGenerationReply(session.getLastAssistantText()!, "auto")).toEqual(clarification);
				} finally {
					await closeRole(session);
				}
			}
			expect(captured).toHaveLength(5);
			expect(JSON.stringify(captured[2])).toContain(source);
			expect(JSON.stringify(captured[4])).toContain("MA-1 role or path denied");
			expect(readFileSync(join(work, "readout.py"), "utf8")).toBe(source);
			expect(readFileSync(join(work, "test_readout.py"), "utf8")).toBe(frozen);
			expect(storedBudget({ databasePath: db, id })).toMatchObject({
				requestsStarted: 5,
				requestsCompleted: 5,
				reservedCostUsd: 0,
				reservedTokens: 0,
			});
		} finally {
			await gateway.close();
			await close(upstream.server);
			rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
		}
	},
	60000,
);

it.skipIf(!dockerImageAvailable()).each(["complete", "incomplete"] as const)(
	"binds role budgets and guards tools for %s tool messages",
	async (toolMessage) => {
		const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma45-stage-"));
		const work = join(root, "src"),
			directory = join(root, "agents");
		mkdirSync(work);
		mkdirSync(directory);
		writeFileSync(join(work, "value.py"), "value = 1\n");
		const ceilings: unknown[] = [];
		const stages: unknown[] = [];
		let invalidToolArguments = false;
		let writes = 0;
		const permits = new Map<string, (model: string) => void>();
		const permitPolicies = new Map<string, GatewayRequestBudgetPolicy>();
		const upstream = await startStubProvider((body, res) => {
			ceilings.push(body.max_tokens);
			const normalEdit = { path: "value.py", edits: [{ oldText: "value = 1", newText: "value = 2" }] };
			const brokenBatch = toolCallsSse(
				[
					{ name: "edit", args: normalEdit },
					{ name: "read", args: { path: "value.py" } },
				],
				50,
				5,
			).replace(JSON.stringify(JSON.stringify({ path: "value.py" })), JSON.stringify('{"path":"value.py"'));
			const reply =
				toolMessage === "incomplete" && ceilings.length === 1
					? brokenBatch
					: ceilings.length === 1
						? toolCallSse("read", { path: "value.py" }, 50, 5)
						: ceilings.length === 2
							? toolCallSse(
									"edit",
									{ path: "value.py", edits: [{ oldText: "value = 1", newText: "value = 2" }] },
									60,
									12,
								)
							: textSse("Updated.", 70, 3);
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
		});
		const modelId = "deepseek-flash",
			hostToken = randomUUID();
		const gateway = await startBudgetGateway({
			runId: randomUUID(),
			upstreamBaseUrl: upstream.url,
			upstreamApiKey: "mock-upstream-key",
			clientToken: hostToken,
			adminToken: randomUUID(),
			allowedModel: modelId,
			pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
			dispatchCheck: (permit) => {
				if (!permit) return;
				stages.push(permitPolicies.get(permit)?.stage);
				return permits.get(permit);
			},
			limits: {
				tier: "premium",
				maxTotalTokens: 50000,
				maxRequests: 5,
				maxOutputTokensPerRequest: 20000,
				minOutputTokensPerRequest: 32,
				maxTotalCostUsd: 1,
				maxConcurrency: 1,
				maxRequestBytes: 96000,
				requestTimeoutMs: 20000,
			},
		});
		try {
			const session = await openRole({
				identity: createRoleIdentity(work, directory, "code"),
				directory,
				agentDir: root,
				sandbox: sandboxConfigForTesting({ workspace: work, runId: randomUUID(), containerOwner: randomUUID() }),
				reads: ["value.py"],
				edits: ["value.py"],
				gateway,
				hostToken,
				modelId,
				permits,
				permitPolicies,
				capabilities: { contextWindow: 128000, maxOutputTokens: 19000 },
				outputPolicy: (postEdit) => ({
					stage: postEdit ? "final" : "edit",
					maxOutputTokens: postEdit ? 256 : 18000,
					minOutputTokens: 32,
					future: [],
				}),
				onInvalidToolArguments: () => {
					invalidToolArguments = true;
				},
				assertBudget: () => {
					if (invalidToolArguments) throw new Error("MA1_OUTPUT_TOOL_INCOMPLETE");
				},
				canRead: () => true,
				task: () => null,
				startWrite: () => {
					writes++;
					return true;
				},
				finishWrite: () => {},
			});
			try {
				await session.prompt("Set value to 2.");
				if (toolMessage === "incomplete") {
					expect(invalidToolArguments).toBe(true);
					expect(writes).toBe(0);
					expect(ceilings).toEqual([18000]);
					expect(readFileSync(join(work, "value.py"), "utf8")).toBe("value = 1\n");
					return;
				}
				expect(writes).toBe(1);
				expect(ceilings).toEqual([18000, 18000, 256]);
				expect(stages).toEqual(["edit", "edit", "final"]);
				expect(permitPolicies.size).toBe(0);
				expect(readFileSync(join(work, "value.py"), "utf8")).toBe("value = 2\n");
			} finally {
				await closeRole(session);
			}
		} finally {
			await gateway.close();
			await close(upstream.server);
			rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
		}
	},
	60000,
);
