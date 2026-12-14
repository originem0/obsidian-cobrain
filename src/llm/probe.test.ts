jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}), { virtual: true });

import { requestUrl } from "obsidian";
import { classifyModels, ensureCurrentOption } from "./modelClassifier";
import { detectEmbeddingModels, listModels, testChat, testEmbedding } from "./probe";

// withTimeout 用 window.setTimeout；node 测试环境无 window，指到 globalThis 上。
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;
const mockRequestUrl = requestUrl as jest.MockedFunction<typeof requestUrl>;

test("classifyModels 按用途粗分模型", () => {
  const out = classifyModels([
    "z-ai/glm-5.1",
    "gpt-4o-mini",
    "gpt-image-1",
    "dall-e-3",
    "black-forest-labs/flux-kontext",
    "BAAI/bge-m3",
    "text-embedding-3-small",
    "intfloat/e5-large-v2",
    "whisper-1",
    "tts-1",
    "bge-reranker-v2-m3",
  ]);

  expect(out.chat).toEqual(["z-ai/glm-5.1", "gpt-4o-mini"]);
  expect(out.embed).toEqual(["BAAI/bge-m3", "text-embedding-3-small", "intfloat/e5-large-v2"]);
});

test("classifyModels 不把 whisper、tts、rerank 当聊天模型", () => {
  const out = classifyModels(["whisper-1", "tts-1", "bge-reranker-v2-m3", "omni-moderation-latest"]);
  expect(out.chat).toEqual([]);
  expect(out.embed).toEqual([]);
});

test("classifyModels 空输入返回空分组", () => {
  expect(classifyModels([])).toEqual({ chat: [], embed: [] });
});

test("Voyage 文本嵌入模型兼容代理前缀，避开同厂重排模型", () => {
  const ids = ["voyage/voyage-4-large", "voyage-4-large", "voyageai/voyage-code-4"];
  expect(classifyModels([...ids, "voyage/rerank-2.5", "voyage/voyage-rerank-2", "voyage/chat-model"]))
    .toEqual({ embed: ids, chat: ["voyage/chat-model"] });
});

test("ensureCurrentOption 把当前值并入候选(不在则置顶,在则原样,空值不塞)", () => {
  expect(ensureCurrentOption(["a", "b"], "c")).toEqual(["c", "a", "b"]);
  expect(ensureCurrentOption(["a", "b"], "a")).toEqual(["a", "b"]);
  expect(ensureCurrentOption(["a", "b"], "")).toEqual(["a", "b"]);
  expect(ensureCurrentOption([], "x")).toEqual(["x"]);
});

test("testChat：HTTP 200 但 content 为空仅能确认连通", async () => {
  mockRequestUrl.mockResolvedValue({ status: 200, json: { choices: [{ message: { content: "" } }] } } as never);
  const r = await testChat("https://x/v1", "k", "m");
  expect(r.ok).toBe(false);
  expect(r.error).toContain("已连通");
});

test("testChat：HTTP 200 且有内容判为可用", async () => {
  mockRequestUrl.mockResolvedValue({ status: 200, json: { choices: [{ message: { content: "ok" } }] } } as never);
  const r = await testChat("https://x/v1", "k", "m");
  expect(r.ok).toBe(true);
});

test("testChat：非 200 判为不可用", async () => {
  mockRequestUrl.mockResolvedValue({ status: 401, json: {}, text: "unauthorized" } as never);
  const r = await testChat("https://x/v1", "k", "m");
  expect(r.ok).toBe(false);
});

test("listModels 只保留非空字符串 id；返回体没有模型数组时报错", async () => {
  mockRequestUrl.mockResolvedValueOnce({ status: 200, json: { data: [{ id: "a" }, { id: "" }, { id: 3 }, { name: "x" }, null, "b"] } } as never);
  await expect(listModels("https://x/v1", "k")).resolves.toEqual(["a"]);
  mockRequestUrl.mockResolvedValueOnce({ status: 200, json: { models: [{ id: "a" }] } } as never);
  await expect(listModels("https://x/v1", "k")).rejects.toThrow("没有模型数组");
});

test("detectEmbeddingModels 只保留真实返回向量的嵌入模型并附带维度", async () => {
  mockRequestUrl.mockImplementation((async (req: { url: string; body?: string }) => {
    if (req.url.endsWith("/models")) return { status: 200, json: { data: [{ id: "text-embedding-3-small" }, { id: "bge-m3" }, { id: "gpt-4o" }] } };
    const model = (JSON.parse(req.body ?? "{}") as { model?: string }).model;
    return model === "text-embedding-3-small"
      ? { status: 200, json: { data: [{ embedding: [0.1, 0.2, 0.3] }] } }
      : { status: 200, json: { data: [{}] } };
  }) as never);
  await expect(detectEmbeddingModels("https://x/v1", "k")).resolves.toEqual([{ id: "text-embedding-3-small", dim: 3 }]);
  mockRequestUrl.mockReset();
});

test("检测同时探测 Voyage 与 BGE，调用嵌入接口时保留完整模型 ID", async () => {
  const ids = ["voyage/voyage-4-large", "BAAI/bge-m3"];
  mockRequestUrl.mockReset();
  mockRequestUrl.mockResolvedValueOnce({
    status: 200, json: { data: [...ids, "voyage/rerank-2.5"].map(id => ({ id })) },
  } as never);
  mockRequestUrl.mockResolvedValue({ status: 200, json: { data: [{ embedding: [1, 2] }] } } as never);
  try {
    const result = await detectEmbeddingModels("https://example.test/v1/", "k");
    expect(result).toEqual(ids.map(id => ({ id, dim: 2 })));
    expect(mockRequestUrl).toHaveBeenCalledTimes(3);
    for (const model of ids) {
      expect(mockRequestUrl).toHaveBeenCalledWith(expect.objectContaining({
        url: "https://example.test/v1/embeddings", method: "POST",
        body: JSON.stringify({ model, input: ["测试"] }),
      }));
    }
  } finally { mockRequestUrl.mockReset(); }
});

test("手填嵌入模型不依赖列表，区分请求错误和异常向量", async () => {
  mockRequestUrl.mockReset();
  mockRequestUrl.mockResolvedValueOnce({ status: 403, text: "model unavailable" } as never)
    .mockResolvedValueOnce({ status: 200, json: { data: [{ embedding: [0, 0] }] } } as never);
  const check = () => testEmbedding("https://example.test/v1/", "k", "custom-id");
  await expect(check()).rejects.toThrow("HTTP 403 model unavailable");
  await expect(check()).rejects.toThrow("全零向量");
  expect(mockRequestUrl).toHaveBeenCalledTimes(2);
  expect(mockRequestUrl).toHaveBeenCalledWith(expect.objectContaining({ url: "https://example.test/v1/embeddings" }));
});
