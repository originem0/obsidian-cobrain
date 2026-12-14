import { Retriever } from "./retriever";
import { VectorStore } from "./vectorStore";
import { allowedIndexPath, type IndexScopeSettings } from "./scope";

test("白名单默认留空不会索引，排除项和隐藏目录优先", () => {
  const settings = { indexEnabled: true, indexIncludeFolders: "自己的笔记", indexExcludeFolders: "自己的笔记/私人" };
  expect(allowedIndexPath("自己的笔记/a.md", settings)).toBe(true);
  expect(allowedIndexPath("别人的笔记/a.md", settings)).toBe(false);
  expect(allowedIndexPath("自己的笔记/私人/a.md", settings)).toBe(false);
  expect(allowedIndexPath("自己的笔记/.hidden/a.md", settings)).toBe(false);
  expect(allowedIndexPath("a.md", { ...settings, indexIncludeFolders: "" })).toBe(false);
});
test("未明确检索范围或未启用索引，不调用嵌入端点", async () => {
  const embed = { embedQuery: jest.fn(async () => [1, 0]), embedDocuments: jest.fn() };
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", retrievalMinScore: 0 };
  const retriever = new Retriever(embed, new VectorStore(), settings);
  expect(await retriever.retrieve("问题")).toEqual([]);
  settings.indexEnabled = false;
  expect(await retriever.retrieve("问题", 8, { mode: "vault" })).toEqual([]);
  expect(embed.embedQuery).not.toHaveBeenCalled();
});
test("先限制候选范围再取 top-k，旧索引中的排除材料立即失效", async () => {
  const store = new VectorStore();
  store.setFile("外部/无关.md", 1, [{ text: "分数最高", heading: "", vector: [1, 0] }]);
  store.setFile("自己/a.md", 1, [{ text: "范围内的内容", heading: "", vector: [0.8, 0.2] }]);
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", retrievalMinScore: 0 };
  const retriever = new Retriever({ embedQuery: async () => [1, 0], embedDocuments: jest.fn() }, store, settings);
  expect((await retriever.retrieve("问题", 1, { mode: "folders", folders: ["自己"] }))[0].path).toBe("自己/a.md");
  settings.indexExcludeFolders = "外部";
  expect((await retriever.retrieve("问题", 1, { mode: "vault" }))[0].path).toBe("自己/a.md");
});
test("嵌入请求在途时收窄范围，返回结果仍按新范围过滤", async () => {
  const store = new VectorStore(); store.setFile("外部/a.md", 1, [{ text: "旧材料", heading: "", vector: [1, 0] }]);
  let done!: (v: number[]) => void;
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "", retrievalMinScore: 0 };
  const retriever = new Retriever({ embedQuery: () => new Promise<number[]>(r => { done = r; }), embedDocuments: jest.fn() }, store, settings);
  const pending = retriever.retrieve("问题", 8, { mode: "vault" });
  settings.indexIncludeFolders = "自己"; done([1, 0]);
  expect(await pending).toEqual([]);
});

const vault = { mode: "vault" as const };
function setup() {
  const store = new VectorStore();
  const settings = { indexEnabled: true, indexIncludeFolders: ".", indexExcludeFolders: "归档", retrievalMinScore: 0.7 };
  const embed = { embedQuery: jest.fn(async () => [1, 0]), embedDocuments: jest.fn() };
  const retriever = new Retriever(embed, store, settings);
  const chunk = (text: string, vector = [0, 1], heading = "") => ({ text, heading, vector });
  return { store, retriever, embed, chunk };
}
test("低向量分的中文关键词和高相似度同义词同时召回，保留每篇最佳片段", async () => {
  const { store, retriever, chunk } = setup();
  store.setFile("a.md", 1, [chunk("开头"), chunk("理解反事实推理的具体方法")]);
  store.setFile("b.md", 1, [chunk("如果当时做出另一种选择", [1, 0])]);
  store.setFile("归档/c.md", 1, [chunk("反事实推理", [1, 0])]);
  store.setFile("d.md", 1, [chunk("其它话题")]);
  const hits = await retriever.retrieve("反事实推理", 8, vault);
  expect(hits.map(h => h.path)).toEqual(["a.md", "b.md"]);
  expect(hits[0].text).toContain("反事实");
});
test("双路命中优先，中文、文件名、标题与英文词边界均参与查找", async () => {
  const { store, retriever, chunk } = setup();
  store.setFile("a.md", 1, [chunk("API API API")]);
  store.setFile("b.md", 1, [chunk("无关", [1, 0]), chunk("标题命中", [0, 1], "调用Api")]);
  store.setFile("API文档.md", 1, [chunk("正文")]);
  store.setFile("d.md", 1, [chunk("rapid")]);
  const hits = await retriever.retrieve("api", 8, vault);
  expect(hits).toHaveLength(3);
  expect(hits[0]).toMatchObject({ path: "b.md", text: "标题命中" });
  expect(hits.some(h => h.path === "API文档.md")).toBe(true);
  expect((await retriever.retrieve("文", 8, vault)).some(h => h.path === "API文档.md")).toBe(true);
});
test("嵌入服务故障时仍能从本地分片查词并说明降级原因", async () => {
  const { store, retriever, chunk, embed } = setup();
  store.setFile("a.md", 1, [chunk("黄河的源头")]);
  embed.embedQuery.mockRejectedValue(new Error("offline"));
  const warn = jest.fn();
  expect((await retriever.retrieve("黄河", 8, vault, { warn }))[0].path).toBe("a.md");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("关键词"));
});
test("分片重载、改名和删除后关键词结果立即跟随文件", async () => {
  const { store, retriever, chunk } = setup();
  store.setFile("a.md", 1, [chunk("飞鸟")]);
  const raw = store.serializeFile("a.md")!;
  store.deserialize(null);
  store.deserializeFile(raw);
  store.renameFile("a.md", "b.md");
  expect((await retriever.retrieve("飞鸟", 8, vault)).map(h => h.path)).toEqual(["b.md"]);
  store.removeFile("b.md");
  expect(await retriever.retrieve("飞鸟", 8, vault)).toEqual([]);
});

test("BM25 按词频和片段长度排序，不让重复词无限加分", async () => {
  const { store, retriever, chunk } = setup();
  store.setFile("a.md", 1, [chunk("火星 " + "天体 ".repeat(100))]);
  store.setFile("b.md", 1, [chunk("火星")]);
  store.setFile("c.md", 1, [chunk("火星 火星 火星")]);
  const hits = await retriever.retrieve("火星", 8, vault);
  expect(hits.map(h => h.path)).toEqual(["c.md", "b.md", "a.md"]);
});

test("向量维度改变时提示核对模型，保留本地关键词结果", async () => {
  const { store, retriever, chunk, embed } = setup();
  store.setFile("a.md", 1, [chunk("黄河的源头")]);
  embed.embedQuery.mockResolvedValue([1, 0, 0]);
  const warn = jest.fn();
  expect((await retriever.retrieve("黄河", 8, vault, { warn }))[0].path).toBe("a.md");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("维度"));
});
