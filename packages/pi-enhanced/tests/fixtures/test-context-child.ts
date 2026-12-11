import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startBudgetGateway } from "../../benchmarks/real-agent/budget-gateway.ts";
import type { AgentIdentity } from "../../src/multi-local/protocol.ts";
import { closeRole, openRole } from "../../src/multi-local/roles.ts";
import { sandboxConfigForTesting } from "./runner-support.ts";

interface Run {
	root: string;
	databasePath: string;
	id: string;
	identity: AgentIdentity;
	url: string;
	stage: "generation" | "revision" | "diagnosis";
	prompt: string;
	resume: boolean;
	draftHash?: string;
}
const run: Run = JSON.parse(process.argv[2]!);
const workspace = join(run.root, "work");
const permits = new Map<string, (model: string) => void>();
const hostToken = randomUUID();
const modelId = "deepseek-flash";
const gateway = await startBudgetGateway({
	runId: run.id,
	upstreamBaseUrl: run.url,
	upstreamApiKey: "mock-upstream-key",
	allowedModel: modelId,
	clientToken: hostToken,
	adminToken: randomUUID(),
	pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
	dispatchCheck: (permit) => (permit ? permits.get(permit) : undefined),
	limits: {
		tier: "premium",
		maxTotalTokens: 50000,
		maxRequests: 6,
		maxOutputTokensPerRequest: 512,
		maxTotalCostUsd: 0.1,
		minOutputTokensPerRequest: 128,
		maxConcurrency: 1,
		maxRequestBytes: 128000,
		requestTimeoutMs: 20000,
	},
	persistence: {
		databasePath: run.databasePath,
		id: run.id,
		...(run.resume ? { mode: "resume" as const } : { mode: "create" as const, deadlineAt: Date.now() + 120000 }),
	},
});
try {
	const session = await openRole({
		identity: run.identity,
		directory: join(run.root, "agents"),
		agentDir: run.root,
		sandbox: sandboxConfigForTesting({
			workspace,
			runId: randomUUID(),
			containerOwner: randomUUID(),
			readonlyModuleTools: true,
			readonlyKnowledgeTools: true,
		}),
		reads: ["notes.md", "fixture.py"],
		edits: ["fixture.py"],
		protectedPaths: ["fixture.py"],
		...(run.stage === "diagnosis" ? {} : { testPhase: "generate" as const }),
		testContext: { stage: run.stage, prompt: run.prompt, draftHash: run.draftHash },
		gateway,
		hostToken,
		modelId,
		permits,
		assertBudget: () => {},
		canRead: (path) => path !== "notes.md" || !existsSync(join(run.root, "revoked")),
		task: () => null,
		startWrite: () => {
			throw Error("Test attempted a host write");
		},
		finishWrite: () => {},
	});
	try {
		await session.prompt(run.prompt);
		const last = session.messages.at(-1);
		process.send?.({
			pid: process.pid,
			tools: session.getActiveToolNames(),
			answer: session.getLastAssistantText(),
			error: last?.role === "assistant" ? last.errorMessage : undefined,
		});
	} finally {
		await closeRole(session);
	}
} finally {
	await gateway.close();
	process.disconnect?.();
}
