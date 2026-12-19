const noticeMessages: string[] = [];
jest.mock("obsidian", () => ({
  Plugin: class {
    app: any; manifest: any;
    constructor(app: any, manifest: any) { this.app = app; this.manifest = manifest; }
    loadData = jest.fn(async () => ({})); saveData = jest.fn(async () => undefined);
    addSettingTab = jest.fn(); registerView = jest.fn(); registerEvent = jest.fn(); addRibbonIcon = jest.fn(); addCommand = jest.fn();
  },
  requestUrl: jest.fn(), PluginSettingTab: class {}, Setting: class {},
  Notice: class { constructor(message?: string) { if (typeof message === "string") noticeMessages.push(message); } },
  TFile: class {}, TFolder: class {},
  Component: class {}, Modal: class {}, FuzzySuggestModal: class {}, Menu: class {},
  ItemView: class { constructor(public leaf: any) {} }, WorkspaceLeaf: class {}, MarkdownRenderer: {},
  Platform: { isMobile: false }, debounce: (fn: any) => Object.assign(fn, { cancel: jest.fn() }),
  normalizePath: (p: string) => p.replace(/\\/g, "/"), requireApiVersion: jest.fn(() => false),
}), { virtual: true });
import { App, TFile, Platform, requireApiVersion, requestUrl } from "obsidian";
import CobrainPlugin, { AUTO_INDEX_IDLE_MS } from "./main";
import { IndexEndpointError } from "./rag/embedder";
import { ChatView } from "./ui/chatView";
import { IndexStore } from "./rag/indexStore";
import { fnv1a64 } from "./util/hash";

(globalThis as any).window = globalThis;
async function fixture(data: unknown = {}, deviceStorage = new Map<string, unknown>()) {
  const files = new Map<string, string>(); const folders = new Set<string>(); const leaves: any[] = [];
  const docA = Object.assign(new TFile(), { path: "自己/a.md", extension: "md" });
  const docB = Object.assign(new TFile(), { path: "外部/b.md", extension: "md" });
  let active = docA;
  const events: Record<string, (...args: any[]) => unknown> = {};
  const vaultEvents: Record<string, (...args: any[]) => unknown> = {};
  const adapter = {
    exists: async (p: string) => files.has(p) || folders.has(p), mkdir: async (p: string) => { folders.add(p); },
    read: async (p: string) => files.get(p)!, write: async (p: string, s: string) => { files.set(p, s); },
    remove: async (p: string) => { files.delete(p); }, list: async (p: string) => ({ files: [...files.keys()].filter(f => f.startsWith(p + "/")), folders: [] }),
  };
  const app: any = {
    loadLocalStorage: (key: string) => deviceStorage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => { deviceStorage.set(key, value); },
    vault: { adapter, configDir: ".obsidian", on: (name: string, cb: (...args: any[]) => unknown) => { vaultEvents[name] = cb; return {}; }, getAbstractFileByPath: (path: string) => [docA, docB].find(f => f.path === path) ?? null },
    workspace: {
      on: (name: string, cb: (...args: any[]) => unknown) => { events[name] = cb; return {}; },
      onLayoutReady: (cb: () => void) => cb(), detachLeavesOfType: jest.fn(), getActiveFile: () => active,
      iterateAllLeaves: (cb: (leaf: any) => void) => leaves.forEach(cb), revealLeaf: jest.fn(async () => undefined),
      requestSaveLayout: jest.fn(),
      getRightLeaf: jest.fn(() => {
        const leaf: any = { app, view: null, setViewState: jest.fn(async () => {
          leaf.view = new ChatView(leaf, plugin);
          leaf.view.openSession = async (session: unknown) => { leaf.view.session = session; };
          leaf.view.refreshStoredSession = jest.fn(async () => undefined);
        }) };
        leaves.push(leaf); return leaf;
      }),
    },
  };
  const plugin = new CobrainPlugin(app as App, { id: "cobrain", dir: ".obsidian/plugins/cobrain" } as any);
  (plugin.loadData as jest.Mock).mockResolvedValue(data);
  await plugin.onload();
  return { plugin, app, leaves, files, docA, docB, events, vaultEvents, activate: (file: typeof docA) => { active = file; events["file-open"]?.(file); } };
}
afterEach(() => { (Platform as any).isMobile = false; noticeMessages.length = 0; jest.restoreAllMocks(); jest.useRealTimers(); });
test("普通启动和新建会话不加载向量索引", async () => {
  const load = jest.spyOn(IndexStore.prototype, "load");
  const { plugin } = await fixture(); await plugin.createSession();
  expect(load).not.toHaveBeenCalled();
  expect(plugin.settings.indexEnabled).toBe(false);
});

test("冲突分流后请求锁和当前会话仍跟随本地副本", async () => {
  const { plugin, files, leaves, app } = await fixture();
  await plugin.openNewChatView();
  const view = leaves[0].view, session = view.session;
  const id = session.id;
  await plugin.rememberSession(id);
  const release = plugin.acquireSessionRequest(id)!;
  // 两边各自追加了不同的消息，无法自动合并，才会另存副本。
  session.history.push({ role: "user", content: "本地问题" });
  files.set(`.obsidian/plugins/cobrain/sessions/${id}.json`, JSON.stringify({ ...session, history: [{ role: "user", content: "外部问题" }] }));
  await plugin.persistSession(session);
  expect(view.sessionId).toBe(session.id);
  expect(session.id).not.toBe(id);
  expect(plugin.acquireSessionRequest(session.id)).toBeNull();
  release();
  expect(plugin.acquireSessionRequest(session.id)).not.toBeNull();
  await plugin.saveSettings();
  expect((plugin as any).lastSessionId).toBe(session.id);
  expect((plugin.saveData as jest.Mock).mock.calls.at(-1)[0]).not.toHaveProperty("lastSessionId");
  expect(app.workspace.requestSaveLayout).toHaveBeenCalled();
});
test("设备标识保存在本机并在重启后沿用，快照按设备命名", async () => {
  (requireApiVersion as jest.Mock).mockReturnValue(true);
  try {
    const storage = new Map<string, unknown>();
    const first = await fixture({}, storage);
    await first.plugin.createSession();
    const device = storage.get("cobrain-device-id");
    expect(typeof device).toBe("string");
    const snapshots = (files: Map<string, string>) => [...files.keys()].filter(p => p.includes("/sessions/recovery/"));
    expect(snapshots(first.files).every(p => p.endsWith(`.${String(device)}.json`))).toBe(true);
    const second = await fixture({}, storage);
    await second.plugin.createSession();
    expect(storage.get("cobrain-device-id")).toBe(device);
    expect(snapshots(second.files).length).toBeGreaterThan(0);
    expect(snapshots(second.files).every(p => p.endsWith(`.${String(device)}.json`))).toBe(true);
  } finally { (requireApiVersion as jest.Mock).mockReturnValue(false); }
});
test("桌面可以新开超过三个独立会话和面板", async () => {
  const { plugin, leaves } = await fixture();
  for (let i = 0; i < 6; i++) await plugin.openNewChatView();
  expect(leaves).toHaveLength(6);
  expect(new Set(leaves.map(l => l.view.sessionId)).size).toBe(6);
  expect(plugin.sessions.list()).toHaveLength(6);
});
test("手机复用一个界面，历史会话数量不受面板数量限制", async () => {
  (Platform as any).isMobile = true;
  const { plugin, leaves } = await fixture();
  for (let i = 0; i < 5; i++) await plugin.openNewChatView();
  expect(leaves).toHaveLength(1);
  expect(plugin.sessions.list()).toHaveLength(5);
});
test("切换文档不会偷换已有会话范围，新会话使用新的当前文档", async () => {
  const { plugin, docB, activate } = await fixture();
  const first = await plugin.createSession(); activate(docB);
  expect(first.materials[0].path).toBe("自己/a.md");
  const second = await plugin.createSession(); expect(second.materials[0].path).toBe("外部/b.md");
});
test("旧草稿只迁移一次；删除迁移会话后重启不会复活", async () => {
  const raw = { chatDrafts: { 1: { history: [{ role: "user", content: "旧提问" }] } } };
  const { plugin, files } = await fixture(raw);
  expect(plugin.sessions.has("legacy-1")).toBe(true);
  await plugin.deleteSession("legacy-1");
  const saved = (plugin.saveData as jest.Mock).mock.calls.at(-1)![0];
  expect(saved.sessionsMigrated).toBe(true);
  expect(saved).not.toHaveProperty("chatDrafts");
  const backup = [...files.keys()].find(p => p.endsWith(".backup"))!;
  expect(JSON.parse(files.get(backup)!)).toEqual(raw.chatDrafts);
  (plugin.loadData as jest.Mock).mockResolvedValue(saved);
  await plugin.clearMigrationBackup();
  expect(files.has(backup)).toBe(false);
});


test("同一会话的请求互斥，旧清理回调不会释放新请求", async () => {
  const { plugin } = await fixture();
  const release1 = plugin.acquireSessionRequest("one")!;
  expect(plugin.acquireSessionRequest("one")).toBeNull();
  release1(); const release2 = plugin.acquireSessionRequest("one")!;
  release1(); expect(plugin.acquireSessionRequest("one")).toBeNull();
  release2(); expect(plugin.acquireSessionRequest("one")).not.toBeNull();
});
test("删除目录会清除该目录的全部旧索引，保留其它目录", async () => {
  const { plugin, vaultEvents } = await fixture();
  plugin.settings.indexEnabled = true; plugin.settings.indexIncludeFolders = ".";
  (plugin as any).indexReady = Promise.resolve();
  plugin.store.setFile("自己/a.md", 1, [{ text: "a", heading: "", vector: [1, 0] }]);
  plugin.store.setFile("外部/b.md", 1, [{ text: "b", heading: "", vector: [0, 1] }]);
  vaultEvents.delete({ path: "自己" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(plugin.store.allPaths()).toEqual(["外部/b.md"]);
});


test("删除一个打开的会话后，关联面板切换到仍存在的会话", async () => {
  const { plugin, leaves } = await fixture();
  await plugin.openNewChatView();
  const id = leaves[0].view.sessionId;
  await plugin.deleteSession(id);
  expect(plugin.sessions.has(id)).toBe(false);
  expect(leaves[0].view.sessionId).not.toBe(id);
  expect(plugin.sessions.has(leaves[0].view.sessionId)).toBe(true);
});

test("切换面板不写共享设置，外部设置原地更新，保存只合入本机改动", async () => {
  const { plugin } = await fixture({ settings: { llmModel: "old" }, sessionsMigrated: true });
  const settings = plugin.settings;
  (plugin.loadData as jest.Mock).mockResolvedValue({ settings: { llmModel: "remote" }, sessionsMigrated: true });
  await plugin.rememberSession("local"); await plugin.saveSettings();
  expect(plugin.saveData).not.toHaveBeenCalled();
  await plugin.onExternalSettingsChange();
  expect(plugin.settings).toBe(settings); expect(settings.llmModel).toBe("remote");
  settings.noteTags = "local";
  (plugin.loadData as jest.Mock).mockResolvedValue({ settings: { llmModel: "latest" }, sessionsMigrated: true });
  await plugin.saveSettings();
  expect((plugin.saveData as jest.Mock).mock.calls[0][0].settings).toMatchObject({ llmModel: "latest", noteTags: "local" });
});
test("启用宿主密钥库后共享配置不再包含三类密钥，迁移备份可单独清除", async () => {
  (requireApiVersion as jest.Mock).mockReturnValue(true);
  try {
    const { plugin, app } = await fixture({ settings: { llmKey: "test-chat", embedKey: "test-embed", rerankKey: "test-rank" }, sessionsMigrated: true, chatDrafts: { 1: {} } });
    const keys = new Map();
    app.secretStorage = { getSecret: (k: string) => keys.get(k), setSecret: (k: string, v: string) => keys.set(k, v) };
    plugin.settings.useSecretStorage = true; await plugin.saveSettings();
    const data = (plugin.saveData as jest.Mock).mock.calls.at(-1)[0];
    expect(data.settings).toMatchObject({ llmKey: "", embedKey: "", rerankKey: "", useSecretStorage: true });
    (plugin.loadData as jest.Mock).mockResolvedValue(data);
    await plugin.clearMigrationBackup();
    expect((plugin.saveData as jest.Mock).mock.calls.at(-1)[0]).not.toHaveProperty("chatDrafts");
    expect(plugin.settings.llmKey).toBe("test-chat");
    expect(plugin.settings.rerankKey).toBe("test-rank");
  } finally { (requireApiVersion as jest.Mock).mockReturnValue(false); }
});
test("切到 PDF 不附加旧 Markdown，重复重建只执行一次", async () => {
  const { plugin, activate } = await fixture();
  activate(Object.assign(new TFile(), { path: "a.pdf", extension: "pdf" }));
  expect((await plugin.createSession()).materials).toEqual([]);
  Object.assign(plugin.settings, { indexEnabled: true, indexIncludeFolders: ".", embedKey: "key", embedModel: "m", embedBaseUrl: "test" });
  const rebuild = jest.spyOn(plugin.indexer, "reindexAll").mockResolvedValue();
  await Promise.all([plugin.rebuildIndex(), plugin.rebuildIndex()]);
  expect(rebuild).toHaveBeenCalledTimes(1);
});

test("导出文件移出会话目录后撤销授权，懒加载前也清除磁盘上的分片", async () => {
  const { plugin, docA, files } = await fixture({ settings: {
    indexEnabled: true, indexIncludeFolders: ".", indexConversations: true, embedModel: "m",
  }, sessionsMigrated: true });
  plugin.store.setFile(docA.path, 1, [{ text: "整理前的完整问答", heading: "", vector: [1] }]);
  plugin.store.setHash(docA.path, "hash");
  await plugin.indexStore.saveFile(docA.path, plugin.store, { embedModel: "m", endpoint: "e" }, () => true, true);
  const containsText = () => [...files.values()].some(text => text.includes("整理前的完整问答"));
  expect(containsText()).toBe(true);
  plugin.settings.indexConversations = false;
  await plugin.indexScopeChanged();
  expect(plugin.store.entryCount()).toBe(0);
  expect(containsText()).toBe(false);
});

async function searchFixture(count = 3) {
  const env = await fixture({ sessionsMigrated: true, settings: {
    indexEnabled: true, indexIncludeFolders: ".", embedBaseUrl: "https://embed.test/v1",
    embedKey: "embed", embedModel: "voyage/voyage-4-large", rerankBaseUrl: "https://rank.test/v1/",
    rerankKey: "rank", rerankModel: "voyage/rerank-2.5",
  } });
  const { plugin, app } = env;
  const files = new Map<string, TFile>();
  for (let i = 0; i < count; i++) {
    const path = (i === 0 ? "外部" : "自己") + "/" + i + ".md";
    files.set(path, Object.assign(new TFile(), { path, stat: { mtime: 1 } }));
    plugin.store.setFile(path, 1, [{ text: "正文" + i, vector: [1, 0], heading: "标题" }]);
    plugin.store.setHash(path, "hash" + i);
  }
  app.vault.getAbstractFileByPath = (path: string) => files.get(path);
  jest.spyOn(plugin, "whenIndexReady").mockResolvedValue();
  const embed = jest.spyOn(plugin.embedder, "embedQuery").mockResolvedValue([1, 0]);
  const rank = (requestUrl as jest.Mock).mockReset();
  return { plugin, rank, embed, files };
}
test("重排默认关闭，开启时只提交指定目录内仍有效的 30 个片段，返回前 8 篇", async () => {
  const { plugin, files, rank } = await searchFixture(40);
  const scope = { mode: "folders" as const, folders: ["自己"] };
  files.get("自己/1.md")!.stat.mtime++;
  expect(await plugin.searchNotes("问题", scope)).toHaveLength(8);
  expect(rank).not.toHaveBeenCalled();
  plugin.settings.rerankEnabled = true;
  rank.mockResolvedValue({ status: 200, json: { results: Array.from({ length: 30 }, (_, index) => ({ index, relevance_score: index })) } });
  const hits = await plugin.searchNotes("问题", scope);
  expect(rank).toHaveBeenCalledTimes(1);
  const req = rank.mock.calls[0][0];
  expect(req.url).toBe("https://rank.test/v1/rerank");
  expect(req.headers.Authorization).toBe("Bearer rank");
  expect(JSON.parse(req.body)).toEqual({ model: "voyage/rerank-2.5", query: "问题",
    documents: Array.from({ length: 30 }, (_, i) => "正文" + (i + 2)) });
  expect(hits.map(hit => hit.text)).toEqual(Array.from({ length: 8 }, (_, i) => "正文" + (31 - i)));
});
test.each(["close", "disable", "url", "unload"])("嵌入在途时中止，不得发起重排 %s", async reason => {
  const { plugin, embed, rank } = await searchFixture();
  plugin.settings.rerankEnabled = true;
  let active = true;
  embed.mockImplementation(async () => {
    if (reason === "disable") plugin.settings.rerankEnabled = false;
    if (reason === "url") plugin.settings.rerankBaseUrl = "other";
    if (reason === "unload") plugin.onunload();
    if (reason === "close") active = false;
    return [1, 0];
  });
  expect(await plugin.searchNotes("问题", { mode: "vault" }, () => active)).toEqual([]);
  expect(rank).not.toHaveBeenCalled();
});
test("重排失败或返回重复索引时保留原顺序并告知用户", async () => {
  const { plugin, rank } = await searchFixture();
  plugin.settings.rerankEnabled = true;
  const report = jest.fn();
  rank.mockResolvedValueOnce({ status: 429 }).mockResolvedValueOnce({ status: 200,
    json: { results: Array(3).fill({ index: 0, relevance_score: 1 }) } });
  for (const msg of ["429", "格式异常"]) {
    const hits = await plugin.searchNotes("问题", { mode: "vault" }, () => true, report);
    expect(hits.map(hit => hit.text)).toEqual(["正文0", "正文1", "正文2"]);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining(msg));
  }
});
test("重排进行中发生变更，不展示过期分片或越界结果", async () => {
  const { plugin, rank } = await searchFixture();
  plugin.settings.rerankEnabled = true;
  rank.mockImplementation(async () => {
    plugin.store.removeFile("自己/1.md");
    return { status: 200, json: { data: [0, 1, 2].map(index => ({ index, relevance_score: index })) } };
  });
  expect((await plugin.searchNotes("问题", { mode: "vault" })).map(hit => hit.text)).toEqual(["正文2", "正文0"]);
});

test("移动端只向重排服务发送已与本地原文核对的分片", async () => {
  (Platform as any).isMobile = true;
  const { plugin, rank } = await searchFixture();
  plugin.settings.rerankEnabled = true;
  plugin.store.setHash("自己/1.md", fnv1a64("正文1"));
  plugin.store.setHash("自己/2.md", fnv1a64("正文2"));
  plugin.app.vault.cachedRead = async file => file.path.startsWith("外部") ? "已删除旧内容" : "正文" + file.path[3];
  rank.mockResolvedValue({ status: 200, json: { data: [0, 1].map(index => ({ index, relevance_score: index })) } });
  const hits = await plugin.searchNotes("问题", { mode: "vault" });
  expect(JSON.parse(rank.mock.calls[0][0].body).documents).toEqual(["正文1", "正文2"]);
  expect(hits.map(hit => hit.text)).toEqual(["正文2", "正文1"]);
});

test("自动索引等待较长静默期；遇 402/401/403 端点错误暂停并只提示一次，修改密钥后恢复", async () => {
  jest.useFakeTimers();
  const { plugin, docA, docB, vaultEvents } = await fixture({
    sessionsMigrated: true,
    settings: {
      indexEnabled: true, indexIncludeFolders: ".", embedBaseUrl: "https://embed.test/v1",
      embedKey: "bad-key", embedModel: "embed-m",
    },
  });
  (plugin as any).indexReady = Promise.resolve();
  const onModify = jest.spyOn(plugin.indexer, "onModify")
    .mockRejectedValueOnce(new IndexEndpointError("embeddings API 402: 余额不足", 402))
    .mockResolvedValue("saved");
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

  vaultEvents.modify(docA);
  await jest.advanceTimersByTimeAsync(AUTO_INDEX_IDLE_MS - 1000);
  expect(onModify).not.toHaveBeenCalled();

  // 静默期前再次打字会重置计时，不提前触发
  vaultEvents.modify(docA);
  await jest.advanceTimersByTimeAsync(AUTO_INDEX_IDLE_MS - 1000);
  expect(onModify).not.toHaveBeenCalled();

  // 同时在队列里挂起另一篇笔记，首篇遇 402 后应清掉待发定时器且只弹一次提示
  vaultEvents.modify(docB);
  await jest.advanceTimersByTimeAsync(1000);
  expect(onModify).toHaveBeenCalledTimes(1);
  expect(plugin.indexer.pausedReason()).toContain("402");
  expect(noticeMessages.filter(m => m.includes("自动索引已暂停"))).toHaveLength(1);

  // 后续继续编辑不再触发嵌入，也不再重复弹窗
  vaultEvents.modify(docA);
  vaultEvents.modify(docB);
  await jest.advanceTimersByTimeAsync(AUTO_INDEX_IDLE_MS * 2);
  expect(onModify).toHaveBeenCalledTimes(1);
  expect(noticeMessages.filter(m => m.includes("自动索引已暂停"))).toHaveLength(1);

  // 更换密钥后自动解除暂停
  plugin.settings.embedKey = "good-key";
  vaultEvents.modify(docA);
  await jest.advanceTimersByTimeAsync(AUTO_INDEX_IDLE_MS);
  expect(onModify).toHaveBeenCalledTimes(2);
  expect(errorSpy).toHaveBeenCalledTimes(1);
});
