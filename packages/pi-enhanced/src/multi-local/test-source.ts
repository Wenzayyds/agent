import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { sandboxUser } from "../sandbox/broker.ts";
import { isPytestConfig, MAX_PYTEST_TARGETS, type PytestConfig } from "../sandbox/pytest.ts";
import { allowedPath, readSnapshotFile } from "../sandbox/snapshot-file.ts";

/** Initial authority may have source files but no targets yet. The executor still requires a complete policy. */
export function isMultiAgentPytestPolicy(raw: unknown): raw is PytestConfig {
	if (isPytestConfig(raw)) return true;
	if (
		!raw ||
		typeof raw !== "object" ||
		!("tests" in raw) ||
		!Array.isArray(raw.tests) ||
		raw.tests.length ||
		!("files" in raw) ||
		!Array.isArray(raw.files)
	)
		return false;
	const module = raw.files.find(file => typeof file === "string" && file.endsWith(".py"));
	return !!module && isPytestConfig({ ...raw, tests: [module] });
}

export type TestSourceMode = "provided" | "existing" | "generated" | "auto";
export interface TestSourcePlan {
	mode: TestSourceMode;
	targets: string[];
	documents: string[];
	configFile?: string;
	generation: "none" | "required" | "assess-coverage";
}
interface Rules {
	testpaths?: string[];
	python_files?: string[];
	norecursedirs?: string[];
}

// Only data reaches the parser. No repository directory or project plugin is loaded.
const parseConfig = `import configparser, json, shlex, signal, sys
if hasattr(signal, "alarm"):
    signal.alarm(8)
configs = json.load(sys.stdin)
for name, text in configs:
    if name == "pyproject.toml":
        try:
            import tomllib
        except ModuleNotFoundError:
            import tomli as tomllib
        config = tomllib.loads(text).get("tool", {}).get("pytest", {})
        if set(config) - {"ini_options"}:
            raise ValueError("unhandled pytest table")
        values = config.get("ini_options")
    else:
        parser = configparser.RawConfigParser(inline_comment_prefixes=("#", ";"))
        parser.read_string(text)
        section = "tool:pytest" if name == "setup.cfg" else "pytest"
        values = parser[section] if parser.has_section(section) else None
    if values is None and name != "pytest.ini":
        continue
    values = dict(values or {})
    if set(values) - {"testpaths", "python_files", "norecursedirs", "markers", "minversion"}:
        raise ValueError("unsupported pytest configuration")
    if "minversion" in values:
        from importlib.metadata import version
        from packaging.version import Version
        if Version(version("pytest")) < Version(str(values["minversion"])):
            raise ValueError("pytest version below project minimum")
    result = {}
    for key in ("testpaths", "python_files", "norecursedirs"):
        if key in values:
            value = values[key]
            result[key] = shlex.split(value) if isinstance(value, str) else value
            if not isinstance(result[key], list) or not all(isinstance(x,str) for x in result[key]):
                raise ValueError("malformed pytest configuration")
    print(json.dumps([name, result]))
    break
else:
    print("[null,{}]")`;

function projectRules(root: string, files: readonly string[], image: string): [string | null, Rules] {
	const configs = ["pytest.ini", "pyproject.toml", "setup.cfg"].filter((name) => files.includes(name));
	if (!configs.length) return [null, {}];
	if (!/^sha256:[0-9a-f]{64}$/u.test(image)) throw Error("MA4_IMAGE_INVALID");
	const input = configs.map((name) => [name, readSnapshotFile(root, name).toString("utf8")]);
	if (Buffer.byteLength(JSON.stringify(input)) > 128 * 1024) throw Error("MA4_CONFIG_TOO_LARGE");
	try {
		const output = execFileSync(
			"docker",
			[
				"run",
				"--rm",
				"--pull",
				"never",
				"-i",
				"--network",
				"none",
				"--read-only",
				"--user",
				sandboxUser(),
				"--cap-drop",
				"ALL",
				"--security-opt",
				"no-new-privileges",
				"--pids-limit",
				"16",
				"--cpus",
				"0.5",
				"--memory",
				"128m",
				"--memory-swap",
				"128m",
				"--entrypoint",
				"python",
				image,
				"-I",
				"-B",
				"-c",
				parseConfig,
			],
			{
				input: JSON.stringify(input),
				encoding: "utf8",
				timeout: 15_000,
				maxBuffer: 128 * 1024,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		return JSON.parse(output) as [string | null, Rules];
	} catch {
		throw Error("MA4_DISCOVERY_CONFIG_UNAVAILABLE_OR_UNSUPPORTED");
	}
}

function validateProvided(
	workspace: string,
	policy: Pick<PytestConfig, "files" | "tests">,
	targets: readonly string[],
) {
	if (!targets.length || targets.length > MAX_PYTEST_TARGETS) throw Error("MA4_PROVIDED_TARGET_INVALID");
	for (const target of targets) {
		const [file, ...nodes] = target.split("::");
		if (
			!file?.endsWith(".py") ||
			!policy.files.includes(file) ||
			nodes.length > 2 ||
			nodes.some((node) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(node)) ||
			!(policy.tests.includes(file) || policy.tests.includes(target))
		)
			throw Error("MA4_PROVIDED_TARGET_INVALID");
		readSnapshotFile(workspace, file);
	}
}

export function discoverTestSource(
	workspace: string,
	policy: Pick<PytestConfig, "image" | "files" | "tests">,
	mode: TestSourceMode = "provided",
	provided?: readonly string[],
): TestSourcePlan {
	const documents = policy.files
		.filter(
			(file) => allowedPath(file) && /(?:^|\/)(?:README|TESTING|CONTRIBUTING)(?:\.md|\.rst|\.txt)?$/iu.test(file),
		)
		.sort();
	if (mode === "provided") {
		const requested = provided ?? policy.tests;
		validateProvided(workspace, policy, requested);
		const all = [...new Set([...requested, ...policy.tests])];
		const targets = all.filter((target) => !all.some((other) => other !== target && target.startsWith(other + "::")));
		validateProvided(workspace, policy, targets);
		return { mode, documents, targets, generation: "none" };
	}
	if (mode !== "generated" && mode !== "existing" && mode !== "auto") throw Error("MA4_SOURCE_INVALID");
	const [configFile, rules] = projectRules(workspace, policy.files, policy.image);
	const patterns = rules.python_files ?? ["test_*.py", "*_test.py"];
	const excludes = rules.norecursedirs ?? [
		"*.egg",
		".*",
		"_darcs",
		"build",
		"CVS",
		"dist",
		"node_modules",
		"venv",
		"{arch}",
	];
	const discovered = policy.files
		.filter((file) => {
			if (!allowedPath(file) || !file.endsWith(".py")) return false;
			const parts = file.split("/");
			const base = parts.pop()!;
			if (parts.some((dir) => excludes.some((rule) => posix.matchesGlob(dir, rule)))) return false;
			const paths = rules.testpaths;
			if (
				paths?.length &&
				!paths.some((path) => {
					const rule = path.replace(/^\.\//u, "").replace(/\/$/u, "");
					return (
						rule === "." ||
						posix.matchesGlob(file, rule) ||
						parts.some((_, i) => posix.matchesGlob(parts.slice(0, i + 1).join("/"), rule))
					);
				})
			)
				return false;
			return patterns.some((pattern) => posix.matchesGlob(base, pattern));
		})
		.sort();
	const targets = [...discovered];
	if (policy.tests.length) {
		validateProvided(workspace, policy, policy.tests);
		for (const target of policy.tests) {
			if (!discovered.includes(target.split("::")[0]!) && !targets.includes(target)) targets.push(target);
		}
		targets.sort();
	}
	if (targets.length > MAX_PYTEST_TARGETS) throw Error("MA4_TARGET_LIMIT");
	if (!targets.length && mode === "existing") throw Error("MA4_VALIDATION_MISSING");
	for (const file of discovered) readSnapshotFile(workspace, file);
	return {
		mode,
		documents,
		targets,
		...(configFile && { configFile }),
		generation:
			mode === "existing" ? "none" : mode === "generated" || !targets.length ? "required" : "assess-coverage",
	};
}
