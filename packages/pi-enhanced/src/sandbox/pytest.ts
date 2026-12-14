import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sandboxUser } from "./broker.ts";
import {
	assertSandboxContainerOwner,
	assertSandboxWorkspaceIdentity,
	SANDBOX_CONTAINER_OWNER_LABEL,
	type SandboxConfig,
} from "./config.ts";
import { generatedSourceCheck, MAX_GENERATED_CASES, pytestAssertionCheck } from "./pytest-quality.ts";
import { allowedPath, readSnapshotFile } from "./snapshot-file.ts";

export const MAX_PYTEST_RUNS = 3;

/** Host-only configuration: exact files, never globs or model-supplied paths. */
export interface PytestConfig {
	image: string;
	files: string[];
	tests: string[];
	timeoutMs?: number;
	candidateImport?: "pytest" | "requests";
}
export const MAX_PYTEST_TARGETS = 16;
export type PytestPhase = "snapshot" | "sandbox_ready" | "start_requested";

export interface PytestResult {
	diagnostic?: string;
	assertionFailuresOnly?: boolean;
	status: "passed" | "skipped" | "failed" | "timeout" | "execution_error" | "sandbox_error" | "unsupported";
	targets: string[];
	exitCode: number | null;
	passed: number | null;
	failed: number | null;
	output: string;
	truncated: boolean;
}

export function pytestFileVersions(
	config: SandboxConfig,
	policy: Pick<PytestConfig, "files" | "candidateImport">,
	destination?: string,
): Map<string, string> {
	assertSandboxWorkspaceIdentity(config);
	const versions = new Map<string, string>();
	let total = 0;
	for (const path of policy.files) {
		const bytes = readSnapshotFile(config.workspace, path, policy.candidateImport);
		total += bytes.length;
		if (total > 8 * 1024 * 1024) throw new Error("PYTEST_COPY_LIMIT");
		versions.set(path, createHash("sha256").update(bytes).digest("hex"));
		if (destination) {
			const target = join(destination, path);
			mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
			writeFileSync(target, bytes, { flag: "wx", mode: 0o444 });
		}
	}
	assertSandboxWorkspaceIdentity(config);
	return versions;
}

const pytestArgs =
	"['-c', '/dev/null', '-p', 'no:cacheprovider', '--basetemp=/tmp/pytest', '--tb=short', '-r', 'fE', '-q', *sys.argv[1:]]";
const setup = `import sys, pytest, copy
sys.dont_write_bytecode = True
sys.path.insert(0, '/workspace')`;
// Keep one bounded counter per requested target. A pass in another file cannot certify a skipped step.
function observedProgram(
	marker: string,
	targetCount: number,
	candidateImport: PytestConfig["candidateImport"],
	detailedComparison: boolean,
	checkAssertions: boolean,
	generated: readonly string[],
	modules: readonly string[],
	sourceOnly: boolean,
): string {
	// Static preflight has no workspace on sys.path, no project imports and no pytest report.
	const sourceCheck = `
import base64, hashlib, json
${checkAssertions ? pytestAssertionCheck : ""}
${generated.length ? generatedSourceCheck : ""}
generated = ${JSON.stringify(generated)}
for path in generated:
    try:
        check_generated(path, ${JSON.stringify(modules)})
    except (ValueError, SyntaxError, UnicodeError) as exc:
        print("SOURCE_REJECTED", type(exc).__name__, getattr(exc, "lineno", 0), str(exc)[:100])
        raise SystemExit(2)
`;
	if (sourceOnly) return "import sys, pytest, copy\n" + sourceCheck;
	const prelude =
		candidateImport === "pytest" ? pytestSourceProgram : candidateImport === "requests" ? requestsSourceProgram : "";
	return (
		// Test exit hooks run before this hook. Only a complete report at the end of stdout can certify a run.
		"import atexit\nfinal_report = None\natexit.register(lambda: print(final_report, flush=True) if final_report is not None else None)\n" +
		prelude +
		setup +
		`
targets = sys.argv[-${targetCount}:]
${sourceCheck}

class Calls:
    complete = ${detailedComparison ? "True" : "False"}
    collected = []
    outcomes = {}
    signatures = {}
    assertion_sites = set()
    def pytest_collection_finish(self, session):
        if generated and [i.nodeid for i in session.items] != collection.nodes:
            pytest.exit("Generated test collection changed", returncode=2)
        if not self.complete:
            return
        if len(session.items) > 128${checkAssertions ? " or not all(effective_check(item) for item in session.items)" : ""}:
            self.complete = False
        else:
            self.collected = [item.nodeid for item in session.items]
    def comparison(self):
        if (not self.complete or not self.collected or len(self.outcomes) != len(self.collected)
                or set(self.outcomes) != set(self.collected)):
            return ''
        rows = [[key, self.signatures.get(key, '') if failed else None] for key, failed in self.outcomes.items()]
        if ${checkAssertions ? "True" : "False"}:
            for row in rows:
                row.append(row[0] in self.assertion_sites)
        data = json.dumps(rows, separators=(',', ':')).encode()
        return base64.b64encode(data).decode() if len(data) <= 24576 else ''
    passed = 0
    counts = [0] * len(targets)
    failures = 0
    failed_reports = 0
    item_failed = False
    assertions = 0
    diagnostic = ''
    def pytest_exception_interact(self, node, call, report):
        if getattr(report, 'when', None) != 'call' or not report.failed:
            return
        test_path = report.nodeid.split('::', 1)[0]
        if call.excinfo.errisinstance(AssertionError) or (
                test_path in generated and missing_expected_exception(node, call.excinfo)):
            self.assertions += 1
            crash = getattr(report.longrepr, 'reprcrash', None)
            if (self.complete and self.signatures.get(report.nodeid) and crash
                    and str(crash.path) in (test_path, '/workspace/' + test_path)):
                # The host hashes the test file. Its assertion site is stable across actual values.
                self.assertion_sites.add(report.nodeid)
                key = [test_path, crash.lineno, call.excinfo.type.__qualname__, report.when]
                self.signatures[report.nodeid] = hashlib.sha256(json.dumps(key).encode()).hexdigest()
    def save_diagnostic(self, report):
        if not self.diagnostic:
            crash = getattr(report.longrepr, 'reprcrash', None)
            message = getattr(crash, 'message', '') or ''
            if not message:
                message = report.longreprtext[-2048:].rstrip().rpartition(chr(10))[2].strip()
            self.diagnostic = report.nodeid[:240] + ' ' + message[:1024].partition(chr(10))[0]
    def pytest_collectreport(self, report):
        if report.failed:
            self.save_diagnostic(report)
    def pytest_runtest_logstart(self, nodeid, location):
        self.item_failed = False
    def pytest_runtest_logreport(self, report):
        if report.skipped or getattr(report, 'wasxfail', None) is not None:
            self.complete = False
        if self.complete and (report.when == 'call' or report.failed):
            if report.nodeid in self.outcomes and report.when == 'call':
                self.complete = False
            elif len(self.outcomes) < 128 or report.nodeid in self.outcomes:
                self.outcomes[report.nodeid] = self.outcomes.get(report.nodeid, False) or report.failed
            else:
                self.complete = False
            if report.failed:
                crash = getattr(report.longrepr, 'reprcrash', None)
                if report.nodeid in self.signatures or not crash or not crash.message:
                    self.signatures[report.nodeid] = ''
                else:
                    key = [report.when, str(crash.path), crash.lineno, crash.message]
                    self.signatures[report.nodeid] = hashlib.sha256(json.dumps(key).encode()).hexdigest()
        if report.failed:
            self.failed_reports += 1
            if not self.item_failed:
                self.failures += 1
            self.item_failed = True
            self.save_diagnostic(report)
        if report.when == 'call' and report.passed:
            self.passed += 1
            for i, target in enumerate(targets):
                if report.nodeid == target or report.nodeid.startswith((target + '::', target + '[')):
                    self.counts[i] += 1
calls = Calls()
args = ${pytestArgs}
if ${checkAssertions ? "True" : "False"}:
    args = ["--noconftest", *args]
    class Collection:
        nodes = []
        def pytest_collection_finish(self,session):
            self.nodes = [i.nodeid for i in session.items]
    collection = Collection()
    status = pytest.main(["--collect-only", *args],plugins=[collection])
    for path in generated:
        count = sum(n.startswith(path+"::") for n in collection.nodes)
        if count > ${MAX_GENERATED_CASES}:
            print("COLLECTION GENERATED_CASE_LIMIT", count)
            raise SystemExit(2)
        if not count:
            raise SystemExit(2)
    if status or not collection.nodes or len(collection.nodes)>128:
        raise SystemExit(2)
code = pytest.main(args, plugins=[calls])
if ${checkAssertions ? "True" : "False"} and calls.collected != collection.nodes:
    calls.complete = False
excerpt = ''.join(c if c.isprintable() else ' ' for c in calls.diagnostic)
excerpt = excerpt.encode('utf-8', 'replace')[:1024].decode('utf-8', 'ignore')
assertion_only = int(calls.failed_reports > 0 and calls.assertions == calls.failed_reports)
final_report = '${marker}' + ','.join(map(str, [calls.passed, calls.failures, assertion_only] + calls.counts)) + ':' + base64.b64encode(excerpt.encode()).decode() + ':' + calls.comparison()
raise SystemExit(code)`
	);
}

const pytestSourceProgram = `import os, pathlib, sys
sys.path.insert(0, "/workspace/src")
os.environ["PYTHONPATH"] = "/workspace/src"
import _pytest
if not pathlib.Path("/workspace/src/_pytest/_version.py").is_file():
    # Public Git snapshots omit setuptools-generated version metadata.
    import types
    metadata = types.ModuleType("_pytest._version")
    metadata.version = metadata.__version__ = _pytest.__version__
    sys.modules[metadata.__name__] = metadata
    _pytest._version = metadata
import pytest
for module in (pytest, _pytest):
    assert str(pathlib.Path(module.__file__).resolve()).startswith("/workspace/src/"), module.__file__
    print("Candidate module:", module.__file__)
`;
const requestsSourceProgram = `import pathlib, sys
sys.path.insert(0, "/workspace")
import requests
assert str(pathlib.Path(requests.__file__).resolve()).startswith("/workspace/requests/"), requests.__file__
print("Candidate module:", requests.__file__)
`;

function pytestTargetFile(target: string): string | undefined {
	if (target.length > 240) return undefined;
	const [file, ...nodes] = target.split("::");
	return nodes.length <= 2 && nodes.every((node) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(node)) ? file : undefined;
}

export function isPytestConfig(input: unknown, allowCandidateImport = false): input is PytestConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const { image, timeoutMs: configuredTimeout, files, tests, candidateImport } = input as Partial<PytestConfig>;
	const timeoutMs = configuredTimeout ?? 30_000;
	return (
		typeof image === "string" &&
		/^sha256:[a-f0-9]{64}$/u.test(image) &&
		Number.isInteger(timeoutMs) &&
		timeoutMs >= 100 &&
		timeoutMs <= 30_000 &&
		Array.isArray(files) &&
		files.length >= 1 &&
		files.length <= 128 &&
		new Set(files).size === files.length &&
		files.every((file) => typeof file === "string" && allowedPath(file, candidateImport)) &&
		(candidateImport === undefined ||
			(allowCandidateImport &&
				((candidateImport === "pytest" &&
					files.includes("src/_pytest/__init__.py") &&
					(files.includes("src/pytest.py") || files.includes("src/pytest/__init__.py"))) ||
					(candidateImport === "requests" && files.includes("requests/__init__.py"))))) &&
		Array.isArray(tests) &&
		tests.length >= 1 &&
		tests.length <= MAX_PYTEST_TARGETS &&
		tests.every((test) => typeof test === "string" && files.includes(pytestTargetFile(test) ?? ""))
	);
}

export function isPytestSupportFile(path: string, targets: readonly string[]): boolean {
	return (
		targets.some((target) => pytestTargetFile(target) === path) ||
		!path.endsWith(".py") ||
		/(?:^|\/)(?:tests?|testing|fixtures?)(?:\/|$)|(?:^|\/)(?:conftest|test_.*|.*_test)\.py$/iu.test(path)
	);
}

export interface PytestEvidence {
	comparison?: {
		checkedSources?: readonly string[];
		assertionsChecked?: true;
		assertionNodes?: readonly string[];
		complete: boolean;
		scope: string;
		tests: readonly string[];
		failures: Readonly<Record<string, string>>;
	};
	remainingRuns?: number;
	remainingMs?: number;
	verificationMs?: number;
	passesByTarget?: ReadonlyMap<string, number>;
	status: PytestResult["status"];
	targets: readonly string[];
	files: ReadonlyMap<string, string>;
	canRunAgain: boolean;
}

/** One instance per session; limits are consumed even when a call fails. */
export function createPytestExecutor(
	config: SandboxConfig,
	input: PytestConfig,
	namespacePackages = false,
	detailedComparison = false,
	checkAssertions = false,
	generatedPaths: readonly string[] = [],
	sourceOnly = false,
) {
	if (sourceOnly && (generatedPaths.length !== 1 || input.candidateImport)) throw Error("PYTEST_SOURCE_POLICY_DENIED");
	const generated = [...generatedPaths];
	if (
		generated.length &&
		(!checkAssertions || !detailedComparison || generated.some((path) => !input.tests.includes(path)))
	)
		throw Error("PYTEST_SOURCE_POLICY_DENIED");
	if (!config.enabled || !config.trusted || !isPytestConfig(input, namespacePackages))
		throw new Error("PYTEST_CONFIG_DENIED");
	const policy = structuredClone(input);
	const timeoutMs = policy.timeoutMs ?? 30_000;
	let calls = 0;
	let elapsed = 0;
	let busy = false;
	return async (
		targets: string[],
		signal?: AbortSignal,
		observe?: (evidence: PytestEvidence, result: PytestResult) => void,
		onProgress?: (phase: PytestPhase) => void,
	): Promise<PytestResult> => {
		const result: PytestResult = {
			status: "sandbox_error",
			targets: [],
			exitCode: null,
			passed: null,
			failed: null,
			output: "",
			truncated: false,
		};
		if (busy || calls >= MAX_PYTEST_RUNS || elapsed >= 90_000)
			return { ...result, output: "Test execution limit reached." };
		if (
			!Array.isArray(targets) ||
			targets.length < 1 ||
			targets.length > MAX_PYTEST_TARGETS ||
			!targets.every((target) => {
				const file = typeof target === "string" ? pytestTargetFile(target) : undefined;
				return file !== undefined && (policy.tests.includes(file) || policy.tests.includes(target));
			})
		)
			return {
				...result,
				status: "unsupported",
				output: "Only host-approved test files or functions are supported.",
			};
		result.targets = [...targets];
		calls++;
		busy = true;
		const started = performance.now();
		let files: ReadonlyMap<string, string> | undefined;
		const marker = `pi-pytest-${randomUUID()}:`;
		let completedPasses: number | undefined;
		let failures: number | undefined;
		let passesByTarget: Map<string, number> | undefined;
		let comparison: PytestEvidence["comparison"];
		let root: string | undefined;
		let id: string | undefined;
		const docker = (args: string[]) =>
			execFileSync("docker", args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 10_000,
				maxBuffer: 1024 * 1024,
				windowsHide: true,
			}).trim();
		const remove = () => {
			if (id) {
				docker(["rm", "-f", id]);
				id = undefined;
			}
		};
		try {
			if (signal?.aborted) throw new Error("PYTEST_CANCELLED");
			onProgress?.("snapshot");
			root = mkdtempSync(join(realpathSync(tmpdir()), "pi-pytest-"));
			const copy = join(root, "workspace");
			mkdirSync(copy, { mode: 0o755 });
			files = pytestFileVersions(config, policy, copy);
			result.status = "execution_error";
			// Image IDs are immutable; no tag resolution or implicit pulls at execution time.
			if (docker(["image", "inspect", policy.image, "--format", "{{.Id}}"]) !== policy.image)
				throw new Error("PYTEST_IMAGE_MISMATCH");
			const owner = config.containerOwner;
			if (owner !== undefined) assertSandboxContainerOwner(owner);
			id = docker([
				"create",
				"--name",
				`pi-pytest-${randomUUID()}`,
				"--pull",
				"never",
				...(owner === undefined ? [] : ["--label", SANDBOX_CONTAINER_OWNER_LABEL + "=" + owner]),
				"--log-driver",
				"none",
				"--network",
				"none",
				"--read-only",
				"--cap-drop",
				"ALL",
				"--security-opt",
				"no-new-privileges",
				"--pids-limit",
				"32",
				"--memory",
				"128m",
				"--memory-swap",
				"128m",
				"--cpus",
				"0.5",
				"--user",
				sandboxUser(),
				"--tmpfs",
				"/tmp:rw,noexec,nosuid,nodev,size=16m",
				"--mount",
				`type=bind,src=${copy},dst=/workspace,readonly`,
				"--workdir",
				"/workspace",
				"--env",
				"PYTEST_DISABLE_PLUGIN_AUTOLOAD=1",
				"--env",
				"PYTHONDONTWRITEBYTECODE=1",
				"--entrypoint",
				"python",
				policy.image,
				"-I",
				"-B",
				"-c",
				observedProgram(
					marker,
					result.targets.length,
					policy.candidateImport,
					detailedComparison,
					checkAssertions,
					generated,
					generated.length
						? policy.files
								.filter((p) => p.endsWith(".py") && !isPytestSupportFile(p, policy.tests))
								.map((p) => p.slice(0, -3).replaceAll("/", "."))
						: [],
					sourceOnly,
				),
				"--rootdir=/workspace",
				...(policy.candidateImport === "pytest"
					? ["-p", "pytester"]
					: namespacePackages
						? ["--import-mode=importlib", "-o", "consider_namespace_packages=true"]
						: []),
				...targets,
			]);
			if (!/^[a-f0-9]{64}$/u.test(id)) {
				id = undefined;
				throw new Error("PYTEST_CONTAINER_INVALID");
			}
			const info = JSON.parse(docker(["inspect", id]))[0];
			if (
				info.Image !== policy.image ||
				(owner !== undefined && info.Config.Labels?.[SANDBOX_CONTAINER_OWNER_LABEL] !== owner) ||
				info.Config.User !== sandboxUser() ||
				info.HostConfig.NetworkMode !== "none" ||
				!info.HostConfig.ReadonlyRootfs ||
				info.HostConfig.Privileged ||
				info.Mounts.length !== 1 ||
				info.Mounts[0].RW ||
				info.Mounts[0].Destination !== "/workspace" ||
				realpathSync(info.Mounts[0].Source) !== copy
			) {
				result.status = "sandbox_error";
				throw new Error("PYTEST_ISOLATION_MISMATCH");
			}
			onProgress?.("sandbox_ready");
			let tail = Buffer.alloc(0);
			let stdoutTail = Buffer.alloc(0);
			let count = 0;
			let stopped = false;
			let cleanupFailed = false;
			result.exitCode = await new Promise<number | null>((done) => {
				const child = spawn("docker", ["start", "-a", id!], {
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				child.once("spawn", () => onProgress?.("start_requested"));
				const stop = () => {
					stopped = true;
					try {
						remove();
					} catch {
						cleanupFailed = true;
					}
					child.kill();
				};
				const timer = setTimeout(stop, Math.min(timeoutMs, 90_000 - elapsed));
				const collect = (chunk: Buffer) => {
					count += chunk.length;
					tail = Buffer.concat([tail, chunk]).subarray(-49152);
				};
				child.stdout.on("data", (chunk: Buffer) => {
					stdoutTail = Buffer.concat([stdoutTail, chunk]).subarray(-36864);
					collect(chunk);
				});
				child.stderr.on("data", collect);
				signal?.addEventListener("abort", stop, { once: true });
				if (signal?.aborted) stop();
				child.once("error", () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", stop);
					done(null);
				});
				child.once("close", (code) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", stop);
					done(code);
				});
			});
			const report = new RegExp(
				`${marker}(\\d{1,9}(?:,\\d{1,9}){${result.targets.length + 2}}):([A-Za-z0-9+/=]{0,1368}):([A-Za-z0-9+/=]{0,32768})\\r?\\n$`,
			).exec(stdoutTail.toString("utf8"));
			if (report) {
				const counts = report[1]!.split(",").map(Number);
				completedPasses = counts[0];
				failures = counts[1];
				result.assertionFailuresOnly = counts[2] === 1;
				if (report[2]) result.diagnostic = Buffer.from(report[2], "base64").toString("utf8");
				if (report[3]) {
					const rows: unknown = JSON.parse(Buffer.from(report[3], "base64").toString("utf8"));
					if (
						Array.isArray(rows) &&
						rows.length <= 128 &&
						rows.every(
							(row) =>
								Array.isArray(row) &&
								row.length === (checkAssertions ? 3 : 2) &&
								(!checkAssertions || typeof row[2] === "boolean") &&
								typeof row[0] === "string" &&
								(row[1] === null || (typeof row[1] === "string" && /^(?:[0-9a-f]{64})?$/u.test(row[1]))),
						)
					) {
						const tests = rows.map((row) => row[0] as string).sort();
						const failedRows = rows.filter((row) => row[1] !== null);
						const support = [...files].filter(([path]) => isPytestSupportFile(path, policy.tests)).sort();
						const scope = createHash("sha256")
							.update(
								JSON.stringify([
									policy.image,
									namespacePackages,
									policy.candidateImport,
									timeoutMs,
									result.targets,
									support,
									...(checkAssertions ? ["assertions-v2", generated] : []),
								]),
							)
							.digest("hex");
						comparison = {
							complete: new Set(tests).size === tests.length && failedRows.length === failures,
							...(checkAssertions && {
								checkedSources: generated,
								assertionsChecked: true as const,
								assertionNodes: failedRows.filter((row) => row[1] && row[2]).map((row) => row[0] as string),
							}),
							scope,
							tests,
							failures: Object.fromEntries(failedRows.map((row) => [row[0], row[1]])),
						};
					}
				}
				passesByTarget = new Map(result.targets.map((target, i) => [target, counts[i + 3]!]));
				const start = tail.lastIndexOf(report[0]);
				const bytes = Buffer.byteLength(report[0]);
				if (start >= 0) tail = Buffer.concat([tail.subarray(0, start), tail.subarray(start + bytes)]);
				count -= bytes;
			}
			result.output = tail.subarray(-6000).toString("utf8");
			result.truncated = count > 6000;
			if (stopped) {
				result.status = cleanupFailed ? "sandbox_error" : signal?.aborted ? "execution_error" : "timeout";
			} else {
				const state = JSON.parse(docker(["inspect", id!, "--format", "{{json .State}}"]));
				if (state.Status !== "exited" || state.OOMKilled || state.Error || state.ExitCode !== result.exitCode)
					throw new Error("PYTEST_EXECUTION_FAILED");
				if (sourceOnly && result.exitCode === 0) {
					result.status = "skipped"; // No collection, no execution and never a verification receipt.
				} else if (result.exitCode === 0 && completedPasses !== undefined) {
					result.status = completedPasses > 0 ? "passed" : "skipped";
				} else if (result.exitCode === 1) {
					result.status = "failed";
				} else if (result.exitCode === 2 || result.exitCode === 5) {
					result.status = "unsupported";
				}
				// Diagnostics are untrusted pytest output, not security or authorization evidence.
				result.passed = completedPasses ?? null;
				result.failed = failures ?? null;
			}
		} catch {
			result.output = "Test environment unavailable or approved file/isolation checks failed.";
		} finally {
			try {
				remove();
			} catch {
				result.status = "sandbox_error";
				result.output = "Container cleanup failed.";
			}
			if (root) {
				try {
					rmSync(root, { recursive: true, force: true });
				} catch {
					result.status = "sandbox_error";
					result.output = "Snapshot cleanup failed.";
				}
			}
			elapsed += performance.now() - started;
			busy = false;
		}
		if (files && !sourceOnly)
			observe?.(
				{
					comparison: result.status === "failed" || result.status === "passed" ? comparison : undefined,
					remainingRuns: MAX_PYTEST_RUNS - calls,
					remainingMs: Math.max(0, Math.floor(90_000 - elapsed)),
					verificationMs: timeoutMs,
					passesByTarget,
					status: result.status,
					targets: result.targets,
					files,
					canRunAgain: calls < MAX_PYTEST_RUNS && elapsed < 90_000,
				},
				result,
			);
		while (Buffer.byteLength(JSON.stringify(result)) > 8192) {
			result.output = result.output.slice(Math.max(1, Math.ceil(result.output.length / 8)));
			result.truncated = true;
		}
		return result;
	};
}
