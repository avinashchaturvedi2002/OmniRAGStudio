import type { EmbeddingProvider } from "./embedding-provider.js";

interface JinaEmbeddingDataItem {
  index: number;
  embedding: number[];
}

interface JinaEmbeddingResponse {
  data: JinaEmbeddingDataItem[];
}

const JINA_EMBEDDINGS_URL = "https://api.jina.ai/v1/embeddings";

/**
 * Embedding provider backed by the Jina AI Embeddings API (`jina-embeddings-v5-omni-small`).
 */
export class JinaEmbeddingProvider implements EmbeddingProvider {
  private readonly apiKey: string;
  private readonly defaultModel: string;

  constructor(
    apiKey: string | undefined = process.env.JINA_API_KEY,
    defaultModel: string = process.env.JINA_EMBEDDING_MODEL || "jina-embeddings-v5-omni-small"
  ) {
    if (!apiKey || !apiKey.trim()) {
      throw new Error("JINA_API_KEY is required when EMBEDDING_PROVIDER=jina");
    }
    this.apiKey = apiKey.trim();
    this.defaultModel = defaultModel;
  }

  async embed(text: string, model?: string): Promise<number[]> {
    const embeddings = await this.embedBatch([text], model);
    if (embeddings[0] === undefined) {
      throw new Error("Jina embeddings API returned no embedding");
    }
    return embeddings[0];
  }

  async embedBatch(texts: string[], model?: string): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    return this.requestEmbeddings(texts, "retrieval.passage", model);
  }

  async embedQuery(query: string, model?: string): Promise<number[]> {
    const embeddings = await this.requestEmbeddings([query], "retrieval.query", model);
    if (embeddings[0] === undefined) {
      throw new Error("Jina embeddings API returned no query embedding");
    }
    return embeddings[0];
  }

  private async requestEmbeddings(
    texts: string[],
    task: "retrieval.query" | "retrieval.passage",
    model?: string
  ): Promise<number[][]> {
    const resolvedModel =
      !model || model === "nano-em1" ? this.defaultModel : model;

    const response = await fetch(JINA_EMBEDDINGS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: resolvedModel,
        task,
        normalized: true,
        input: texts.map((text) => ({ text })),
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `Jina embeddings request failed (${response.status}): ${errorBody}`
      );
    }

    const data = (await response.json()) as JinaEmbeddingResponse;
    if (!Array.isArray(data.data) || data.data.length !== texts.length) {
      throw new Error(
        `Jina embeddings API returned ${data.data?.length ?? 0} embeddings for ${texts.length} inputs`
      );
    }

    return data.data
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
  }
}
