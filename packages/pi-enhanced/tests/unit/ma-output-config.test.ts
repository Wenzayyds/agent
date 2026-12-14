import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { productSettings } from "../../src/task-manager/product.ts";
import { loadTaskBudget } from "../../src/shared/config.ts";

it("binds Flash high to the host and keeps smaller explicit limits", () => {
	const dir = mkdtempSync(join(tmpdir(), "ma-high-"));
	const profile = { mode: "v2", modelPlanTool: true, multiAgentTokenBudget: true, modelProfile: "flash-high" };
	const load = () => productSettings(dir, dir, "http://127.0.0.1:8000");
	const config = (budget: object, extra = {}) => writeFileSync(join(dir, "pi-enhanced.json"),
		JSON.stringify({modules: {"task-manager": profile}, budget: {tier:"premium", ...budget}, ...extra}));
	try {
		expect(load().budget).toMatchObject({ maxRequests:8, maxOutputTokensPerRequest:512, maxTotalCostUsd:0.03 });
		config({});
		expect(load().budget).toMatchObject({
			modelProfile: "flash-high", maxTotalTokens:240000, maxRequests:18, timeoutMs:600000,
			maxOutputTokensPerRequest:8192, maxTotalCostUsd:0.11, requestTimeoutMs:120000,
		});
		const small = { maxRequests:4, maxOutputTokensPerRequest:512, maxTotalCostUsd:0.01, timeoutMs:12000 };
		config(small);
		expect(load().budget).toMatchObject({...small, requestTimeoutMs:12000});
		config({}, {multiAgent: {test:{modelId:"other",contextWindow:128000,maxOutputTokens:8192,supportsTools:true,
			pricing:{inputUsdPerMillion:0.3,outputUsdPerMillion:1.2}}}});
		expect(load).toThrow("TASK_FLASH_PROFILE_INVALID");
	} finally {rmSync(dir,{recursive:true,force:true});}
});

it("loads stage defaults only for new dynamic tasks; host overrides can retain an explicit hard ceiling", () => {
	const dir = mkdtempSync(join(tmpdir(), "ma-output-"));
	const location = { agentDir: dir, cwd: dir, projectTrusted: false };
	try {
		expect(loadTaskBudget(location).maxOutputTokensPerRequest).toBe(512);
		const normal = () => loadTaskBudget(location, 24, true);
		expect(normal().outputTokensByStage).toEqual({generation:8192,revision:8192,edit:8192,diagnosis:4096,final:2048});
		expect(normal().maxOutputTokensPerRequest).toBe(8192);
		writeFileSync(join(dir,"pi-enhanced.json"), JSON.stringify({multiAgentOutputTokens:{generation:12000}}));
		expect(normal().maxOutputTokensPerRequest).toBe(12000);
		writeFileSync(join(dir,"pi-enhanced.json"),JSON.stringify({multiAgentOutputTokens:{edit:16384},budget:{maxOutputTokensPerRequest:2048}}));
		expect(normal().maxOutputTokensPerRequest).toBe(2048);
		expect(normal().outputTokensByStage?.edit).toBe(16384);
		writeFileSync(join(dir,"pi-enhanced.json"),JSON.stringify({multiAgentOutputTokens:{generation:0}}));
		expect(normal).toThrow(/OUTPUT_CONFIG/);
		expect(loadTaskBudget(location).maxOutputTokensPerRequest).toBe(512);
	} finally {rmSync(dir,{recursive:true,force:true});}
});
