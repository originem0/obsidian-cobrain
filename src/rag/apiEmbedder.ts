import { requestUrl } from "obsidian";
import { withTimeout } from "../util/withTimeout";
import type { Embedder } from "./embedder";
import type { CobrainSettings } from "../settings";

// 嵌入超时 60s。requestUrl 不可中止，超时仅解锁 UI。
const EMBED_TIMEOUT_MS = 60_000;

// L2 归一化：向量库用点积当 cosine（topK 约定向量已归一化），故这里统一归一化。
function normalize(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  return v.map(x => x / n);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => window.setTimeout(r, ms));
}

export function parseEmbeddingResponse(json: unknown, expectedCount: number): number[][] {
  if (!json || typeof json !== "object" || !("data" in json) || !Array.isArray(json.data)) {
    throw new Error("嵌入 API 返回格式异常：缺少 data 数组");
  }
  const data: unknown[] = json.data;
  if (data.length !== expectedCount) {
    throw new Error(`嵌入 API 返回数量不匹配：请求 ${expectedCount}，返回 ${data.length}`);
  }
  // 先抽出每项 embedding，并记录是否带数字 index。
  // OpenAI 规范每项带 index，但不少「兼容」端点(LM Studio / 部分自建 shim)按数组顺序返回、不带 index。
  // 策略：全带 index → 按 index 排序；全不带 → 按数组顺序；半带半不带 → 无法可靠对齐，报错。
  const items: Array<{ embedding: number[]; index: number | null }> = [];
  let withIndex = 0;
  for (const item of data) {
    if (!item || typeof item !== "object" || !("embedding" in item) || !Array.isArray(item.embedding)) {
      throw new Error("嵌入 API 返回格式异常：data 项缺少 embedding");
    }
    const embedding: unknown[] = item.embedding;
    if (!embedding.length || embedding.some(v => typeof v !== "number" || !Number.isFinite(v))) {
      throw new Error("嵌入 API 返回向量包含非有限数值");
    }
    const rawIndex = (item as Record<string, unknown>).index;
    const index = typeof rawIndex === "number" ? rawIndex : null;
    if (index !== null) withIndex++;
    items.push({ embedding: embedding as number[], index });
  }
  if (withIndex !== 0 && withIndex !== items.length) {
    throw new Error("嵌入 API 返回 index 不一致：部分项缺少 index");
  }
  let ordered: number[][];
  if (withIndex === items.length) {
    // 全带 index：校验连续不重复后按 index 排序
    const seen = new Set<number>();
    for (const it of items) {
      const i = it.index as number;
      if (!Number.isInteger(i) || i < 0 || i >= expectedCount || seen.has(i)) {
        throw new Error("嵌入 API 返回 index 不连续或重复");
      }
      seen.add(i);
    }
    ordered = items.slice().sort((a, b) => (a.index as number) - (b.index as number)).map(it => it.embedding);
  } else {
    // 全不带 index：按数组顺序对齐请求顺序
    ordered = items.map(it => it.embedding);
  }
  const dim = ordered[0]?.length ?? 0;
  if (!dim || ordered.some(e => e.length !== dim)) {
    throw new Error("嵌入 API 返回向量维度不一致");
  }
  return ordered.map(normalize);
}

// OpenAI 兼容的云端 embeddings。用 Obsidian requestUrl（免 CORS）异步调用，不占用主线程。
// 持有 settings 引用，调用时读最新 baseUrl/key/model（改设置即时生效）。
export class ApiEmbedder implements Embedder {
  constructor(private settings: CobrainSettings, private active: () => boolean = () => true) {}

  private async embed(inputs: string[], valid?: () => boolean): Promise<number[][]> {
    const url = `${this.settings.embedBaseUrl.replace(/\/+$/, "")}/embeddings`;
    const maxRetries = 3;
    for (let attempt = 0; ; attempt++) {
      if (!this.active() || (valid && !valid())) throw new Error("索引任务已取消。");
      const res = await withTimeout(
        requestUrl({
          url,
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.settings.embedKey}` },
          body: JSON.stringify({ model: this.settings.embedModel, input: inputs }),
          throw: false,
        }),
        EMBED_TIMEOUT_MS,
        "嵌入 API",
      );
      if (res.status === 200) {
        return parseEmbeddingResponse(res.json, inputs.length);
      }
      // 429（限流）/ 5xx（服务端抖动）退避重试；其它 4xx 是请求本身的问题，重试无意义，直接抛
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        throw new Error(`embeddings API ${res.status}: ${(res.text || "").slice(0, 200)}`);
      }
      await sleep(1000 * 2 ** attempt); // 1s → 2s → 4s
    }
  }

  async embedDocuments(texts: string[], valid?: () => boolean): Promise<number[][]> {
    const out: number[][] = [];
    const B = 64; // OpenAI embeddings 接口支持批量 input
    for (let i = 0; i < texts.length; i += B) {
      out.push(...(await this.embed(texts.slice(i, i + B), valid)));
    }
    return out;
  }

  async embedQuery(text: string, valid?: () => boolean): Promise<number[]> {
    return (await this.embed([text], valid))[0];
  }
}
