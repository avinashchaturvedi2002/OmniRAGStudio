import type { EmbeddingProvider } from "../embeddings/embedding-provider.js";
import { ChunkRepository } from "../db/chunk-repository.js";
import type { Reranker } from "../reranking/reranker.js";
import { AnswerGenerator } from "../llm/answer-generator.js";

import type { ProjectExecutionContext } from "../projects/byok-context.js";

export interface RagSource {
  source: string;
  headingPath: string[];
  content: string;
}

export interface RagResponse {
  answer: string;
  sources: RagSource[];
  retrievedCount: number;
  relevantCount: number;
}

export class RagService {
  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly repository: ChunkRepository,
    private readonly reranker: Reranker,
    private readonly answerGenerator: AnswerGenerator,
    private readonly topK = 20
  ) {}

  async answer(
    query: string,
    knowledgeBaseId?: string,
    projectId?: string,
    customSystemPrompt?: string,
    context?: ProjectExecutionContext
  ): Promise<RagResponse> {
    if (!query.trim()) {
      throw new Error("Query cannot be empty");
    }

    const activeRepo = context?.chunkRepository ?? this.repository;

    // 1. Embed the user's query
    const queryEmbedding = this.provider.embedQuery
      ? await this.provider.embedQuery(query, context?.jinaApiKey)
      : await this.provider.embed(query, undefined, context?.jinaApiKey);

    // 2. Retrieve candidate chunks with strict tenant isolation (projectId)
    const candidates = await activeRepo.search(
      queryEmbedding,
      this.topK,
      knowledgeBaseId,
      query,
      projectId
    );

    if (candidates.length === 0) {
      return {
        answer: "I couldn't find any relevant information in the knowledge base for your query.",
        sources: [],
        retrievedCount: 0,
        relevantCount: 0,
      };
    }

    // 3. Filter / rerank candidate chunks
    const relevantChunks = await this.reranker.rerank(query, candidates, {
      geminiApiKey: context?.geminiApiKey,
      jinaApiKey: context?.jinaApiKey,
    });

    // 4. Generate domain-tailored answer using retained chunks
    const chunksForAnswer =
      relevantChunks.length > 0 ? relevantChunks : candidates.slice(0, 5);
    const answer = await this.answerGenerator.generate(
      query,
      chunksForAnswer,
      customSystemPrompt,
      context?.geminiApiKey
    );

    // 5. Return answer with citations
    return {
      answer,
      sources: chunksForAnswer.map((chunk) => ({
        source: chunk.metadata.source,
        headingPath: chunk.metadata.headingPath,
        content: chunk.content,
      })),
      retrievedCount: candidates.length,
      relevantCount: chunksForAnswer.length,
    };
  }
}
