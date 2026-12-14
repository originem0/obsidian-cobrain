jest.mock("obsidian", () => ({
  Platform: { isMobile: false },
  normalizePath: (p: string) => p.replace(/\\/g, "/"),
}), { virtual: true });

import { IndexStore } from "./indexStore";
import { VectorStore } from "./vectorStore";

function legacyIndex() {
  return {
    embedModel: "embed-old",
    entries: [{ path: "a.md", chunkIdx: 0, text: "猫", heading: "", vector: [1, 0] }],
    mtimes: { "a.md": 1 },
    hashes: { "a.md": "h" },
  };
}

function mockApp(adapter: any) {
  return {
    vault: {
      adapter,
      configDir: ".obsidian",
    },
  } as any;
}

test.each([true, false])("无法验证端点的旧索引不参与查询，移动端=%s", async readOnly => {
  const adapter = { exists: jest.fn().mockResolvedValue(false), write: jest.fn(), remove: jest.fn() };
  const store = new VectorStore();
  const disk = new IndexStore(mockApp(adapter), { id: "cobrain" } as any, store, readOnly);
  await disk.load({ legacyDataIndex: legacyIndex() });
  expect(store.entryCount()).toBe(0);
  expect(disk.skipped).toBe(1);
  expect(adapter.write).not.toHaveBeenCalled();
  expect(adapter.remove).not.toHaveBeenCalled();
});

test("增量写入绑定端点、模型和维度，部分损坏时不接受半片", async () => {
  const files = new Map<string, string>(), dirs = new Set<string>();
  const app = mockApp({
    exists: async (p: string) => files.has(p) || dirs.has(p), mkdir: async (p: string) => dirs.add(p),
    list: async () => ({ files: [...files.keys()] }), read: async (p: string) => files.get(p),
    write: async (p: string, t: string) => files.set(p, t), remove: async (p: string) => files.delete(p),
  });
  const manifest = { id: "cobrain" } as any, staged = new VectorStore();
  staged.setFile("a.md", 42, [{ text: "正文", heading: "", vector: [1, 0] }]);
  staged.setHash("a.md", "hash");
  const expected = { embedModel: "a", endpoint: "b" };
  const desktop = new IndexStore(app, manifest, staged, false);
  await desktop.saveFile("a.md", staged, expected, () => true);
  const store = new VectorStore(), disk = new IndexStore(app, manifest, store, true);
  expect(await disk.summary()).toEqual({ files: 1, dimension: 2, legacy: false });
  expect(store.entryCount()).toBe(0);
  expect(await disk.load({ expected })).toBe("a");
  expect(store.entryCount()).toBe(1);
  await disk.load({ expected: { ...expected, endpoint: "c" } });
  expect(store.entryCount()).toBe(0);
  const shard = [...files.keys()].find(p => !p.endsWith("meta.json"))!;
  const content = JSON.parse(files.get(shard)!);
  content.entries.push({ ...content.entries[0], chunkIdx: 1, q: "AQ==" });
  files.set(shard, JSON.stringify(content));
  await disk.load({ expected });
  expect(store.entryCount()).toBe(0);
  expect(await disk.changed()).toBe(false);
  const now = Date.now();
  const time = jest.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try { expect(await disk.changed()).toBe(true); }
  finally { time.mockRestore(); }
  await desktop.prune(() => false);
  expect(files.has(shard)).toBe(false);
  expect(await disk.changed()).toBe(true);
});

test("懒加载前删除文件时清理旧版单文件索引，移动端只读", async () => {
  const legacy = ".obsidian/plugins/cobrain/index.json";
  const adapter = { exists: async (p: string) => p === legacy, remove: jest.fn() };
  const disk = (mobile: boolean) => new IndexStore(mockApp(adapter), { id: "cobrain" } as any, new VectorStore(), mobile);
  await disk(true).removeFile("a.md");
  expect(adapter.remove).not.toHaveBeenCalled();
  await disk(false).removeFile("a.md");
  expect(adapter.remove).toHaveBeenCalledWith(legacy);
});

test("移动端清空索引为 no-op，保留同步分片", async () => {
  const adapter = {
    exists: jest.fn(async () => true),
    remove: jest.fn(),
    rmdir: jest.fn(),
  };
  const disk = new IndexStore(mockApp(adapter), { id: "cobrain" } as any, new VectorStore(), true);

  await disk.clearAll();

  expect(adapter.exists).not.toHaveBeenCalled();
  expect(adapter.remove).not.toHaveBeenCalled();
  expect(adapter.rmdir).not.toHaveBeenCalled();
});
