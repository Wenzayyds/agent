import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadSandboxConfig } from "../sandbox/config.ts";
import { isBudgetGatewayModel } from "../../benchmarks/real-agent/budget-gateway.ts";
import { isMultiAgentPytestPolicy } from "./test-source.ts";
import { runMultiLocal } from "./coordinator.ts";
import { loadRoleModelOverrides } from "./model-config.ts";
import type { MultiLocalRequest } from "./protocol.ts";

export default function multiLocal(pi: ExtensionAPI): void {
	let active: AbortController | undefined;
	pi.on("session_shutdown", () => {
		active?.abort();
	});
	pi.registerCommand("enhanced-multi", {
		description: "Run an opted-in Code/Test task with local or A2A transport",
		handler: async (args, ctx) => {
			if (active || !ctx.hasUI || !ctx.isIdle() || !ctx.isProjectTrusted()) {
				ctx.ui.notify("MA-1 requires an idle, trusted interactive session.", "warning");
				return;
			}
			try {
				const sandbox = loadSandboxConfig(process.env, ctx.cwd);
				const pytest: unknown = JSON.parse(process.env.PI_ENHANCED_PYTEST_CONFIG_JSON ?? "null");
				const baseUrl = process.env.PI_ENHANCED_MA1_LOCAL_URL ?? "";
				const apiKey = process.env.PI_ENHANCED_MA1_LOCAL_KEY ?? "";
				const modelId = process.env.PI_ENHANCED_MA1_LOCAL_MODEL ?? "deepseek-flash";
				if (
					!sandbox.enabled ||
					!sandbox.trusted ||
					!isMultiAgentPytestPolicy(pytest) ||
					!/^http:\/\/127\.0\.0\.1:\d+$/u.test(baseUrl) ||
					!apiKey
				)
					throw new Error("MA1_LOCAL_HOST_CONFIG_REQUIRED");
				const command = /^(start|resume)(-a2a)? (.+)$/su.exec(args.trim());
				if (!command) throw new Error("Usage: /enhanced-multi start[-a2a] <JSON> | resume[-a2a] <task-id>");
				const remoteTest = command[2]
					? {
							origin: process.env.PI_ENHANCED_A2A_URL ?? "",
							principalId: process.env.PI_ENHANCED_A2A_PRINCIPAL ?? "",
							token: process.env.PI_ENHANCED_A2A_TOKEN ?? "",
							timeoutMs:
								process.env.PI_ENHANCED_A2A_TIMEOUT_MS === undefined
									? undefined
									: Number(process.env.PI_ENHANCED_A2A_TIMEOUT_MS),
						}
					: undefined;
				const request: MultiLocalRequest | { resume: string } =
					command[1] === "resume" ? { resume: command[3]! } : JSON.parse(command[3]!);
				if (
					!request ||
					typeof request !== "object" ||
					(command[1] === "start" &&
						("resume" in request ||
							typeof request.goal !== "string" ||
							(!request.testSource && typeof request.target !== "string")))
				)
					throw new Error("MA1_REQUEST_DENIED");
				const agentDir = getAgentDir();
				const roleModels = command[1] === "start" ? loadRoleModelOverrides(agentDir) : undefined;
				if (modelId !== "deepseek-flash" && !!roleModels?.code !== !!roleModels?.test)
					throw new Error("MA1_INHERITED_MODEL_PRICING_UNCONFIRMED");
				if (
					!(await ctx.ui.confirm(
						remoteTest ? "MA-2 A2A" : "MA-1",
						"Allow the Code Agent to edit approved files and the configured Test Agent to run approved Docker tests?",
					))
				)
					return;
				active = new AbortController();
				const result = await runMultiLocal(
					{
						agentDir,
						sandbox,
						pytest,
						remoteTest,
						roleModels,
						upgrade: remoteTest ? undefined : upgradePolicy((msg) => ctx.ui.confirm("CCR Pro", msg)),
						baselineRuns: process.env.PI_ENHANCED_MA_BASELINE_RUNS
							? Number(process.env.PI_ENHANCED_MA_BASELINE_RUNS)
							: undefined,
						generationRequests: process.env.PI_ENHANCED_MA_GENERATION_REQUESTS
							? Number(process.env.PI_ENHANCED_MA_GENERATION_REQUESTS)
							: undefined,
						signal: active.signal,
						provider: {
							apiKey,
							baseUrl,
							modelId,
							pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
						},
						onCheckpoint: (checkpoint, id) => {
							if (process.env.PI_ENHANCED_DESKTOP_ATTACHMENTS === "1")
								ctx.ui.setStatus(
									"desktop-roles",
									"Code Agent · 修改已选源码 / Test Agent · " +
										(remoteTest ? "A2A" : "本地 Docker") +
										" pytest\n最近恢复点：" +
										checkpoint +
										" · " +
										id,
								);
							if (checkpoint === "initialized") ctx.ui.notify(`MA-1 task ${id}`, "info");
						},
					},
					request,
				);
				if (process.env.PI_ENHANCED_DESKTOP_ATTACHMENTS === "1")
					ctx.ui.setStatus(
						"desktop-roles",
						"Code Agent · " +
							result.state.requests.code +
							" 次 / Test Agent · " +
							result.state.requests.test +
							" 次\n任务：" +
							result.task.task.goal +
							" · " +
							result.state.phase +
							"\n恢复点：" +
							(result.task.lastCheckpoint?.checkpointId ?? "尚未保存"),
					);
				ctx.ui.notify(
					JSON.stringify({
						taskId: result.task.task.taskId,
						status: result.task.task.status,
						reason: result.state.reason,
						clarification: result.state.preparation?.question,
						suiteId: result.state.preparation?.suite?.suiteId,
						files: result.modifiedFiles,
						filesKnown: result.modifiedFilesKnown,
						receiptRevision: result.state.report?.receipt.patchHash,
						nextAction:
							result.task.task.status === "needs_reconciliation"
								? `核对原工作区文件 ${result.state.editFiles.join(", ")} 的差异，在受控测试工具 run_tests 中运行已批准目标 ${result.state.target}，再人工复核结果。`
								: undefined,
						pytest: result.state.report?.receipt.status,
						requests: result.budget?.requestsStarted,
						tokens: result.budget?.actualTotalTokens,
					}),
					result.state.phase === "completed" ? "info" : "warning",
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				ctx.ui.notify(/^(MA[12456]_|GATEWAY_|Usage:)/u.test(message) ? message : "MA1_EXECUTION_FAILED", "error");
			} finally {
				active = undefined;
			}
		},
	});
}

function upgradePolicy(confirm: (reason: string) => Promise<boolean>) {
	const value = process.env.PI_ENHANCED_MA_CCR_PRO;
	if (!value) return;
	const model: unknown = JSON.parse(value);
	if (!isBudgetGatewayModel(model)) throw Error("MA5_CCR_MODEL_INVALID");
	return { model, confirm };
}
