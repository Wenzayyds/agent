import { assessPytest, comparePytest, initialRepairState, type RepairState } from "./repair-progress.ts";
export { assessPytest, comparePytest } from "./repair-progress.ts";
import { readRepairBudget } from "./repair-budget.ts";
import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPytestSupportFile, type PytestEvidence } from "../sandbox/pytest.ts";

const provider = "local-ccr";
const flash = "DeepSeek/deepseek-flash";
const pro = "DeepSeek/deepseek-v4-pro";
const readOnlyTools = new Set(["read", "find", "grep", "ls"]);
type Versions = ReadonlyMap<string, string>;

/** The only evidence source is the Sandbox instance owning these tools. */
export function registerAdaptiveRouter(
	pi: ExtensionAPI,
	readVersions: () => Versions | undefined,
	testFiles: () => readonly string[],
	relativePath: (path: string) => string | undefined,
	checkBudget = readRepairBudget,
): (id: string, result: PytestEvidence) => void {
	let versions: Versions | undefined;
	let repair: RepairState = initialRepairState;
	let hasRepair = false;
	let active = false;
	let upgraded = false;
	let verified: { target: string; version: string } | undefined;
	let closed = false;
	let declined = false;
	let retryAfter: { version: string; verificationMs: number } | undefined;
	let switchedTarget: string | undefined;
	let expectedSuite: PytestEvidence["comparison"];
	let epoch = 0;
	let input = 0;
	let output = 0;
	let evidence: { id: string; result: PytestEvidence } | undefined;

	const resetTask = () => {
		epoch++;
		versions = undefined;
		repair = initialRepairState;
		hasRepair = false;
		evidence = undefined;
	};
	const disable = () => {
		active = false;
		resetTask();
	};
	const record = (
		ctx: ExtensionContext,
		reason: string,
		model = ctx.model?.id,
		target = repair.target,
		version?: string,
	) => {
		pi.appendEntry("ccr-adaptive", {
			model,
			failures: repair.failures,
			target,
			version,
			upgrades: Number(upgraded),
			reason,
		});
		ctx.ui.setStatus("ccr-adaptive", "CCR " + model + " · " + reason);
	};
	pi.on("session_start", (event, ctx) => {
		resetTask();
		upgraded = false;
		verified = undefined;
		switchedTarget = undefined;
		expectedSuite = undefined;
		declined = false;
		retryAfter = undefined;
		closed = ctx.sessionManager
			.getBranch()
			.some(
				(entry) =>
					entry.type === "custom" && ["ccr-repair-closed", "ccr-pytest-decision"].includes(entry.customType),
			);
		input = 0;
		output = 0;
		active =
			(event.reason === "startup" || event.reason === "new") &&
			ctx.model?.provider === provider &&
			ctx.model.id === flash &&
			!ctx.sessionManager
				.getBranch()
				.some((entry) => entry.type === "message" && entry.message.role === "assistant");
	});
	pi.on("session_before_switch", disable);
	pi.on("session_before_fork", disable);
	pi.on("session_shutdown", disable);
	pi.on("session_tree", disable);
	pi.on("user_bash", disable);
	pi.on("input", resetTask);
	pi.on("model_select", (event) => {
		if (event.previousModel?.id !== event.model.id || event.previousModel?.provider !== event.model.provider)
			disable();
	});
	pi.on("before_agent_start", () => {
		resetTask();
		expectedSuite = undefined;
		verified = undefined;
		if (active || upgraded) {
			versions = readVersions();
			if (versions) repair = { failures: 0, failedVersions: [versionId(versions)] };
		}
	});
	pi.on("tool_call", (event, ctx) => {
		if (closed && event.toolName === "run_tests")
			return { block: true, reason: "CCR verification is closed for this session" };
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (closed) return { block: true, reason: "CCR repair closed: verification or model budget exhausted" };
		verified = undefined;
		if (retryAfter && ctx.model?.provider === provider) {
			const current = readVersions();
			if (!current || versionId(current) !== retryAfter.version)
				return { block: true, reason: "CCR source snapshot changed; run the approved tests first" };
			const budget = checkBudget(pi, ctx, ctx.model.id, retryAfter.verificationMs, "afterEdit");
			if (!budget.allowed) {
				closed = true;
				pi.appendEntry("ccr-repair-closed", { reason: budget.reason, version: retryAfter.version });
				ctx.abort();
				return { block: true, reason: budget.reason };
			}
		}
		if (!active || !versions) return;
		const current = readVersions();
		if (!current || versionId(current) !== versionId(versions)) resetTask();
	});
	pi.on("turn_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		input += event.message.usage.input + event.message.usage.cacheRead + event.message.usage.cacheWrite;
		output += event.message.usage.output;
		const test = evidence;
		evidence = undefined;
		if ((!active && !upgraded) || ctx.model?.provider !== provider || ctx.model.id !== (upgraded ? pro : flash))
			return;
		if (
			event.message.provider !== provider ||
			event.message.model !== ctx.model.id ||
			event.outcome !== "completed"
		) {
			resetTask();
			return;
		}
		const current = readVersions();
		if (!versions || !current) {
			record(ctx, "source_version_unavailable");
			resetTask();
			return;
		}
		const changed = [...current.keys()].filter((file) => current.get(file) !== versions?.get(file));
		const version = versionId(current);
		versions = current;
		const calls = event.message.content.filter((part) => part.type === "toolCall");
		const call = calls[0];
		const result = event.toolResults[0];
		const paired = calls.length === 1 && event.toolResults.length === 1 && call?.id === result?.toolCallId;
		const hasUnknownTools = calls.some(
			(tool) =>
				!readOnlyTools.has(tool.name) && tool.name !== "edit" && tool.name !== "write" && tool.name !== "run_tests",
		);
		const write = calls.some((tool) => tool.name === "edit" || tool.name === "write");
		if (hasUnknownTools || write || changed.length > 0) {
			const isWrite = paired && (call.name === "edit" || call.name === "write");
			const path =
				isWrite && typeof call.arguments.path === "string" ? relativePath(call.arguments.path) : undefined;
			if (
				!path ||
				!current.has(path) ||
				isPytestSupportFile(path, testFiles()) ||
				result.isError ||
				changed.some((file) => file !== path)
			) {
				record(ctx, "unverified_write", ctx.model.id, repair.target, version);
				resetTask();
				return;
			}
			if (changed.length > 0) {
				hasRepair = true;
				if (retryAfter) retryAfter.version = version;
				record(ctx, "source_changed", ctx.model.id, repair.target, version);
			}
			return;
		}
		if (!test) {
			if (!calls.length)
				record(
					ctx,
					verified?.version === version ? "final_version_verified" : "final_version_unverified",
					ctx.model.id,
					verified?.target,
					version,
				);
			return;
		}
		if (!paired || call.name !== "run_tests" || call.id !== test.id || versionId(test.result.files) !== version) {
			record(ctx, "unverified_test_snapshot", ctx.model.id, repair.target, version);
			resetTask();
			return;
		}
		const target = JSON.stringify([...new Set(test.result.targets)].sort());
		if (test.result.status === "failed" && !expectedSuite && test.result.comparison?.complete)
			expectedSuite = test.result.comparison;
		const completePass =
			test.result.comparison?.complete &&
			(!expectedSuite || comparePytest(expectedSuite, test.result.comparison) === "improved");
		verified =
			test.result.status === "passed" && completePass && (!switchedTarget || switchedTarget === target)
				? { target, version }
				: undefined;
		const decision = assessPytest(repair, test.result, version, target, hasRepair);
		repair = decision.state;
		if (test.result.status === "failed" || test.result.status === "passed") hasRepair = false;
		const { state: _state, ...audit } = decision;
		pi.appendEntry("ccr-pytest-decision", { ...audit, status: test.result.status, model: ctx.model.id });
		record(ctx, decision.reason, ctx.model.id, target, version);
		const stopRepair = (reason: string) => {
			closed = true;
			pi.appendEntry("ccr-repair-closed", { reason, version, target });
			record(ctx, reason, ctx.model?.id, target, version);
			ctx.abort();
		};
		if (test.result.status !== "failed") {
			retryAfter = undefined;
			if (!test.result.canRunAgain) {
				closed = true;
				pi.appendEntry("ccr-repair-closed", { reason: "pytest_limit", version, target });
			}
			return;
		}
		retryAfter = { version, verificationMs: test.result.verificationMs ?? 30_000 };
		if (!test.result.canRunAgain || decision.reason === "pytest_limit") return stopRepair("pytest_limit");
		const check = (id: string) => {
			const budget = checkBudget(pi, ctx, id, test.result.verificationMs ?? 30_000);
			pi.appendEntry("ccr-repair-preflight", { ...budget, model: id, version, target, atomicReservation: false });
			return budget;
		};
		if (!decision.eligible || upgraded || declined) {
			const budget = check(ctx.model.id);
			if (!budget.allowed) stopRepair(budget.reason);
			return;
		}
		const model = ctx.scopedModels.find(
			({ model }) =>
				model.provider === provider &&
				model.id === pro &&
				model.api === ctx.model?.api &&
				model.baseUrl === ctx.model?.baseUrl,
		)?.model;
		if (!model || !ctx.hasUI || !ctx.signal || ctx.signal.aborted || ctx.hasPendingMessages()) {
			record(ctx, "upgrade_unavailable", ctx.model.id, target, version);
			const fallback = check(ctx.model.id);
			if (!fallback.allowed) stopRepair(fallback.reason);
			return;
		}
		const budget = check(model.id);
		if (!budget.allowed) return stopRepair(budget.reason);
		const promptEpoch = epoch;
		const approved = await ctx.ui.confirm(
			"CCR 切换到 DeepSeek Pro",
			(decision.reason === "last_verification_opportunity"
				? "只剩一次 pytest 验证机会。"
				: "连续两个修复版本的 pytest 均失败。") +
				"进展：" +
				decision.progress +
				"。当前 Flash 输入 " +
				input +
				"、输出 " +
				output +
				" Token。是否允许本会话接下来使用 Pro？",
			{ signal: ctx.signal },
		);
		if (!active || epoch !== promptEpoch || ctx.signal.aborted || ctx.hasPendingMessages()) {
			record(ctx, "confirmation_invalidated", ctx.model?.id, target, version);
			return;
		}
		const latest = readVersions();
		if (!approved || !latest || versionId(latest) !== version) {
			record(
				ctx,
				approved ? "source_changed_during_confirmation" : "upgrade_declined",
				ctx.model.id,
				target,
				version,
			);
			if (approved) {
				stopRepair("source_changed_during_confirmation");
			} else {
				declined = true;
				const fallback = check(ctx.model.id);
				if (!fallback.allowed) stopRepair(fallback.reason);
			}
			return;
		}
		const confirmedBudget = check(model.id);
		if (!confirmedBudget.allowed) return stopRepair(confirmedBudget.reason);
		const failures = repair.failures;
		try {
			upgraded = await pi.setModel(model);
		} catch {
			upgraded = false;
		}
		// model_select invalidates previous evidence, including our own switch.
		if (upgraded) {
			versions = latest;
			switchedTarget = target;
			pi.appendEntry("ccr-adaptive", {
				model: model.id,
				failures,
				target,
				version,
				upgrades: 1,
				reason: "upgrade_confirmed",
			});
			ctx.ui.setStatus("ccr-adaptive", "CCR " + model.id + " · upgrade_confirmed");
		} else {
			record(ctx, "model_switch_failed", ctx.model.id, target, version);
			disable();
		}
	});
	return (id, result) => {
		if (active || upgraded) {
			epoch++;
			evidence = { id, result };
		}
	};
}

function versionId(files: Versions): string {
	return createHash("sha256")
		.update(JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b))))
		.digest("hex");
}
