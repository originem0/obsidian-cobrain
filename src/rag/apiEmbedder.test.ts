jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
  Notice: class {
    setMessage() { return this; }
    hide() {}
  },
}), { virtual: true });

import { requestUrl } from "obsidian";
import { ApiEmbedder, parseEmbeddingResponse } from "./apiEmbedder";
import { IndexEndpointError } from "./embedder";
import { Indexer } from "./indexer";
import { VectorStore } from "./vectorStore";
import type { CobrainSettings } from "../settings";

test("parseEmbeddingResponse 按 index 排序并归一化", () => {
  const out = parseEmbeddingResponse({
    data: [
      { index: 1, embedding: [0, 3, 4] },
      { index: 0, embedding: [3, 4, 0] },
    ],
  }, 2);

  expect(out).toHaveLength(2);
  expect(out[0][0]).toBeCloseTo(0.6);
  expect(out[0][1]).toBeCloseTo(0.8);
  expect(out[1][1]).toBeCloseTo(0.6);
  expect(out[1][2]).toBeCloseTo(0.8);
});

test("parseEmbeddingResponse 缺 index 时按数组顺序对齐", () => {
  const out = parseEmbeddingResponse({
    data: [
      { embedding: [3, 4, 0] },
      { embedding: [0, 3, 4] },
    ],
  }, 2);

  expect(out).toHaveLength(2);
  expect(out[0][0]).toBeCloseTo(0.6);
  expect(out[0][1]).toBeCloseTo(0.8);
  expect(out[1][1]).toBeCloseTo(0.6);
  expect(out[1][2]).toBeCloseTo(0.8);
});

test.each([
  ["缺项", { data: [{ index: 0, embedding: [1, 0] }] }, 2],
  ["乱序缺 index", { data: [{ index: 1, embedding: [1, 0] }, { index: 2, embedding: [1, 0] }] }, 2],
  ["重复 index", { data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] }, 2],
  ["半带半不带 index", { data: [{ index: 0, embedding: [1, 0] }, { embedding: [0, 1] }] }, 2],
  ["维度不一致", { data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [0] }] }, 2],
  ["NaN", { data: [{ index: 0, embedding: [Number.NaN] }] }, 1],
])("parseEmbeddingResponse 拒绝异常返回：%s", (_name, payload, count) => {
  expect(() => parseEmbeddingResponse(payload, count)).toThrow();
});

test.each(["disable", "unload", "endpoint", "rename", "exclude", "retry"])("65 个分块在撤销后不再发下一批或重试 %s", async reason => {
  (globalThis as any).window = globalThis;
  jest.useFakeTimers();
  try {
    const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", embedBaseUrl: "test", embedModel: "m" } as CobrainSettings;
    let active = true;
    const file = { path: "a.md", stat: { mtime: 1 } };
    const api = (requestUrl as jest.Mock).mockReset().mockImplementation(async req => {
      const input = JSON.parse(req.body).input;
      expect(input).toHaveLength(64);
      if (reason === "disable") settings.indexEnabled = false;
      if (reason === "unload") active = false;
      if (reason === "endpoint") settings.embedBaseUrl = "other";
      if (reason === "rename") file.path = "b.md";
      if (reason === "exclude") settings.indexExcludeFolders = ".";
      if (reason === "retry") { window.setTimeout(() => { active = false; }, 50); return { status: 429 }; }
      return { status: 200, json: { data: input.map(() => ({ embedding: [1] })) } };
    });
    const indexer = new Indexer({ vault: { cachedRead: async () => "x".repeat(65000) } } as any,
      new ApiEmbedder(settings), new VectorStore(), settings, () => active);
    const pending = indexer.onModify(file as any, {} as any);
    await jest.advanceTimersByTimeAsync(1100);
    expect(await pending).toBe("removed");
    expect(api).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

describe("嵌入请求限速", () => {
  const api = requestUrl as jest.Mock;
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", embedBaseUrl: "test", embedModel: "m" } as CobrainSettings;
  const ok = { status: 200, json: { data: [{ embedding: [1] }] } };
  beforeEach(() => {
    (globalThis as any).window = globalThis;
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    api.mockReset().mockResolvedValue(ok);
  });
  afterEach(() => { jest.useRealTimers(); });

  test("四路并发共享默认一分钟冷却，检索立即降级，恢复后错开续建", async () => {
    const embedder = new ApiEmbedder(settings);
    api.mockResolvedValueOnce({ status: 429 });
    const pending = Promise.all(["a", "b", "c", "d"].map(t => embedder.embedDocuments([t])));
    await jest.advanceTimersByTimeAsync(59_999);
    await expect(embedder.embedQuery("query")).rejects.toThrow("429");
    expect(api).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(api).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(699);
    expect(api).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(3000);
    expect(await pending).toEqual([[[1]], [[1]], [[1]], [[1]]]);
    expect(api.mock.calls.map(([req]) => JSON.parse(req.body).input[0]).sort()).toEqual(["a", "a", "b", "c", "d"]);
  });

  test("多个在途 429 取最长等待时间，支持大小写不同的 Retry-After 和日期", async () => {
    const embedder = new ApiEmbedder(settings);
    const date = new Date(Date.now() + 5000).toUTCString();
    api.mockImplementationOnce(() => new Promise(resolve => window.setTimeout(() => resolve({
      status: 429, headers: { "retry-after": "2" },
    }), 550))).mockResolvedValueOnce({ status: 429, headers: { "Retry-After": date } });
    const pending = Promise.all([embedder.embedDocuments(["a"]), embedder.embedDocuments(["b"])]);
    await jest.advanceTimersByTimeAsync(4999);
    expect(api).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(701);
    expect(api).toHaveBeenCalledTimes(4);
    await pending;
  });

  test("长笔记只补限流的批次，保留前 64 块", async () => {
    const embedder = new ApiEmbedder(settings);
    api.mockResolvedValueOnce({ status: 200, json: { data: Array(64).fill({ embedding: [1] }) } })
      .mockResolvedValueOnce({ status: 429, headers: { "Retry-After": "2" } });
    const pending = embedder.embedDocuments(Array(65).fill("text"));
    await jest.advanceTimersByTimeAsync(2350);
    expect(await pending).toHaveLength(65);
    expect(api.mock.calls.map(([req]) => JSON.parse(req.body).input.length)).toEqual([64, 1, 1]);
  });

  test("持续限流时整轮停止并保留进度，手动续建跳过已成功文件", async () => {
    const files = Array.from({ length: 12 }, (_, i) => ({ path: i + ".md", stat: { mtime: 1 } }));
    const vault = { getMarkdownFiles: () => files, cachedRead: jest.fn(async (f: { path: string }) => f.path) };
    const store = new VectorStore();
    const indexer = new Indexer({ vault } as any, new ApiEmbedder(settings), store, settings);
    const persist = { saveFile: jest.fn(), finalize: jest.fn() } as any;
    api.mockResolvedValueOnce(ok).mockResolvedValue({ status: 429, headers: { "Retry-After": "3" } });
    const pending = indexer.reindexAll(persist, "m");
    await jest.advanceTimersByTimeAsync(11_000);
    await pending;
    expect(api).toHaveBeenCalledTimes(5);
    expect(store.allPaths()).toEqual(["0.md"]);
    expect(indexer.getStatus().lastFullReindexAt).toBeNull();
    expect(vault.cachedRead).toHaveBeenCalledTimes(5);
    expect(jest.getTimerCount()).toBe(0);
    api.mockResolvedValue(ok);
    await jest.advanceTimersByTimeAsync(3000);
    const next = indexer.reindexAll(persist, "m");
    await jest.advanceTimersByTimeAsync(65_000);
    await next;
    expect(api).toHaveBeenCalledTimes(16);
    expect(store.allPaths()).toHaveLength(12);
    expect(indexer.getStatus().failures).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("310 篇重建遇到每分钟 120 次的模拟限流，自动降速后全部落盘", async () => {
    const files = Array.from({ length: 310 }, (_, i) => ({ path: i + ".md", stat: { mtime: 1 } }));
    const vault = { getMarkdownFiles: () => files, cachedRead: async (f: { path: string }) => f.path };
    const store = new VectorStore();
    const indexer = new Indexer({ vault } as any, new ApiEmbedder(settings), store, settings);
    const persist = { saveFile: jest.fn(), finalize: jest.fn() };
    let recent: number[] = [];
    api.mockImplementation(async () => {
      const now = Date.now();
      recent = recent.filter(t => t > now - 60_000);
      if (recent.length >= 120) return { status: 429 };
      recent.push(now);
      return ok;
    });
    const pending = indexer.reindexAll(persist as any, "m");
    await jest.advanceTimersByTimeAsync(300_000);
    await pending;
    expect(api).toHaveBeenCalledTimes(311);
    expect(persist.saveFile).toHaveBeenCalledTimes(310);
    expect(store.allPaths()).toHaveLength(310);
    expect(indexer.getStatus().failures).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("超长冷却不提前重发，切换地址可直接请求", async () => {
    const config = { ...settings };
    const embedder = new ApiEmbedder(config);
    api.mockResolvedValueOnce({ status: 429, headers: { "Retry-After": "3600" } });
    await expect(embedder.embedDocuments(["a"])).rejects.toThrow("3600");
    await expect(embedder.embedDocuments(["b"])).rejects.toThrow("429");
    expect(api).toHaveBeenCalledTimes(1);
    config.embedBaseUrl = "other";
    await expect(embedder.embedDocuments(["c"])).resolves.toEqual([[1]]);
    expect(api.mock.calls[1][0].url).toBe("other/embeddings");
  });

  test("鉴权错误不重试，服务端错误沿用短退避", async () => {
    const embedder = new ApiEmbedder(settings);
    api.mockResolvedValueOnce({ status: 401 }).mockResolvedValueOnce({ status: 503 });
    await expect(embedder.embedDocuments(["a"])).rejects.toThrow("401");
    const pending = embedder.embedDocuments(["b"]);
    await jest.advanceTimersByTimeAsync(1350);
    expect(await pending).toEqual([[1]]);
    expect(api).toHaveBeenCalledTimes(3);
  });

  test.each([
    ["401 鉴权失败", { status: 401, text: "unauthorized" }],
    ["402 余额不足", { status: 402, text: "payment required" }],
    ["403 权限不足", { status: 403, text: "forbidden" }],
    ["404 路由不存在", { status: 404, text: "not found" }],
    ["429 配额耗尽", { status: 429, text: '{"error":{"code":"insufficient_quota"}}' }],
    ["400 中文余额不足", { status: 400, text: '{"error":{"message":"账户余额不足，请充值"}}' }],
  ])("端点级不可恢复错误直接抛出 IndexEndpointError 且不重试：%s", async (_label, response) => {
    const embedder = new ApiEmbedder(settings);
    api.mockResolvedValueOnce(response);
    await expect(embedder.embedDocuments(["a"])).rejects.toBeInstanceOf(IndexEndpointError);
    expect(api).toHaveBeenCalledTimes(1);
    expect(embedder.cooldownUntil).toBe(0);
  });

  test("普通 400（非配额/余额错误）只抛普通 Error，不归类为端点级错误", async () => {
    const embedder = new ApiEmbedder(settings);
    api.mockResolvedValueOnce({ status: 400, text: '{"error":{"message":"context length exceeded"}}' });
    const err = await embedder.embedDocuments(["a"]).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(IndexEndpointError);
  });
});
