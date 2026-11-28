export interface EmbeddingProvider {
  embed(text: string, model?: string, apiKeyOverride?: string): Promise<number[]>;
  embedBatch(texts: string[], model?: string, apiKeyOverride?: string): Promise<number[][]>;
  embedQuery?(query: string, apiKeyOverride?: string): Promise<number[]>;
}
