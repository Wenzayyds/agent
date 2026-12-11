import { createLocalEmbedding } from "../shared/embedding/e5.ts";
import type { KnowledgeConfig } from "./config.ts";
import { createLocalKnowledgeReranker } from "./reranker.ts";
import { KnowledgeService, type KnowledgeVectors } from "./service.ts";
import { KNOWLEDGE_COLLECTION, openDocumentIndex } from "./vector.ts";

export async function openKnowledgeService(projectId: string, filename: string, config: KnowledgeConfig) {
	let vectors: KnowledgeVectors | undefined;
	if (config.mode !== "lexical") {
		const local = createLocalEmbedding();
		vectors = {
			...local,
			collection: KNOWLEDGE_COLLECTION,
			index: openDocumentIndex(config.qdrantEndpoint, local.embedding.model),
		};
	}
	try {
		return new KnowledgeService({
			projectId,
			filename,
			mode: config.mode,
			vectors,
			background: true,
			reranker: config.rerank && config.mode === "hybrid" ? createLocalKnowledgeReranker() : undefined,
		});
	} catch (error) {
		await vectors?.close?.();
		throw error;
	}
}
