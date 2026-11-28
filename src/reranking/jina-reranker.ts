import type { SearchResult } from "../types/retireval.js";
import type { Reranker, RerankOptions } from "./reranker.js";

interface JinaRerankResultItem {
  index: number;
  relevance_score: number;
}

interface JinaRerankResponse {
  results: JinaRerankResultItem[];
}

const JINA_RERANK_URL = "https://api.jina.ai/v1/rerank";

/**
 * Reranker backed by the Jina AI Rerank API (`jina-reranker-v3.5`).
 */
export class JinaReranker implements Reranker {
  private readonly defaultApiKey: string | undefined;
  private readonly model: string;
  private readonly topN: number;

  constructor(
    apiKey: string | undefined = process.env.JINA_API_KEY,
    model: string = process.env.JINA_RERANK_MODEL || "jina-reranker-v3.5",
    topN: number = Number(process.env.JINA_RERANK_TOP_N || 5)
  ) {
    this.defaultApiKey = apiKey?.trim() || undefined;
    this.model = model;
    this.topN = Number.isFinite(topN) && topN > 0 ? Math.floor(topN) : 5;
  }

  async rerank(
    query: string,
    results: SearchResult[],
    options?: RerankOptions
  ): Promise<SearchResult[]> {
    if (results.length === 0) {
      return [];
    }

    const apiKey = options?.jinaApiKey?.trim() || this.defaultApiKey;
    if (!apiKey) {
      throw new Error("JINA_API_KEY is required when RERANKER_PROVIDER=jina");
    }

    const response = await fetch(JINA_RERANK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        query,
        top_n: Math.min(this.topN, results.length),
        documents: results.map((result) => result.content),
        return_documents: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `Jina rerank request failed (${response.status}): ${errorBody}`
      );
    }

    const data = (await response.json()) as JinaRerankResponse;
    if (!Array.isArray(data.results)) {
      throw new Error("Jina rerank API returned invalid results payload");
    }

    return data.results.map((reranked) => {
      const originalResult = results[reranked.index];
      if (!originalResult) {
        throw new Error(
          `Jina reranker returned invalid index: ${reranked.index}`
        );
      }

      return {
        ...originalResult,
        rerankScore: reranked.relevance_score,
      };
    });
  }
}
