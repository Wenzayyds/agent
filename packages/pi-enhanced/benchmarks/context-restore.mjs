import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { resolve, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

// Run one cell per Node process with --expose-gc --max-old-space-size=1536.
// Arguments: implementation root, shared fixture directory, entries, tool result %, branches, target bytes.
// Example: node --expose-gc --max-old-space-size=1536 packages/pi-enhanced/benchmarks/context-restore.mjs . .artifacts/restore-fixture 10000 30 4 65536
// Each timing sample checks the returned range, text and proof digest. The caller supplies active task access.
// CTX_RESTORE_COLD=1 isolates seven reopen and first-read samples; CTX_RESTORE_PROFILE=1 traces one call per scenario.
// Probe times include nested calls. Only use uninstrumented samples for latency comparisons.
const [implementation, directory, ...dimensions] = process.argv.slice(2);
const [count, percent, branchCount, bytes] = dimensions.map(Number);
assert([1000, 10000, 100000].includes(count) && [10, 30].includes(percent));
assert([1, 4].includes(branchCount) && [128, 4096, 65536].includes(bytes));
mkdirSync(directory, { recursive: true });
const root = realpathSync.native(directory);
assert.equal(typeof global.gc, "function", "Start Node with --expose-gc for retained heap measurements");
const phaseMetrics = {};
if (process.env.CTX_RESTORE_PROFILE === "1") {
	const { registerHooks, stripTypeScriptTypes } = await import("node:module");
	const { parseAst } = await import("rolldown/parseAst");
	const targets = new Set([
		"storedResults",
		"restoreContextPage",
		"independentContextResults",
		"inspectHistory",
		"inspectSourceHistory",
		"independentMemoryResults",
		"sourceDigest",
		"resultText",
		"redactMemoryOutput",
		"currentKnowledgePageText",
		"renderMemoryToolResult",
		"getBranch",
		"getEntries",
		"getEntry",
		"getToolResultEntryIds",
		"getHistoryState",
		"getEntryAt",
		"currentResultText",
		"referenceIndex",
		"referenceFor",
		"independent",
		"refresh",
	]);
	globalThis.recordRestorePhase = (name, start, argument) => {
		if (!globalThis.traceRestorePhase) return;
		const phase = (phaseMetrics[name] ??= { calls: 0, ms: 0, inputCharacters: 0 });
		phase.calls++;
		phase.ms += performance.now() - start;
		if (typeof argument === "string") phase.inputCharacters += argument.length;
	};
	registerHooks({
		load(url, context, next) {
			const result = next(url, context);
			if (
				!url.startsWith("file:") ||
				!url.endsWith(".ts") ||
				!/(?:\/src\/(?:context|knowledge|memory)\/|\/core\/session-manager\.ts$)/u.test(url)
			)
				return result;
			const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString();
			const ast = parseAst(stripTypeScriptTypes(source));
			const edits = [];
			function visit(node) {
				if (node.type === "FunctionDeclaration" || node.type === "MethodDefinition") {
					const name = node.id?.name ?? node.key?.name;
					const body = node.value?.body ?? node.body;
					if (targets.has(name) && body) {
						const key = JSON.stringify(url.split("/").pop() + "#" + name);
						edits.push(
							[body.start + 1, "const __ctxBenchStart=performance.now();try{"],
							[body.end - 1, ` }finally{globalThis.recordRestorePhase(${key},__ctxBenchStart,arguments[0]);} `],
						);
					}
				}
				for (const child of Object.values(node)) {
					if (Array.isArray(child)) {
						for (const member of child) if (member?.type) visit(member);
					} else if (child?.type) visit(child);
				}
			}
			visit(ast);
			let code = source;
			for (const [position, value] of edits.sort((a, b) => b[0] - a[0]))
				code = code.slice(0, position) + value + code.slice(position);
			return { ...result, source: code };
		},
	});
}
const moduleAt = (file) => import(pathToFileURL(resolve(implementation, file)));
const { SessionManager } = await moduleAt("packages/coding-agent/src/core/session-manager.ts");
const { restoreContextPage, contextOrigin, CONTEXT_ORIGIN } = await moduleAt(
	"packages/pi-enhanced/src/context/offload.ts",
);
const { sourceDigest } = await moduleAt("packages/pi-enhanced/src/memory/disclosure.ts");
const task = "benchmark-task";
const sessionId = "2aab0282-b8e4-4e0c-a25c-9251644a3020";
const epoch = 1700000000000;
const timestamp = new Date(epoch).toISOString();
const sessionFile = join(root, "restore-bench-" + randomUUID() + ".jsonl");
const fixtureHash = createHash("sha256");
const fd = openSync(sessionFile, "wx");
process.on("exit", () => unlinkSync(sessionFile));
function line(value) {
	const data = JSON.stringify(value) + "\n";
	fixtureHash.update(data);
	writeSync(fd, data);
}
line({ type: "session", version: 3, id: sessionId, cwd: root, timestamp });
let sequence = 0;
let parentId = null;
const pages = [];
function append(fields) {
	const id = (++sequence).toString(16).padStart(8, "0");
	line({ id, parentId, timestamp, ...fields });
	parentId = id;
	return id;
}
const fork = append({ type: "message", message: { role: "user", content: "shared root", timestamp: epoch } });
for (let branch = 0; branch < branchCount; branch++) {
	parentId = fork;
	for (let block = 0; block < count / branchCount / 10; block++) {
		for (let pair = 0; pair < percent / 10; pair++) {
			const toolCallId = "read-" + sequence;
			// Bound disk and hash work. One measured long body per branch, background bodies 128 bytes.
			const text = ("branch-" + branch + "-call-" + sequence + "-").padEnd(
				block === 0 && pair === 0 ? bytes : 128,
				"x",
			);
			const content = [{ type: "text", text }];
			append({
				type: "message",
				message: {
					role: "assistant",
					timestamp: epoch + sequence,
					requestProvenance: { knowledge: [], memoryContext: [] },
					content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: "fixture.txt" } }],
				},
			});
			const origin = contextOrigin(content, 64, task, toolCallId, "read");
			append({ type: "custom", customType: CONTEXT_ORIGIN, data: origin });
			const entryId = append({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId,
					toolName: "read",
					content,
					isError: false,
					timestamp: epoch + sequence,
				},
			});
			if (block === 0 && pair === 0)
				pages.push({
					text,
					reference: "v1:" + sourceDigest(JSON.stringify([root, sessionId, task, entryId, origin.digest])),
				});
		}
		for (let filler = (3 * percent) / 10; filler < (branch === 0 && block === 0 ? 9 : 10); filler++)
			append({ type: "message", message: { role: "user", content: "fixture", timestamp: epoch + sequence } });
	}
}
closeSync(fd);
assert.equal(sequence, count);
const measurements = [];
const open = () => SessionManager.open(sessionFile);
function sample(label, cb, repetitions = 1) {
	const times = [];
	for (let i = 0; i < repetitions; i++) {
		const start = performance.now();
		cb();
		times.push(performance.now() - start);
	}
	const sorted = [...times].sort((a, b) => a - b);
	measurements.push({
		label,
		ms: times,
		p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
		p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
	});
}
global.gc();
const initialHeap = process.memoryUsage().heapUsed;
let manager;
sample("open", () => {
	manager = open();
});
const ctx = {
	cwd: root,
	isProjectTrusted: () => true,
	get sessionManager() {
		return manager;
	},
};
const target = pages.at(-1);
const activeAccess = { task: { taskId: task } };
function hit(offset = 0) {
	const page = restoreContextPage(ctx, task, target.reference, offset, 64, activeAccess);
	assert.equal(page.text, target.text.slice(offset, offset + 64));
	assert.equal(page.proof.digest, sourceDigest(page.text));
	return page.nextOffset;
}
function reject(reference, access = activeAccess) {
	assert.throws(() => restoreContextPage(ctx, task, reference, 0, 64, access), /unavailable/);
}
if (process.env.CTX_RESTORE_COLD === "1") {
	global.gc();
	const sessionHeap = process.memoryUsage().heapUsed;
	hit();
	global.gc();
	const additionalHeap = process.memoryUsage().heapUsed - sessionHeap;
	const coldLatencies = [],
		openLatencies = [];
	for (let i = 0; i < 7; i++) {
		manager = undefined;
		global.gc();
		let start = performance.now();
		manager = open();
		openLatencies.push(performance.now() - start);
		start = performance.now();
		hit();
		coldLatencies.push(performance.now() - start);
	}
	console.log(
		JSON.stringify({
			count,
			percent,
			branchCount,
			bytes,
			fixtureDigest: fixtureHash.digest("hex"),
			sessionHeap,
			additionalHeap,
			openLatencies,
			coldLatencies,
		}),
	);
	process.exit(0);
}
if (process.env.CTX_RESTORE_PROFILE === "1") {
	const snapshots = [];
	for (const scenario of ["cold", "warm", "miss", "revoked", ...(branchCount > 1 ? ["sibling"] : [])]) {
		for (const key of Object.keys(phaseMetrics)) delete phaseMetrics[key];
		globalThis.traceRestorePhase = true;
		if (scenario === "miss") reject("v1:" + "0".repeat(64));
		else if (scenario === "revoked") reject(target.reference, { task: { taskId: "revoked" } });
		else if (scenario === "sibling") reject(pages[0].reference);
		else
			assert.equal(
				restoreContextPage(ctx, task, target.reference, 0, 64, activeAccess).text,
				target.text.slice(0, 64),
			);
		globalThis.traceRestorePhase = false;
		assert(Object.keys(phaseMetrics).length > 0);
		snapshots.push({ scenario, phases: structuredClone(phaseMetrics) });
	}
	console.log(
		JSON.stringify({ count, percent, branchCount, bytes, fixtureDigest: fixtureHash.digest("hex"), snapshots }),
	);
	process.exit(0);
}
sample("cold", () => hit());
sample("warm", () => hit(), 15);
sample("second-page", () => hit(64), 5);
for (const length of [10, 100]) {
	if (target.text.length < length * 64) continue;
	sample(
		"consecutive-pages-" + length,
		() => {
			let offset = 0;
			for (let i = 0; i < length; i++) {
				assert.notEqual(offset, null);
				offset = hit(offset);
			}
		},
		3,
	);
}
sample("missing", () => reject("v1:" + "0".repeat(64)), 5);
sample("task-access-revoked", () => reject(target.reference, { task: { taskId: "revoked" } }), 5);
if (branchCount > 1) sample("sibling-denied", () => reject(pages[0].reference), 5);
global.gc();
const retainedHeap = process.memoryUsage().heapUsed - initialHeap;
sample(
	"incremental",
	() => {
		manager.appendCustomEntry("benchmark-append", {});
		hit();
	},
	5,
);
manager = undefined;
global.gc();
sample(
	"reopen-and-read",
	() => {
		manager = open();
		hit();
	},
	5,
);
const queries = {};
for (const name of [
	"getBranch",
	"getEntries",
	"getEntry",
	"getToolResultEntryIds",
	"getHistoryState",
	"getEntryAt",
	"getHeader",
	"getSessionId",
	"getCwd",
]) {
	const original = manager[name];
	if (typeof original !== "function") continue;
	queries[name] = { calls: 0, entriesReturned: 0, ms: 0 };
	manager[name] = function (...args) {
		const start = performance.now();
		const value = original.apply(this, args);
		const metric = queries[name];
		metric.calls++;
		metric.ms += performance.now() - start;
		metric.entriesReturned += Array.isArray(value) ? value.length : value == null ? 0 : 1;
		return value;
	};
}
hit();
console.log(
	JSON.stringify({
		fixtureVersion: 2,
		seed: 1700000000000,
		sampleMethod: "nearest rank; ordered raw wall milliseconds",
		count,
		percent,
		branchCount,
		bytes,
		queries,
		fixtureDigest: fixtureHash.digest("hex"),
		initialHeap,
		retainedHeap,
		peakRssKiB: process.resourceUsage().maxRSS,
		measurements,
	}),
);
