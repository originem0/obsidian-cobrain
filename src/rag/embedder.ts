export class IndexRateLimitError extends Error {}

export interface Embedder {
  readonly cooldownUntil?: number;
  // 文档侧批量嵌入
  embedDocuments(texts: string[], valid?: () => boolean): Promise<number[][]>;
  // 查询侧嵌入
  embedQuery(text: string, valid?: () => boolean): Promise<number[]>;
}
