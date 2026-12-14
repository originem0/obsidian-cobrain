import { requestUrl } from "obsidian";
import { withTimeout } from "../util/withTimeout";
import { classifyModels } from "./modelClassifier";
import { parseEmbeddingResponse } from "../rag/apiEmbedder";
import { parseChatResponse } from "./chatClient";
export { classifyModels } from "./modelClassifier";

const PROBE_TIMEOUT_MS = 30_000;
const CHAT_TEST_TIMEOUT_MS = 90_000;

export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await withTimeout(
    requestUrl({
      url: `${base}/models`,
      headers: { Authorization: `Bearer ${apiKey}` },
      throw: false,
    }),
    PROBE_TIMEOUT_MS,
    "拉取模型列表",
  );
  if (res.status !== 200) {
    throw new Error(`拉取 /models 失败：HTTP ${res.status} ${(res.text || "").slice(0, 200)}`);
  }
  const json: unknown = res.json;
  const data = json && typeof json === "object" && "data" in json ? json.data : undefined;
  if (!Array.isArray(data)) {
    throw new Error("拉取 /models 失败：返回体里没有模型数组");
  }
  const models: unknown[] = data;
  return models
    .map(m => (m && typeof m === "object" && "id" in m ? m.id : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

export async function testChat(
  baseUrl: string,
  apiKey: string,
  model: string,
): Promise<{ ok: boolean; ms: number; error?: string }> {
  const base = baseUrl.replace(/\/+$/, "");
  const started = Date.now();
  // 把超时/网络异常也收进返回值,兑现「不抛错」的签名契约(调用方据 ok 点灯即可)
  try {
    const res = await withTimeout(
      requestUrl({
        url: `${base}/chat/completions`,
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 256,
        }),
        throw: false,
      }),
      CHAT_TEST_TIMEOUT_MS,
      "聊天测试",
    );
    const ms = Date.now() - started;
    if (res.status === 200) {
      // 连通并不保证能生成有效文本。
      try {
        parseChatResponse(res.json);
        return { ok: true, ms };
      } catch (e) {
        return { ok: false, ms, error: "已连通，" + (e instanceof Error ? e.message : String(e)) };
      }
    }
    return { ok: false, ms, error: `HTTP ${res.status} ${(res.text || "").slice(0, 200)}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
  }
}

// 手填模型直接验证，不依赖服务商是否实现 /models 或使用可识别的命名。
export async function testEmbedding(baseUrl: string, apiKey: string, model: string): Promise<number> {
  const response = await withTimeout(requestUrl({
    url: baseUrl.replace(/\/+$/, "") + "/embeddings",
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({ model, input: ["测试"] }),
    throw: false,
  }), PROBE_TIMEOUT_MS, "测试嵌入模型");
  if (response.status !== 200) throw new Error("嵌入请求失败 · HTTP " + response.status + " " + (response.text || "").slice(0, 200));
  const [vector] = parseEmbeddingResponse(response.json, 1);
  if (!vector.some(value => value !== 0)) throw new Error("嵌入服务返回全零向量");
  return vector.length;
}

// 检测某 OpenAI 兼容端点上「实际可用」的嵌入模型：
// 1) 拉 /models 列表；2) 按名字筛出疑似嵌入模型（排除 reranker/聊天）；
// 3) 逐个真实调用 /embeddings 测试，只保留 HTTP 200 且真返回向量的，附带维度。
export async function detectEmbeddingModels(
  baseUrl: string,
  apiKey: string,
  valid: () => boolean = () => true,
): Promise<{ id: string; dim: number }[]> {
  const candidates = classifyModels(await listModels(baseUrl, apiKey)).embed;

  const working: { id: string; dim: number }[] = [];
  const B = 6; // 小批并发，既快又不至于猛冲代理
  for (let i = 0; i < candidates.length; i += B) {
    if (!valid()) break;
    const batch = candidates.slice(i, i + B);
    const results = await Promise.all(
      batch.map(async id => {
        try {
          return { id, dim: await testEmbedding(baseUrl, apiKey, id) };
        } catch {
          return null;
        }
      }),
    );
    for (const r of results) if (r) working.push(r);
  }
  return working;
}
