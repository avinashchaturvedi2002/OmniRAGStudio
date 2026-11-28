import type { SearchResult } from "../types/retireval.js";

export interface RerankOptions {
  geminiApiKey?: string | undefined;
  jinaApiKey?: string | undefined;
}

export interface Reranker {
  rerank(
    query: string,
    results: SearchResult[],
    options?: RerankOptions
  ): Promise<SearchResult[]>;
}