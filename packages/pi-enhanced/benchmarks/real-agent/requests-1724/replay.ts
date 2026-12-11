import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSandboxConfig } from "../../../src/sandbox/config.ts";
import { createPytestExecutor } from "../../../src/sandbox/pytest.ts";
import { digestBytes } from "../evaluation-identity.ts";
import { frozenCases } from "../swe-frozen-catalog.ts";
import { runSweGit } from "../swe-git.ts";

const task = frozenCases.find((row) => row.instanceId === "psf__requests-1724");
assert(task?.policy, "Missing frozen Requests-1724 test configuration");
const image = process.argv[2] ?? task.policy.image;
assert(process.argv.length <= 3 && /^sha256:[a-f0-9]{64}$/.test(image), "Expected an immutable pytest image ID");
console.log(`pytest image: ${image}`);

const baseline = execFileSync("docker", [
	"run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL",
	"--security-opt", "no-new-privileges", "--user", "65534:65534", "--cpus", "0.5", "--memory", "128m",
	"--pids-limit", "32", "--entrypoint", "timeout", task.officialImage, "20", "git", "-c", "safe.directory=/testbed",
	"-C", "/testbed", "archive", task.baseCommit, "--", ...task.policy.files,
], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });

const tempRoot = realpathSync(tmpdir());
const workspace = mkdtempSync(join(tempRoot, "pi-requests-1724-"));
try {
	const config = loadSandboxConfig({
		PI_ENHANCED_SANDBOX_ENABLED: "1",
		PI_ENHANCED_SANDBOX_TRUSTED: "1",
		PI_ENHANCED_SANDBOX_RUN_ID: "requests-1724-replay",
		PI_ENHANCED_SANDBOX_RUN_ROOT: tempRoot,
		PI_ENHANCED_SANDBOX_WORKSPACE: workspace,
	}, workspace);
	const runTests = createPytestExecutor(config, { ...task.policy, image }, true);
	const versions = [
		["first", "b8497303dc62e69f367054b0908c923245d1f5f606b1a371706b6a0bb63469b0"],
		["final", "9f31d452e4c73ac9946b92647b1772831305f34a014c1dea8aaa0873a2edd1c2"],
	] as const;
	for (const [name, digest] of versions) {
		const patch = readFileSync(new URL(`./${name}.patch`, import.meta.url));
		assert.equal(digestBytes(patch), digest);
		// Both archived diffs are relative to the same base commit.
		execFileSync("tar", ["-xf", "-", "-C", workspace], { input: baseline, timeout: 10_000 });
		runSweGit(workspace, ["apply", "--no-index", "-"], patch.toString("utf8"));
		const result = await runTests(task.policy.tests);
		console.log(`\n${name}.patch (${result.status}, exit ${result.exitCode})\n${result.output.trim()}`);
		if (name === "first") {
			assert.equal(result.status, "failed");
			assert.equal(result.exitCode, 1);
			assert.equal(result.failed, 1);
			assert.match(result.output, /AttributeError: 'NoneType' object has no attribute 'decode'/);
		} else {
			assert.equal(result.status, "passed");
			assert.equal(result.exitCode, 0);
			assert.equal(result.passed, 1);
		}
	}
} finally {
	rmSync(workspace, { recursive: true, force: true });
}
