import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { AnswerEvidence } from "../../src/memory/answer-evidence.ts";
import { searchMemoryReferences } from "../../src/memory/reference-search.ts";
import { openMemoryService } from "../../src/memory/service.ts";

describe("Memory reference query fallback", () => {
	it.each([
		["Which algorithm signs the gateway token?", "The signing algorithm was reviewed yesterday.", false],
		["Which algorithm generates the gateway session key?", "The gateway derives keys using HKDF-SHA256.", true],
		["Which compression algorithm handles the archive?", "The archive is compressed with Snappy.", true],
		["Which algorithm signs the gateway token?", "The gateway rotates its key every nine days.", false],
		["Which algorithm signs the gateway token?", "The gateway uses Ed25519 to sign its tokens.", true],
		["导入记录保留多少天？", "导入记录按客户编号分成八个分区。", false],
		["导入记录保留多少天？", "导入记录保留两周。", true],
		["图片导出采用哪种压缩算法？", "每批最多导出 200 张图片。", false],
		["图片导出采用哪种压缩算法？", "导出图片使用无损压缩算法 WebP。", true],
		["Which weekday does the cleanup run?", "Cleanup runs on Saturdays.", true],
		["Which weekday does the cleanup run?", "Cleanup uses three workers.", false],
		["证书的到期日期是什么？", "证书将在 2028-05-01 失效。", true],
		["证书的到期日期是什么？", "测试包使用 QA 签名。", false],
		["日志保存在哪张表？", "日志写入 audit_events。", true],
		["Which character encoding does the importer use?", "Files must be UTF-16LE.", true],
		["How many seconds before retrying?", "Retry after 30 seconds.", true],
		["How many seconds before retrying?", "We keep audit logs for 30 days.", false],
		["图片下载的超时时间是多少秒？", "Timed-out downloads fall back to disk.", false],
		["图片下载的超时时间是多少秒？", "Downloads time out after 17 seconds.", true],
		["图片下载的超时时间是多少秒？", "Downloads fall back on timeout. Logs are kept for 17 days.", false],
		["报销金额超过多少美元需要人工审批？", "Two budget owners must approve an expense claim.", false],
		["报销金额超过多少美元需要人工审批？", "Expense claims above 750 dollars require manual review.", true],
		["文字稿保存多少年后会删除？", "Failed tasks are retried after ten minutes.", false],
		["文字稿保存多少年后会删除？", "Transcripts are retained for three years.", true],
		["审批需要几名负责人签字？", "差旅组有三名程序员。", false],
		["消息采用哪一种序列化格式？", "消息发布到 events 主题。", false],
		["消息采用哪一种序列化格式？", "Messages are serialized as Apache Avro.", true],
		["用哪个字段对采样进行分区？", "The ingester partitions samples by device_serial.", true],
		["用哪个字段对采样进行分区？", "分片会在星期二归档。", false],
		["发票按哪两个字段去重", "一个订单可以叠加两张优惠券。", false],
		["Which algorithm generates the key?", "The gateway derives it using the HKDF-SHA256 algorithm.", true],
		["Which algorithm generates the key?", "The gateway derives it using the current configuration.", false],
		["How many requests can run concurrently?", "Requests expire after 120 minutes.", false],
		["How many requests can run concurrently?", "Capacity is reviewed for safety.", false],
		["How many requests can run concurrently?", "Eleven concurrent requests.", true],
		["样本保存温度是多少？", "保存温度为十五摄氏度。", true],
		["How many requests can run concurrently?", "Up to 16 requests for 30 seconds.", true],
		["How many requests can run concurrently?", "最多允许三条并发请求。", true],
		["机柜的负载上限是多少？", "货架编号为 R12。", false],
		["Does the build run locally or on workers?", "The build runs on workers.", true],
		["Does the build run locally or on workers?", "The build runs every morning.", false],
		["采集器使用哪种编码？", "Samples are encoded using FLAC.", true],
		["采集器使用哪种编码？", "Samples go to the archive.", false],
	] as const)("checks the requested field in %s against %s", (query, content, supported) => {
		expect(new AnswerEvidence(query).supports(content)).toBe(supported);
	});

	it("requires a bucket name before treating a passage as evidence of the storage location", () => {
		const evidence = new AnswerEvidence("Which bucket stores the input files?");
		expect(evidence.statesRelationship("Bucket access requires administrator approval.")).toBe(false);
		expect(evidence.statesRelationship("Inputs are stored in the bucket named source-images.")).toBe(true);
	});
	it("refills lexical matches for the original question before the tool limit", async () => {
		const root = mkdtempSync(join(tmpdir(), "memory-query-"));
		const service = await openMemoryService(createProjectScope({cwd:root, agentDir:join(root,"agent")}));
		try {
			const query = "Which algorithm signs gatewayKey tokens?";
			const contents = ["gatewayKey signs tokens using Ed25519.", "gatewayKey rotates every nine days."];
			for (const [i, content] of contents.entries()) {
				const ref = i + ".txt";
				writeFileSync(join(root, ref), content);
				const draft = await service.saveCandidate({kind:"fact", content, source:{type:"file",ref}});
				await service.verifyFileFact(draft.id,{relativePath:ref,exactExcerpt:content},draft.revision);
			}
			const search = (text: string) => service.search({text, originalQuestion:query, automatic:true, statuses:["verified"], order:"recent", limit:1});
			const result = await searchMemoryReferences(query, search);
			expect(result.records.map(row=>row.content)).toEqual([contents[0]]);
		} finally {await service.close(); rmSync(root, {recursive:true,force:true});}
	});

	it("reproduces long-query FTS misses and retries a code identifier without exposing candidates", async () => {
		const root = mkdtempSync(join(tmpdir(), "memory-query-"));
		const service = await openMemoryService(createProjectScope({ cwd: root, agentDir: join(root, "agent") }));
		try {
			const candidate = await service.saveCandidate({ kind: "experience", content: "normalizeKey must trim and lowercase", source: { type: "test", ref: "offline fixture" } });
			const query = "修复 normalizeKey 保留公开 API，不修改测试。任务计划 ID 为 abcdef。";
			const search = (text: string) => service.search({ text, statuses: ["verified"] });
			expect((await searchMemoryReferences(query, search)).records).toEqual([]);
			writeFileSync(join(root, "proof.txt"), candidate.content);
			await service.verifyFileFact(candidate.id, { relativePath: "proof.txt", exactExcerpt: candidate.content }, candidate.revision);
			expect(await search(query)).toEqual([]);
			const result = await searchMemoryReferences(query, search);
			expect(result.strategy).toBe("code-identifier");
			expect(result.queries).toEqual([query, "normalizeKey"]);
			expect(result.records.map((record) => record.id)).toEqual([candidate.id]);
			await service.archive(candidate.id, result.records[0]!.revision);
			expect((await searchMemoryReferences(query, search)).records).toEqual([]);
		} finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
	});

	it("retries short phrases only when enabled and leaves caller filters intact", async () => {
		const root = mkdtempSync(join(tmpdir(), "memory-query-"));
		const service = await openMemoryService(createProjectScope({ cwd: root, agentDir: join(root, "agent") }));
		try {
			const candidate = await service.saveCandidate({
				kind: "fact", type: "semantic", content: "Export contract version uses UTC",
				source: { type: "test", ref: "offline fixture" },
			});
			const query = "find verified project Export contract version";
			const search = (text: string) => service.search({ text, statuses: ["verified"], types: ["semantic"] });
			expect((await searchMemoryReferences(query, search, true)).records).toEqual([]);
			writeFileSync(join(root, "proof.txt"), candidate.content);
			await service.verifyFileFact(candidate.id, { relativePath: "proof.txt", exactExcerpt: candidate.content }, candidate.revision);
			expect((await searchMemoryReferences(query, search)).records).toEqual([]);
			const result = await searchMemoryReferences(query, search, true);
			expect(result.strategy).toBe("phrase");
			expect(result.queries).toEqual([query, "Export contract version"]);
			expect(result.records.map(({ id }) => id)).toEqual([candidate.id]);
			const wrongType = (text: string) => service.search({ text, statuses: ["verified"], types: ["working"] });
			expect((await searchMemoryReferences(query, wrongType, true)).records).toEqual([]);
			await service.archive(candidate.id, result.records[0]!.revision);
			expect((await searchMemoryReferences(query, search, true)).records).toEqual([]);
		} finally {
			await service.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
