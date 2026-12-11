import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMcpPolicyConfig } from "../../src/mcp-policy/config.ts";
import { loadContextConfig } from "../../src/context/config.ts";
import { loadMemoryConfig } from "../../src/memory/config.ts";
import { evaluatePolicy } from "../../src/mcp-policy/policy.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import { loadTaskManagerConfig } from "../../src/task-manager/config.ts";

const tempDirs: string[] = [];

function tempDir(): string {
	const path = mkdtempSync(join(tmpdir(), "pi-enhanced-policy-"));
	tempDirs.push(path);
	return path;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

afterEach(() => {
	for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("P0 shared configuration regression", () => {
	// Keep the version-freeze test identity. This case checks the fail-closed untrusted defaults.
	it("keeps all four modules disabled by default and independently switchable", () => {
		const loaders = {
			"mcp-policy": loadMcpPolicyConfig,
			memory: loadMemoryConfig,
			context: loadContextConfig,
			"task-manager": loadTaskManagerConfig,
		};
		const root = tempDir();
		const agentDir = join(root, "agent");
		const options = { agentDir, cwd: root, projectTrusted: false };
		for (const load of Object.values(loaders)) {
			const result = load(options);
			expect(result.errors).toEqual([]);
			expect(result.config.enabled).toBe(false);
		}
		for (const enabled of Object.keys(loaders)) {
			writeJson(join(agentDir, ENHANCED_CONFIG_FILE), { modules: { [enabled]: { enabled: true } } });
			for (const [name, load] of Object.entries(loaders)) {
				const result = load(options);
				expect(result.errors).toEqual([]);
				expect(result.config.enabled).toBe(name === enabled);
			}
		}
	});
});

describe("P2-8 memory intelligence configuration", () => {
	it("requires an operator-configured endpoint for explicit evidence selection", () => {
		const root = tempDir();
		const options = { agentDir: join(root, "agent"), cwd: root, projectTrusted: true };
		const evidenceSelection = { mode: "full", endpoint: "http://127.0.0.1:11434/v1", model: "local-model" };
		const cfg = { modules: { memory: { enabled: true, evidenceSelection } } };
		writeJson(join(options.agentDir, ENHANCED_CONFIG_FILE), cfg);
		expect(loadMemoryConfig(options)).toMatchObject({ errors: [], config: { evidenceSelection } });
		writeJson(join(options.agentDir, ENHANCED_CONFIG_FILE), {modules:{memory:{enabled:true,evidenceSelection:{...evidenceSelection, endpoint:"session"}}}});
		expect(loadMemoryConfig(options)).toMatchObject({errors: [], config:{evidenceSelection:{endpoint:"session"}}});
		writeJson(join(root, ".pi", ENHANCED_CONFIG_FILE), cfg);
		expect(loadMemoryConfig(options).errors.length).toBeGreaterThan(0);
	});
	it("starts hybrid Memory and automatic Context recall in trusted projects unless explicitly disabled", () => {
		const root = tempDir();
		const options = { agentDir: join(root, "agent"), cwd: root, projectTrusted: true };
		expect(loadMemoryConfig(options).config).toMatchObject({ enabled: true, intelligence: { enabled: true, mode: "hybrid", backend: "e5-qdrant" } });
		expect(loadContextConfig(options).config).toMatchObject({ enabled: true, mode: "select", memoryInjection: { enabled: true } });
		writeJson(join(root, ".pi", ENHANCED_CONFIG_FILE), { modules: { memory: { enabled: false }, context: { enabled: false } } });
		expect(loadMemoryConfig(options).config.enabled).toBe(false);
		expect(loadContextConfig(options).config.enabled).toBe(false);
	});
	it("enables hybrid E5 retrieval with configurable decay when Memory is enabled", () => {
		const root = tempDir();
		const path = join(root, ENHANCED_CONFIG_FILE);
		const options = { agentDir: root, cwd: root, projectTrusted: false };
		writeJson(path, { modules: { memory: { enabled: true } } });
		expect(loadMemoryConfig(options).config.intelligence).toMatchObject({
			enabled: true, mode: "hybrid", backend: "e5-qdrant", halfLifeDays: 90,
		});
		for (const days of [0, 7, 3650, -1]) {
			writeJson(path, { modules: { memory: { enabled: true, intelligence: { halfLifeDays: days } } } });
			const loaded = loadMemoryConfig(options);
			expect(loaded.config.enabled).toBe(days >= 0);
			if (days >= 0) expect(loaded.config.intelligence.halfLifeDays).toBe(days);
		}
	});
	it("keeps Python retrieval disabled and lexical by default", () => {
		const root = tempDir();
		const loaded = loadMemoryConfig({ agentDir: join(root, "agent"), cwd: root, projectTrusted: false });
		expect(loaded.config).toMatchObject({
			enabled: false,
			intelligence: { enabled: false, mode: "lexical", rerankerEnabled: false },
		});
	});

	it("uses a bounded trusted-project override and ignores it before trust", () => {
		const root = tempDir();
		const project = join(root, "project");
		writeJson(join(project, ".pi", ENHANCED_CONFIG_FILE), {
			modules: {
				memory: {
					enabled: true,
					intelligence: { enabled: true, mode: "hybrid", maximumSnapshotRecords: 100 },
				},
			},
		});
		expect(loadMemoryConfig({ agentDir: join(root, "agent"), cwd: project, projectTrusted: false }).config.enabled).toBe(
			false,
		);
		const trusted = loadMemoryConfig({ agentDir: join(root, "agent"), cwd: project, projectTrusted: true });
		expect(trusted.config).toMatchObject({
			enabled: true,
			intelligence: { enabled: true, mode: "hybrid", maximumSnapshotRecords: 100 },
		});
	});

	it("fails the memory module closed for invalid or unknown intelligence settings", () => {
		const root = tempDir();
		const agentDir = join(root, "agent");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: { memory: { enabled: true, intelligence: { enabled: true, mode: "remote", command: "curl" } } },
		});
		const loaded = loadMemoryConfig({ agentDir, cwd: root, projectTrusted: false });
		expect(loaded.config.enabled).toBe(false);
		expect(loaded.errors[0]).toContain("unknown memory.intelligence field");
	});
});

describe("Memory Governance configuration", () => {
	it("uses bounded explicit maintenance thresholds and fails closed for unknown settings", () => {
		const root = tempDir();
		const agentDir = join(root, "agent");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: {
				memory: {
					enabled: true,
					governance: { maximumScanRecords: 120, nearDuplicatePercent: 75, archiveAfterDays: 90 },
				},
			},
		});
		expect(loadMemoryConfig({ agentDir, cwd: root, projectTrusted: false }).config.governance).toMatchObject({
			maximumScanRecords: 120,
			nearDuplicatePercent: 75,
			archiveAfterDays: 90,
		});
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: { memory: { enabled: true, governance: { automaticDelete: true } } },
		});
		const invalid = loadMemoryConfig({ agentDir, cwd: root, projectTrusted: false });
		expect(invalid.config.enabled).toBe(false);
		expect(invalid.errors[0]).toContain("unknown memory.governance field");
	});
});

describe("P3 Context configuration", () => {
	it("defaults to disabled observe mode with every mutating feature off", () => {
		const root = tempDir();
		const loaded = loadContextConfig({ agentDir: join(root, "agent"), cwd: root, projectTrusted: false });
		expect(loaded.config).toMatchObject({
			enabled: false,
			mode: "observe",
			toolOutput: { enabled: false },
			memoryInjection: { enabled: false },
			pythonScoring: { enabled: false },
		});
	});

	it("loads bounded Context settings only from a trusted project", () => {
		const root = tempDir();
		const project = join(root, "project");
		writeJson(join(project, ".pi", ENHANCED_CONFIG_FILE), {
			modules: {
				context: {
					enabled: true,
					mode: "select",
					budget: { maximumEstimatedTokens: 20_000, recentMessagesToKeep: 4 },
					toolOutput: { enabled: true, maximumTextCharacters: 2_000 },
					memoryInjection: { enabled: true, maximumRecords: 2, readerTimeoutMs: 100 },
				},
			},
		});
		expect(loadContextConfig({ agentDir: join(root, "agent"), cwd: project, projectTrusted: false }).config.enabled).toBe(
			false,
		);
		expect(loadContextConfig({ agentDir: join(root, "agent"), cwd: project, projectTrusted: true }).config).toMatchObject(
			{
				enabled: true,
				mode: "select",
				budget: { maximumEstimatedTokens: 20_000, recentMessagesToKeep: 4 },
				toolOutput: { enabled: true, maximumTextCharacters: 2_000 },
				memoryInjection: { enabled: true, maximumRecords: 2, readerTimeoutMs: 100 },
			},
		);
	});

	it.each(["periodRounds","cooldownRounds","maximumPeriodicQueries"])("rejects the periodic option %s from a repository",key=>{
		const root = tempDir();
		const agentDir=join(root,"agent");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE),{modules:{context:{enabled:true,memoryInjection:{judgeEvidence:true}}}});
		writeJson(join(root,".pi",ENHANCED_CONFIG_FILE),{modules:{context:{enabled:true,memoryInjection:{[key]:1}}}});
		const result=loadContextConfig({agentDir,cwd:root,projectTrusted:true});
		expect(result.config.enabled).toBe(false);
		expect(result.errors.join(" ")).toContain("global");
	});

	it("fails Context closed for unknown or out-of-range settings", () => {
		const root = tempDir();
		const agentDir = join(root, "agent");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: { context: { enabled: true, mode: "select", budget: { recentMessagesToKeep: 0 } } },
		});
		const loaded = loadContextConfig({ agentDir, cwd: root, projectTrusted: false });
		expect(loaded.config.enabled).toBe(false);
		expect(loaded.errors[0]).toContain("recentMessagesToKeep is invalid");
	});
});

describe("layered MCP policy configuration", () => {
	it("allows only user-level opt-in for automated workspace mutations", () => {
		const root = tempDir(); const agentDir = join(root, "agent"); const project = join(root, "project");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), { modules: { "mcp-policy": { enabled: false, nativeToolGuard: { enabled: true, workspaceMutationAction: "allow" } } } });
		expect(loadMcpPolicyConfig({ agentDir, cwd: project, projectTrusted: true }).config.nativeToolGuard.workspaceMutationAction).toBe("allow");
		writeJson(join(project, ".pi", ENHANCED_CONFIG_FILE), { modules: { "mcp-policy": { enabled: false, nativeToolGuard: { enabled: true, workspaceMutationAction: "allow" } } } });
		const loaded = loadMcpPolicyConfig({ agentDir: join(root, "other-agent"), cwd: project, projectTrusted: true });
		expect(loaded.failClosed).toBe(true);
		expect(loaded.config.nativeToolGuard.workspaceMutationAction).toBe("ask");
	});

	it("does not let a trusted project disable user policy or override an explicit user deny", () => {
		const root = tempDir();
		const agentDir = join(root, "agent");
		const projectFile = join(root, "project", ".pi", ENHANCED_CONFIG_FILE);
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: {
				"mcp-policy": {
					enabled: true,
					rules: [{ id: "user-deny", server: "fixture", tool: "write_file", action: "deny" }],
				},
			},
		});
		writeJson(projectFile, {
			modules: {
				"mcp-policy": {
					enabled: false,
					rules: [{ id: "project-allow", server: "fixture", tool: "write_file", action: "allow" }],
				},
			},
		});

		const loaded = loadMcpPolicyConfig({ agentDir, cwd: join(root, "project"), projectTrusted: true });
		expect(loaded.config.enabled).toBe(true);
		expect(
			evaluatePolicy(
				{
					server: "fixture",
					tool: "write_file",
					fullToolName: "mcp__fixture__write_file",
					arguments: {},
				},
				loaded.config.rules,
				loaded.config.defaultAction,
			),
		).toMatchObject({ action: "deny", ruleId: "user-deny" });
	});

	it("ignores project policy until the project is trusted", () => {
		const root = tempDir();
		const project = join(root, "project");
		writeJson(join(project, ".pi", ENHANCED_CONFIG_FILE), {
			modules: { "mcp-policy": { enabled: true, defaultAction: "deny" } },
		});
		const loaded = loadMcpPolicyConfig({ agentDir: join(root, "agent"), cwd: project, projectTrusted: false });
		expect(loaded.config.enabled).toBe(false);
		expect(loaded.sources).toEqual([]);
	});

	it("fails closed for invalid policy, duplicate ids, and unsafe default allow", () => {
		const root = tempDir();
		const agentDir = join(root, "agent");
		writeJson(join(agentDir, ENHANCED_CONFIG_FILE), {
			modules: {
				"mcp-policy": {
					enabled: true,
					defaultAction: "allow",
					rules: [
						{ id: "same", action: "allow", tool: "read_symbol" },
						{ id: "same", action: "deny", tool: "write_file" },
					],
				},
			},
		});
		const loaded = loadMcpPolicyConfig({ agentDir, cwd: root, projectTrusted: false });
		expect(loaded.failClosed).toBe(true);
		expect(loaded.errors).toEqual(
			expect.arrayContaining([
				expect.stringContaining("defaultAction must be ask or deny"),
				expect.stringContaining('duplicate mcp-policy rule id "same"'),
			]),
		);
	});
});
