import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createProjectScope } from "../memory/project-scope.ts";
import { currentScopedTaskReader } from "../task-manager/reader.ts";
import { documentHash } from "./chunking.ts";
import { loadKnowledgeConfig } from "./config.ts";
import { KnowledgeDocumentError } from "./contracts.ts";
import { documentIdentity } from "./ingestion.ts";
import { openKnowledgeService } from "./open-service.ts";
import { errorCode, type KnowledgeService } from "./service.ts";
import type { DocumentDisclosure } from "./tools.ts";

const MAX_FILES = 8;
const descriptions: Record<string, string> = {
	"unsupported-format": "不支持此格式",
	"invalid-document": "文件损坏或不是有效的 UTF-8 文本",
	"empty-document": "未提取到正文",
	"ocr-required": "扫描文件需要先进行 OCR",
	"parser-unavailable": "请启动 Docker 并准备对应的 Docling 或 OCR 镜像",
	"limit-exceeded": "超过附件数量、大小或解析上限",
	"knowledge-disabled": "当前项目未授权使用 Knowledge",
};
function failure(error: unknown) {
	const code = errorCode(error);
	return descriptions[code] ?? code;
}
const overview =
	/附件|上传的|这(?:个|些|份|段)(?:文件|文档|代码|函数)|总结|概括|概述|\bsummari[sz]e\b|\boverview\b|\b(?:attached|uploaded)\b|\bthis (?:file|document|code)\b/iu;
export interface AttachmentContext {
	corpusId: string;
	service: () => KnowledgeService | undefined;
	references: DocumentDisclosure[];
}

export function registerChatAttachments(pi: ExtensionAPI, agentDir: string) {
	let active: { cwd: string; session: string; corpus: string; store: KnowledgeService } | undefined;
	let references: DocumentDisclosure[] = [];
	let generation = 0;
	function service(ctx: ExtensionContext) {
		return ctx.isProjectTrusted() && active?.cwd === ctx.cwd && active.session === ctx.sessionManager.getSessionId()
			? active.store
			: undefined;
	}
	async function open(ctx: ExtensionContext, create: boolean) {
		const existing = service(ctx);
		if (existing) return existing;
		const config = loadKnowledgeConfig({
			agentDir,
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
			defaultEnabled: true,
		});
		if (config.state !== "enabled") throw new KnowledgeDocumentError("knowledge-disabled");
		const session = ctx.sessionManager.getSessionId();
		const { projectId } = createProjectScope({ agentDir, cwd: ctx.cwd });
		const corpus = documentHash(JSON.stringify(["chat-attachments-v1", projectId, session]));
		const filename = join(
			agentDir,
			"pi-enhanced",
			"knowledge",
			"projects",
			projectId,
			"chats",
			corpus,
			"knowledge.sqlite3",
		);
		if (!create && !existsSync(filename)) return;
		const expected = generation;
		const store = await openKnowledgeService(corpus, filename, config);
		if (generation !== expected || ctx.sessionManager.getSessionId() !== session || !ctx.isProjectTrusted()) {
			await store.close();
			throw new KnowledgeDocumentError("knowledge-disabled");
		}
		active = { cwd: ctx.cwd, session, corpus, store };
		return store;
	}
	function list(ctx: ExtensionContext) {
		return (
			service(ctx)
				?.list(active!.corpus)
				.filter((row) => row.activeVersion && row.policy === "allow-external") ?? []
		);
	}
	async function close() {
		generation++;
		const old = active;
		active = undefined;
		references = [];
		await old?.store.close();
	}
	const reportTask = (ctx: ExtensionContext) => {
		const task = currentScopedTaskReader(pi.events, ctx)?.getActiveNow?.();
		ctx.ui.setStatus(
			"desktop-task",
			task
				? [
						task.goal + " · " + task.status,
						...task.steps.map((step) => step.status + " · " + step.title),
						"恢复点：" + (task.checkpointId ?? "尚未保存"),
					].join("\n")
				: "当前没有已绑定的任务计划",
		);
	};
	pi.on("agent_end", (_e, ctx) => reportTask(ctx));
	pi.on("session_shutdown", close);
	pi.on("session_start", close);
	pi.registerCommand("desktop-attachments", {
		description: "管理当前聊天的附件",
		handler: async (args, ctx) => {
			reportTask(ctx);
			const errors: string[] = [];
			const [operation] = args.split(" ", 1);
			let available = true;
			try {
				const store = await open(ctx, operation === "add");
				if (operation === "add" && store) {
					const paths: unknown = JSON.parse(args.slice(4));
					if (
						!Array.isArray(paths) ||
						!paths.length ||
						paths.length > MAX_FILES ||
						!paths.every((p): p is string => typeof p === "string" && isAbsolute(p) && p.length <= 2048)
					)
						throw new KnowledgeDocumentError("invalid-parameter");
					if (
						ctx.hasUI &&
						(await ctx.ui.confirm(
							"允许本会话使用附件？",
							`发送消息时，相关片段和来源会发给当前模型。所选文件：\n${paths.join("\n")}`,
						))
					) {
						for (const path of new Set(paths)) {
							try {
								if (service(ctx) !== store) throw new KnowledgeDocumentError("knowledge-disabled");
								const items = list(ctx);
								if (
									items.length >= MAX_FILES &&
									!items.some(
										(row) => row.id === documentIdentity(store.projectId, active!.corpus, realpathSync(path)),
									)
								)
									throw new KnowledgeDocumentError("limit-exceeded");
								await store.add(dirname(path), basename(path), active!.corpus, "allow-external");
							} catch (error) {
								errors.push(`${basename(path)}（${failure(error)}）`);
							}
						}
					}
				} else if (operation === "preview" && store) {
					const [doc, chunk, revision] = args.slice(8).split(" ");
					if (!list(ctx).some((row) => row.id === doc && row.activeVersion === Number(revision)))
						throw new KnowledgeDocumentError("document-not-found");
					const { match } = store.read(chunk, { audience: "agent", documentId: doc, corpusId: active!.corpus });
					const { pageNumber, lineStart, lineEnd, headingPath, content } = match.chunk;
					ctx.ui.setStatus(
						"desktop-source",
						JSON.stringify({
							session: ctx.sessionManager.getSessionId(),
							id: chunk,
							name: match.document.sourcePath.split(/[/\\\\]/u).at(-1),
							pageNumber,
							lineStart,
							lineEnd,
							headingPath,
							content,
						}),
					);
				} else if (operation === "remove" && store) {
					const id = args.slice(7);
					if (!list(ctx).some((row) => row.id === id)) throw new KnowledgeDocumentError("document-not-found");
					await store.remove(id);
					references = references.filter((ref) => ref.documentId !== id);
				} else if (operation !== "list") throw new KnowledgeDocumentError("invalid-parameter");
			} catch (error) {
				const reason = errorCode(error);
				if (reason === "knowledge-disabled") available = false;
				if (available || operation !== "list") errors.push(failure(error));
			}
			ctx.ui.setStatus(
				"desktop-attachments",
				JSON.stringify({
					session: ctx.sessionManager.getSessionId(),
					available,
					files: list(ctx).map((row) => ({ id: row.id, name: row.source })),
					errors,
				}),
			);
		},
	});
	pi.on("before_agent_start", async (event, ctx) => {
		references = [];
		if (event.messageType !== "user") return;
		const store = await open(ctx, false).catch(() => undefined);
		if (!store) return;
		const corpus = active!.corpus;
		const selected: DocumentDisclosure[] = [];
		for (const doc of list(ctx).slice(0, MAX_FILES)) {
			const scope = { audience: "agent" as const, corpusId: corpus, documentId: doc.id };
			const { hits } = await store.search(event.prompt.trim().slice(0, 500) || doc.source, scope, 2);
			// General requests such as "summarize these files" may have no matching words.
			const useOpening =
				overview.test(event.prompt) || event.prompt.toLowerCase().includes(doc.source.toLowerCase());
			const candidates = useOpening
				? [
						...new Map(
							[...store.overviewChunks(doc.id, corpus), ...hits].map((hit) => [hit.chunk.chunkId, hit]),
						).values(),
					]
				: hits;
			for (const hit of candidates)
				if (hit)
					selected.push({
						corpusId: corpus,
						documentId: doc.id,
						chunkId: hit.chunk.chunkId,
						revision: hit.chunk.documentVersion,
						accessPolicy: "allow-external",
					});
		}
		if (service(ctx) === store) references = selected;
	});
	return (ctx: ExtensionContext): AttachmentContext | undefined =>
		active && {
			corpusId: active.corpus,
			service: () => service(ctx),
			references,
		};
}
