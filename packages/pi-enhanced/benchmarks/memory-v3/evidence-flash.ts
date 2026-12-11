import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { createEvidenceJudge } from "../../src/memory/evidence-judge.ts";
import { startBudgetGateway } from "../real-agent/budget-gateway.ts";

export const flashModel = "deepseek-flash";
export const flashPricing = { inputUsdPerMillion: 0.30, outputUsdPerMillion: 1.20 };
export const flashDataset = "34d22247fec95bda2333d010dd949713017d8cdbb9666387653f3d6d51744247";
export const flashRequestLimit = 48;

export async function startEvidenceFlash(wire: string, stubUrl?: string) {
	if (stubUrl !== undefined && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/u.test(stubUrl))
		throw new Error("Flash preflight requires its local upstream stub");
	let apiKey = "loopback-stub";
	if (stubUrl === undefined) {
		const envFile = process.env.PI_EVALUATION_ENV_FILE;
		apiKey = process.env.DEEPSEEK_API_KEY?.trim() ||
			(envFile && parseEnv(readFileSync(envFile, "utf8")).DEEPSEEK_API_KEY?.trim()) || "";
		delete process.env.DEEPSEEK_API_KEY;
		delete process.env.PI_EVALUATION_ENV_FILE;
		if (!apiKey) throw new Error("Missing authorized DeepSeek credential");
	}
	const runId = "memory-evidence-flash";
	const clientToken = randomUUID();
	const databasePath = wire + ".sqlite";
	closeSync(openSync(databasePath, "wx", 0o600));
	const gateway = await startBudgetGateway({
		runId,
		upstreamBaseUrl: stubUrl ?? "https://api.deepseek.com",
		upstreamApiKey: apiKey,
		clientToken,
		adminToken: randomUUID(),
		allowedModel: flashModel,
		pricing: flashPricing,
		limits: {
			maxRequests: flashRequestLimit, maxTotalCostUsd: 0.20, maxConcurrency: 1,
			maxTotalTokens: 1_000_000, maxOutputTokensPerRequest: 8192,
			requestTimeoutMs: 20_000, maxRequestBytes: 131_072,
		},
		persistence: { databasePath, id: runId, mode: "create", scope: "session", deadlineAt: Date.now() + 30 * 60_000 },
	});
	return {
		url: gateway.url,
		factory: ((options) => createEvidenceJudge({ ...options, gateway: { clientToken } })) satisfies typeof createEvidenceJudge,
		check() {
			const s = gateway.status();
			if (s.denials.length || s.state !== "ready" || s.requestOutcomes.some((r) => (r.httpStatus ?? 200) >= 400)) {
				throw new Error("Flash run stopped by gateway: " + (s.denials.at(-1)?.code ?? s.lastError ?? s.requestOutcomes.at(-1)?.httpStatus));
			}
		},
		async close() {
			await gateway.close();
			const status = gateway.finalStatus?.() ?? gateway.status();
			writeFileSync(wire + ".ledger.json", JSON.stringify(status, null, 2), { flag: "wx", mode: 0o600 });
		},
	};
}
