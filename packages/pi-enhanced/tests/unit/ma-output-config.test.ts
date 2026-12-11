import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { loadTaskBudget } from "../../src/shared/config.ts";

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
