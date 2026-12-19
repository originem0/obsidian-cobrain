jest.mock("obsidian", () => ({
  Notice: class {
    setMessage() { return this; }
    hide() {}
  },
}), { virtual: true });

import { Indexer, shouldIndexPath, REINDEX_CONCURRENCY } from "./indexer";
import { IndexEndpointError } from "./embedder";
import { VectorStore } from "./vectorStore";

test("shouldIndexPath 排除配置目录和隐藏目录片段，但默认不排除 cobrain-note", () => {
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "Templates\nArchive" };

  expect(shouldIndexPath("notes/a.md", settings)).toBe(true);
  expect(shouldIndexPath("cobrain-note/a.md", settings)).toBe(true);
  expect(shouldIndexPath("Templates/a.md", settings)).toBe(false);
  expect(shouldIndexPath("Archive/old/a.md", settings)).toBe(false);
  expect(shouldIndexPath("notes/.draft/a.md", settings)).toBe(false);
});

test("shouldIndexPath 仍允许用户显式排除 cobrain-note", () => {
  expect(shouldIndexPath("cobrain-note/a.md", { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "cobrain-note" })).toBe(false);
});

test("Indexer onModify 成功后更新 store、持久化分片和状态", async () => {
  const store = new VectorStore();
  const app = {
    vault: {
      cachedRead: jest.fn(async () => "# 标题\n\n正文内容"),
    },
  };
  const embedder = {
    embedDocuments: jest.fn(async (texts: string[]) => texts.map(() => [1, 0])),
  };
  const persist = {
    saveFile: jest.fn(async () => undefined),
    removeFile: jest.fn(async () => undefined),
  };
  const indexer = new Indexer(app as any, embedder as any, store, { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "" });

  await indexer.onModify({ path: "a.md", stat: { mtime: 123 } } as any, persist as any);

  expect(app.vault.cachedRead).toHaveBeenCalled();
  expect(embedder.embedDocuments).toHaveBeenCalled();
  expect(persist.saveFile).toHaveBeenCalledWith("a.md", expect.any(VectorStore), expect.any(Object), expect.any(Function), false);
  expect(store.allPaths()).toEqual(["a.md"]);
  expect(store.entryCount()).toBeGreaterThan(0);
  const status = indexer.getStatus();
  expect(status.running).toBe(false);
  expect(status.lastChangedAt).toEqual(expect.any(Number));
  expect(status.failures).toEqual([]);
});

test("Indexer 记录失败，并在同一路径成功变更后清掉失败", () => {
  const indexer = new Indexer({} as any, {} as any, new VectorStore(), { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "" });

  indexer.recordFailure("a.md", new Error("嵌入失败"));
  expect(indexer.getStatus().failures).toEqual([
    { path: "a.md", message: "嵌入失败", at: expect.any(Number) },
  ]);

  indexer.recordChange("a.md");
  const status = indexer.getStatus();
  expect(status.lastChangedAt).toEqual(expect.any(Number));
  expect(status.failures).toEqual([]);
});

function fullReindexFixture(fileCount: number, embedDocuments: jest.Mock) {
  const files = Array.from({ length: fileCount }, (_, i) => ({
    path: `f${i}.md`,
    extension: "md",
    stat: { mtime: i + 1 },
  }));
  const store = new VectorStore();
  const app = {
    vault: {
      getMarkdownFiles: () => files,
      cachedRead: jest.fn(async (f: { path: string }) => `# 标题\n\n正文 ${f.path}`),
    },
  };
  const persist = {
    saveFile: jest.fn(async () => undefined),
    removeFile: jest.fn(async () => undefined),
    finalize: jest.fn(async () => undefined),
  };
  const indexer = new Indexer(app as any, { embedDocuments } as any, store, { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "" });
  return { indexer, store, persist };
}

test("reindexAll 文件间并发跑，且并发度不超过上限", async () => {
  let inFlight = 0;
  let peak = 0;
  const embedDocuments = jest.fn(async (texts: string[]) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5)); // 模拟嵌入 API 网络往返
    inFlight--;
    return texts.map(() => [1, 0]);
  });
  const { indexer, store, persist } = fullReindexFixture(12, embedDocuments);

  await indexer.reindexAll(persist as any, "embed-model");

  expect(peak).toBeGreaterThan(1); // 真的在并发，不是串行
  expect(peak).toBeLessThanOrEqual(REINDEX_CONCURRENCY); // 不超上限，不打爆端点限流
  expect(store.allPaths()).toHaveLength(12);
  expect(persist.finalize).toHaveBeenCalledWith("embed-model");
  expect(indexer.getStatus().running).toBe(false);
});

test("reindexAll 并发下单篇失败不拖垮整轮，失败被记录、其余照常入索引", async () => {
  const embedDocuments = jest.fn(async (texts: string[]) => {
    await new Promise(r => setTimeout(r, 2));
    if (texts.some(t => t.includes("f3.md"))) throw new Error("嵌入 API 抖动");
    return texts.map(() => [1, 0]);
  });
  const { indexer, store, persist } = fullReindexFixture(8, embedDocuments);

  await indexer.reindexAll(persist as any, "embed-model");

  expect(store.allPaths()).toHaveLength(7);
  expect(store.allPaths()).not.toContain("f3.md");
  expect(indexer.getStatus().failures).toEqual([
    { path: "f3.md", message: "嵌入 API 抖动", at: expect.any(Number) },
  ]);
  expect(persist.finalize).toHaveBeenCalled(); // 整轮仍然收尾
});


test("读取文档在途时撤销范围，不会把内容发送到嵌入端点", async () => {
  let resolve!: (text: string) => void;
  const settings = { indexEnabled: true, indexIncludeFolders: "自己的笔记", indexExcludeFolders: "" };
  const embedDocuments = jest.fn(async () => [[1, 0]]);
  const indexer = new Indexer({ vault: { cachedRead: () => new Promise<string>(done => { resolve = done; }) } } as any,
    { embedDocuments, embedQuery: jest.fn() }, new VectorStore(), settings);
  const persist = { removeFile: jest.fn(async () => undefined), saveFile: jest.fn() };
  const pending = indexer.onModify({ path: "自己的笔记/a.md", stat: { mtime: 1 } } as any, persist as any);
  settings.indexEnabled = false;
  resolve("这段原文不能在撤销后上传");
  await pending;
  expect(embedDocuments).not.toHaveBeenCalled();
});

test("重建清理失败能退出忙状态", async () => {
  const { store, indexer, persist } = fullReindexFixture(0, jest.fn());
  store.setFile("gone.md", 1, [{ text: "a", heading: "", vector: [1] }]);
  persist.removeFile.mockRejectedValueOnce(new Error("失败"));
  await expect(indexer.reindexAll(persist as any, "m")).rejects.toThrow("失败");
  expect(indexer.getStatus().running).toBe(false);
});
test("相同内容强制重算失败仍能查询，落盘失败可以重试", async () => {
  const embed = jest.fn(async () => [[1]]);
  const { store, indexer, persist } = fullReindexFixture(1, embed);
  persist.saveFile.mockRejectedValueOnce(new Error("I/O"));
  await indexer.reindexAll(persist as any, "m");
  expect(store.entryCount()).toBe(0);
  await indexer.reindexAll(persist as any, "m");
  expect(store.entryCount()).toBe(1);
  embed.mockRejectedValueOnce(new Error("offline"));
  await indexer.reindexAll(persist as any, "m", { force: true });
  expect((await store.query([1], 1))[0].path).toBe("f0.md");
});
test("修改内容后嵌入失败时保留旧分片，新向量落盘后才替换", async () => {
  const store = new VectorStore();
  let content = "# 标题\n\n旧正文";
  const app = { vault: { cachedRead: jest.fn(async () => content) } };
  const embedDocuments = jest.fn(async () => [[1, 0]]);
  const persist = { saveFile: jest.fn(async () => undefined), removeFile: jest.fn(async () => undefined) };
  const indexer = new Indexer(app as any, { embedDocuments } as any, store, { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "" });

  await indexer.onModify({ path: "a.md", stat: { mtime: 1 } } as any, persist as any);
  expect(store.getMtime("a.md")).toBe(1);
  const oldHash = store.getHash("a.md");

  content = "# 标题\n\n新正文";
  embedDocuments.mockRejectedValueOnce(new IndexEndpointError("embeddings API 402: 余额不足", 402));
  await expect(indexer.onModify({ path: "a.md", stat: { mtime: 2 } } as any, persist as any)).rejects.toBeInstanceOf(IndexEndpointError);
  expect(persist.removeFile).not.toHaveBeenCalled();
  expect(store.getMtime("a.md")).toBe(1);
  expect(store.getHash("a.md")).toBe(oldHash);
  expect((await store.query([1, 0], 1))[0].text).toContain("旧正文");

  embedDocuments.mockResolvedValueOnce([[0, 1]]);
  await indexer.onModify({ path: "a.md", stat: { mtime: 2 } } as any, persist as any);
  expect(store.getMtime("a.md")).toBe(2);
  expect(store.getHash("a.md")).not.toBe(oldHash);
  expect((await store.query([0, 1], 1))[0].text).toContain("新正文");
});

test("reindexAll 遇端点级不可恢复错误立即停轮并暂停，修改配置或再次重建可恢复", async () => {
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", embedBaseUrl: "u1", embedKey: "k1", embedModel: "m1" };
  const files = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.md`, stat: { mtime: 1 } }));
  const store = new VectorStore();
  const embedDocuments = jest.fn()
    .mockResolvedValueOnce([[1, 0]])
    .mockRejectedValue(new IndexEndpointError("embeddings API 402: payment required", 402));
  const persist = { saveFile: jest.fn(async () => undefined), removeFile: jest.fn(async () => undefined), finalize: jest.fn(async () => undefined) };
  const indexer = new Indexer({ vault: { getMarkdownFiles: () => files, cachedRead: async (f: { path: string }) => f.path } } as any,
    { embedDocuments } as any, store, settings);

  await indexer.reindexAll(persist as any, "m1");
  expect(store.allPaths()).toEqual(["f0.md"]);
  expect(indexer.pausedReason()).toContain("402");
  expect(indexer.getStatus().lastFullReindexAt).toBeNull();
  expect(embedDocuments.mock.calls.length).toBeLessThanOrEqual(REINDEX_CONCURRENCY + 1);

  settings.embedKey = "k2";
  expect(indexer.pausedReason()).toBeNull();
});

test("全库模式也默认排除会话记录及移出目录的会话导出", async () => {
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "" };
  expect(shouldIndexPath("cobrain-note/会话记录/a.md", settings)).toBe(false);
  expect(shouldIndexPath("cobrain-note/会话记录/a.md", { ...settings, indexConversations: true })).toBe(true);
  const embedDocuments = jest.fn();
  const indexer = new Indexer({ vault: { cachedRead: async () => "---\ncobrain_kind: conversation\n---\nprivate" } } as any,
    { embedDocuments } as any, new VectorStore(), settings);
  await indexer.onModify({ path: "moved.md", stat: { mtime: 1 } } as any, { removeFile: jest.fn() } as any);
  expect(embedDocuments).not.toHaveBeenCalled();
});
