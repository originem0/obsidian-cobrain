import { requestUrl } from "obsidian";
import { withTimeout } from "../util/withTimeout";

export interface RerankSettings {
  rerankEnabled: boolean;
  rerankBaseUrl: string;
  rerankKey: string;
  rerankModel: string;
}

export function parseRanking(json: unknown, count: number): number[] {
  const body = json as { results?: unknown; data?: unknown } | null;
  const rows: unknown = body?.results ?? body?.data;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error("重排结果数量不符");
  const seen = new Set<number>();
  const ranked = rows.map((row: unknown) => {
    const item = row as { index?: unknown; relevance_score?: unknown } | null;
    const index = item?.index, score = item?.relevance_score;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || seen.has(index)
      || typeof score !== "number" || !Number.isFinite(score)) throw new Error("重排结果格式异常");
    seen.add(index);
    return { index, score };
  });
  return ranked.sort((a, b) => b.score - a.score).map(item => item.index);
}

// 仅发两种协议共用的字段，取回全量排名后在本地截取，避免 top_n 和 top_k 不兼容。
export async function rerank(settings: RerankSettings, query: string, documents: string[]): Promise<number[]> {
  const { rerankBaseUrl, rerankKey, rerankModel } = settings;
  if (!rerankBaseUrl || !rerankKey || !rerankModel) throw new Error("请先填写重排地址、密钥和模型");
  const res = await withTimeout(requestUrl({
    url: rerankBaseUrl.replace(/\/+$/, "") + "/rerank",
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + rerankKey },
    body: JSON.stringify({ model: rerankModel, query, documents }),
    throw: false,
  }), 15_000, "重排请求");
  if (res.status !== 200) throw new Error("重排服务返回 HTTP " + res.status);
  return parseRanking(res.json, documents.length);
}
