jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}), { virtual: true });

import { requestUrl } from "obsidian";
import { ApiEmbedder, parseEmbeddingResponse } from "./apiEmbedder";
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
