import { requestUrl } from "obsidian";
import { withTimeout } from "../util/withTimeout";
import { IndexEndpointError, IndexRateLimitError, type Embedder } from "./embedder";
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

const START_INTERVAL_MS = 350;
const MAX_COOLDOWN_MS = 300_000;
const MAX_RETRIES = 3;
// 鉴权/计费/权限/路由错误以及明确指向配额或余额耗尽的 4xx（含部分端点以 429 返回 insufficient_quota）
// 都属于端点级不可恢复错误，继续重试或随编辑反复触发只会持续失败。
const QUOTA_ERROR_RE = /insufficient[_\s-]?(?:quota|balance|credit|funds)|quota[_\s-]?exceeded|billing[_\s-]?hard[_\s-]?limit|余额不足|额度不足|欠费/i;

function responseBody(res: { text?: string; json?: unknown }): string {
  if (typeof res.text === "string" && res.text) return res.text;
  try { return res.json ? JSON.stringify(res.json) : ""; }
  catch { return ""; }
}

function isUnrecoverableEndpointError(status: number, body: string): boolean {
  if (status === 401 || status === 402 || status === 403 || status === 404) return true;
  return status >= 400 && status < 500 && QUOTA_ERROR_RE.test(body);
}

function retryDelay(headers: Record<string, string> = {}): number {
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1]?.trim();
  if (!value) return 60_000;
  if (/^\d+$/.test(value)) return Math.max(1000, Number(value) * 1000);
  const ms = Date.parse(value) - Date.now();
  return ms > 0 ? Math.max(1000, ms) : 60_000;
}

// 同一端点和密钥下，所有文件和查询共用发送节奏。只错开发送时间，响应仍可并发。
class RequestPacer {
  next = 0;
  until = 0;
  interval = START_INTERVAL_MS;
  rounds = 0;
  stopped = false;

  constructor(readonly url: string, readonly key: string) {}

  limit(delay: number): void {
    const now = Date.now();
    // 同一轮在途请求可能陆续收到 429，只计算一次退避，保留最晚恢复时间。
    if (now >= this.until) {
      this.rounds++;
      this.interval = Math.min(5000, this.interval * 2);
    }
    this.until = Math.max(this.until, now + delay);
    if (this.rounds > MAX_RETRIES || delay > MAX_COOLDOWN_MS) this.stopped = true;
  }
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
  private pacer?: RequestPacer;
  constructor(private settings: CobrainSettings, private active: () => boolean = () => true) {}

  get cooldownUntil(): number { return this.pacer?.until ?? 0; }

  private async embed(inputs: string[], valid?: () => boolean, query = false): Promise<number[][]> {
    const url = `${this.settings.embedBaseUrl.replace(/\/+$/, "")}/embeddings`;
    const { embedKey: key, embedModel: model } = this.settings;
    if (this.pacer?.url !== url || this.pacer.key !== key) this.pacer = new RequestPacer(url, key);
    const pace = this.pacer;
    // 重建可能持续几分钟，交互检索不能一直等其他文件让出时隙。
    const queryDeadline = Date.now() + 1000;
    let errors = 0, limited = 0;
    for (;;) {
      if (!this.active() || (valid && !valid()) || pace !== this.pacer) throw new Error("索引任务已取消。");
      const now = Date.now();
      if (now < pace.until && (query || pace.stopped)) {
        throw new IndexRateLimitError(`嵌入接口限流（429），请在 ${Math.ceil((pace.until - now) / 1000)} 秒后重试。`);
      }
      const wait = Math.max(pace.until, pace.next) - now;
      if (wait > 0) {
        if (query && now + wait > queryDeadline) throw new Error("嵌入请求繁忙。");
        // 等待期间可随时撤销范围、改名或卸载。醒来后重新争取发送时隙。
        await sleep(Math.min(wait, 500));
        continue;
      }
      if (pace.stopped) { pace.stopped = false; pace.rounds = 0; }
      if (now - pace.next >= 60_000 && now - pace.until >= 60_000) pace.interval = START_INTERVAL_MS;
      pace.next = now + pace.interval;
      const res = await withTimeout(
        requestUrl({
          url,
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model, input: inputs }),
          throw: false,
        }),
        EMBED_TIMEOUT_MS,
        "嵌入 API",
      );
      if (res.status === 200) {
        if (now >= pace.until) pace.rounds = 0;
        return parseEmbeddingResponse(res.json, inputs.length);
      }
      const body = responseBody(res);
      if (isUnrecoverableEndpointError(res.status, body)) {
        throw new IndexEndpointError(`embeddings API ${res.status}: ${body.slice(0, 200)}`, res.status);
      }
      if (res.status === 429) {
        pace.limit(retryDelay(res.headers));
        if (++limited > MAX_RETRIES) pace.stopped = true;
        continue;
      }
      if (res.status < 500 || errors >= MAX_RETRIES) {
        throw new Error(`embeddings API ${res.status}: ${body.slice(0, 200)}`);
      }
      await sleep(1000 * 2 ** errors++);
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
    return (await this.embed([text], valid, true))[0];
  }
}
