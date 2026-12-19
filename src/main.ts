import { fnv1a64 } from "./util/hash";
import { Plugin, Notice, TFile, TFolder, Modal, App, debounce, Platform, Editor, MarkdownFileInfo, WorkspaceLeaf, requireApiVersion } from "obsidian";
import { CobrainSettings, CobrainSettingTab, normalizeSettingsData } from "./settings";
import { ApiEmbedder } from "./rag/apiEmbedder";
import { IndexEndpointError } from "./rag/embedder";
import { VectorStore, type QueryHit } from "./rag/vectorStore";
import { Indexer, shouldIndexPath } from "./rag/indexer";
import { rerank } from "./rag/rerank";
import { Retriever } from "./rag/retriever";
import { ChatClient } from "./llm/chatClient";
import { Tutor } from "./tutor/tutor";
import { ChatView, VIEW_TYPE_COBRAIN_CHAT } from "./ui/chatView";
import { findHeadingAbove } from "./util/quote";
import { IndexStore, identity } from "./rag/indexStore";
import type { IndexFailure } from "./rag/indexer";
import { indexConfig, parseFolders, type RetrievalScope } from "./rag/scope";
import { SessionStore } from "./chat/sessionStore";
import { newSession, migrateLegacyDrafts, randomId, validSessionId, type ChatSession, type MaterialReference } from "./chat/session";
import { RetrievalModal } from "./ui/retrievalModal";
export type { SavedNoteState, ContextSummaryState } from "./chat/session";

export const AUTO_INDEX_IDLE_MS = 30_000;

const endpoints = [
  ["llmBaseUrl", "llmKey", "chat"],
  ["embedBaseUrl", "embedKey", "embed"],
  ["rerankBaseUrl", "rerankKey", "rerank"],
] as const;

export default class CobrainPlugin extends Plugin {
  settings!: CobrainSettings;
  store!: VectorStore;
  embedder!: ApiEmbedder;
  indexer!: Indexer;
  retriever!: Retriever;
  tutor!: Tutor;
  indexStore!: IndexStore;
  sessions!: SessionStore;
  private lastSessionId: string | null = null;
  private lastDocumentPath: string | null = null;
  private legacyDrafts: unknown;
  private sessionsMigrated = false;
  private legacyDataIndex: unknown;
  private modifyTimers = new Map<string, number>();
  private sessionTimers = new Map<string, { timer: number; session: ChatSession }>();
  private sessionRequests = new Map<string, symbol>();
  private disposed = false;
  private indexReady: Promise<void> | null = null;
  private rebuilding?: Promise<void>;
  private indexEpoch = 0;
  private loadedIdentity = "";
  private baseline!: CobrainSettings;
  private savedMigration = false;
  private backupDir = "";
  private backups: string[] = [];
  private clearLegacyIndex = false;
  private indexQueue: Promise<void> = Promise.resolve();
  private settingsQueue: Promise<void> = Promise.resolve();
  saveSettingsDebounced = debounce(() => void this.saveSettings().catch(e => this.reportError(e)), 400, true);

  async onload(): Promise<void> {
    await this.loadSettings();
    const base = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.backupDir = base + "/sessions";
    this.sessions = new SessionStore(this.app.vault.adapter, `${base}/sessions`, message => new Notice(message, 10000),
      (session, previousId) => this.sessionChanged(session, previousId), this.deviceId());
    await this.sessions.init();
    await this.refreshBackups().catch(e => this.reportError(e));
    if (!this.sessionsMigrated) {
      for (const session of migrateLegacyDrafts(this.legacyDrafts)) {
        if (!this.sessions.has(session.id)) await this.sessions.save(session);
      }
      this.sessionsMigrated = true;
    }
    if (!this.savedMigration || this.legacyDrafts) await this.saveSettings().catch(e => this.reportError(e));
    this.addSettingTab(new CobrainSettingTab(this.app, this));
    this.store = new VectorStore();
    this.indexStore = new IndexStore(this.app, this.manifest, this.store);
    this.embedder = new ApiEmbedder(this.settings, () => !this.disposed);
    this.indexer = new Indexer(this.app, this.embedder, this.store, this.settings, () => !this.disposed);
    this.retriever = new Retriever(this.embedder, this.store, this.settings, () => this.whenIndexReady());
    this.tutor = new Tutor(new ChatClient(this.settings), this.settings);

    this.registerView(VIEW_TYPE_COBRAIN_CHAT, leaf => new ChatView(leaf, this));
    // 旧布局类型继续可恢复；以后新建面板统一使用同一类型，会话不再依赖固定槽位。
    for (let i = 1; i <= 3; i++) {
      const type = `${VIEW_TYPE_COBRAIN_CHAT}-${i}`;
      this.registerView(type, leaf => new ChatView(leaf, this, type));
    }
    this.addRibbonIcon("brain", "副脑", () => void this.revealOrOpenChatView().catch(e => this.reportError(e)));
    this.addCommand({ id: "open-tutor", name: "打开副脑", callback: () => void this.revealOrOpenChatView().catch(e => this.reportError(e)) });
    this.addCommand({ id: "new-conversation", name: "新建对话", callback: () => void this.startConversation().catch(e => this.reportError(e)) });
    this.addCommand({ id: "open-new-chat", name: "新开一个对话面板", callback: () => void this.openNewChatView().catch(e => this.reportError(e)) });
    this.addCommand({ id: "reindex", name: "重建允许范围的索引", callback: () => void this.rebuildIndex().catch(e => this.reportError(e)) });
    this.addCommand({ id: "test-retrieval", name: "手动检索资料", callback: () => this.openRetrievalTest() });
    this.addCommand({ id: "index-status", name: "查看索引状态", callback: () => void this.showIndexStatus().catch(e => this.reportError(e)) });
    this.addCommand({ id: "only-selection", name: "新会话只讨论选文", editorCallback: (editor, ctx) => void this.quoteSelection(editor, ctx, true).catch(e => this.reportError(e)) });
    this.addCommand({ id: "quote-selection", name: "讨论选中文本", editorCallback: (editor, ctx) => void this.quoteSelection(editor, ctx).catch(e => this.reportError(e)) });
    this.registerEvent(this.app.workspace.on("file-open", file => {
      if (file) this.lastDocumentPath = file.extension === "md" ? file.path : null;
    }));
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, ctx) => {
      if (!editor.getSelection().trim()) return;
      menu.addItem(item => item.setTitle("新会话只讨论选文").setIcon("brain")
        .onClick(() => void this.quoteSelection(editor, ctx, true).catch(e => this.reportError(e))));
      menu.addItem(item => item.setTitle("与副脑讨论选文").setIcon("brain")
        .onClick(() => void this.quoteSelection(editor, ctx).catch(e => this.reportError(e))));
    }));
    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      this.app.workspace.detachLeavesOfType("lt-chat");
      const file = this.app.workspace.getActiveFile();
      if (file) this.lastDocumentPath = file.extension === "md" ? file.path : null;
      if (!Platform.isMobile) {
        this.registerEvent(this.app.vault.on("create", f => { if (f instanceof TFile && f.extension === "md") this.scheduleReindex(f); }));
      }
    });
    if (!Platform.isMobile) {
      this.registerEvent(this.app.vault.on("modify", f => { if (f instanceof TFile && f.extension === "md") this.scheduleReindex(f); }));
    }
    // 文档改名同步更新会话材料；选区内容仍保留原文快照。移动端也需要维护这些引用。
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof TFolder) && (!(file instanceof TFile) || file.extension !== "md")) {
        if (!Platform.isMobile && oldPath.endsWith(".md")) this.removeIndexPaths(oldPath, false);
        return;
      }
      if (this.lastDocumentPath === oldPath || this.lastDocumentPath?.startsWith(`${oldPath}/`)) {
        this.lastDocumentPath = file.path + this.lastDocumentPath.slice(oldPath.length);
      }
      void this.updateMaterialPaths(oldPath, file.path).catch(e => this.reportError(e));
      if (Platform.isMobile) return;
      this.removeIndexPaths(oldPath, file instanceof TFolder);
      const moved = file instanceof TFile ? [file] : this.app.vault.getMarkdownFiles().filter(f => f.path.startsWith(file.path + "/"));
      for (const child of moved) this.scheduleReindex(child);
    }));
    if (!Platform.isMobile) {
      this.registerEvent(this.app.vault.on("delete", file => this.removeIndexPaths(file.path, !(file instanceof TFile))));
    }
    // 文档对话不加载索引、不请求嵌入；首次明确检索或允许范围内的编辑才延迟加载。
  }

  private removeIndexPaths(root: string, folder: boolean): void {
    const matches = (path: string) => path === root || path.startsWith(root + "/");
    for (const path of this.modifyTimers.keys()) if (matches(path)) this.clearModifyTimer(path);
    void this.enqueueIndexOperation(async () => {
      for (const path of this.store.allPaths()) if (matches(path)) this.indexer.onDelete(path);
      if (folder) await this.indexStore.prune(p => !matches(p));
      else await this.indexStore.removeFile(root);
      await this.dropLegacyIndex();
    }).catch(e => this.reportError(e));
  }

  private async refreshBackups(): Promise<void> {
    const paths = (await this.app.vault.adapter.list(this.backupDir)).files;
    this.backups = paths.filter(p => /^legacy-drafts-[0-9a-f]{16}\.backup$/.test(p.slice(this.backupDir.length + 1)) && p.startsWith(this.backupDir + "/"));
  }
  private async archiveDrafts(drafts: unknown): Promise<void> {
    const text = JSON.stringify(drafts), path = this.backupDir + "/legacy-drafts-" + fnv1a64(text) + ".backup";
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(path)) await adapter.write(path, text);
    if (await adapter.read(path) !== text) throw new Error("草稿备份校验失败，旧配置已保留。");
    if (!this.backups.includes(path)) this.backups.push(path);
  }
  get hasLegacyDrafts(): boolean { return !!this.legacyDrafts || this.backups.length > 0; }
  async clearMigrationBackup(): Promise<void> {
    await this.saveSettings();
    await this.refreshBackups();
    for (const path of this.backups) await this.app.vault.adapter.remove(path);
    await this.refreshBackups();
  }
  private async dropLegacyIndex(): Promise<void> {
    if (!this.legacyDataIndex || Platform.isMobile) return;
    this.clearLegacyIndex = true; await this.saveSettings();
  }
  get supportsSecrets(): boolean { return requireApiVersion("1.11.4") && !!this.app?.secretStorage; }
  private hydrate(data: unknown): CobrainSettings {
    const s = normalizeSettingsData(data).settings;
    if (s.useSecretStorage) {
      for (const [url, key, kind] of endpoints) {
        s[key] = requireApiVersion("1.11.4") && this.app.secretStorage ? this.app.secretStorage.getSecret("cobrain-" + kind + "-" + fnv1a64(s[url])) ?? "" : "";
      }
    }
    return s;
  }
  async loadSettings(): Promise<void> {
    const data: unknown = await this.loadData();
    this.settings = this.hydrate(data);
    this.baseline = { ...this.settings };
    this.legacyDataIndex = normalizeSettingsData(data).legacyIndex;
    const raw = data && typeof data === "object" ? data as Record<string, unknown> : {};
    this.legacyDrafts = raw.chatDrafts;
    this.savedMigration = this.sessionsMigrated = raw.sessionsMigrated === true;
    const last: unknown = requireApiVersion("1.8.7") ? this.app?.loadLocalStorage?.("cobrain-last-session") : null;
    this.lastSessionId = validSessionId(last) ? last : null;
  }
  onExternalSettingsChange(): Promise<void> { return this.syncSettings(true); }
  saveSettings(): Promise<void> { return this.syncSettings(false); }
  private syncSettings(external: boolean): Promise<void> {
    const run = this.settingsQueue.catch(() => undefined).then(async () => {
      const keys = Object.keys(this.settings) as (keyof CobrainSettings)[];
      const changed = () => keys.filter(k => this.baseline[k] !== this.settings[k]);
      if (!external && !changed().length && this.savedMigration === this.sessionsMigrated && !this.legacyDrafts && !this.clearLegacyIndex) return;
      const data: unknown = await this.loadData();
      const raw = data && typeof data === "object" ? data as Record<string, unknown> : {};
      const disk = this.hydrate(data), next = { ...disk };
      const dirty = changed();
      // 端点与密钥不能分别取自两份冲突配置。
      for (const [url, key] of endpoints) {
        if ((dirty.includes(url) || dirty.includes(key)) && (disk[url] !== this.baseline[url] || disk[key] !== this.baseline[key])
          && (disk[url] !== this.settings[url] || disk[key] !== this.settings[key])) {
          throw new Error("端点设置在别处已变化，请重新加载后核对密钥。");
        }
      }
      for (const k of dirty) Object.assign(next, { [k]: this.settings[k] });
      const clearIndex = this.clearLegacyIndex;
      const migrated = this.sessionsMigrated || raw.sessionsMigrated === true;
      const draft = raw.chatDrafts, index = clearIndex ? undefined : raw.index;
      const write = dirty.length || draft || clearIndex || migrated !== this.savedMigration;
      const previous = { ...this.settings };
      if (write) {
        if (draft) await this.archiveDrafts(draft);
        const stored = { ...next };
        if (stored.useSecretStorage) {
          for (const [url, key, kind] of endpoints) {
            if (!this.supportsSecrets && stored[key]) throw new Error("当前版本无法写入 Obsidian 密钥库。");
            if (requireApiVersion("1.11.4") && this.app.secretStorage && (dirty.includes(key) || dirty.includes(url) || dirty.includes("useSecretStorage"))) {
              this.app.secretStorage.setSecret("cobrain-" + kind + "-" + fnv1a64(next[url]), next[key]);
            }
            stored[key] = "";
          }
        }
        await this.saveData({ settings: stored, sessionsMigrated: migrated, ...(index ? { index } : {}) });
      }
      for (const k of keys) if (this.settings[k] === previous[k]) Object.assign(this.settings, { [k]: next[k] });
      this.savedMigration = this.sessionsMigrated = migrated;
      this.legacyDrafts = undefined; this.legacyDataIndex = index;
      if (clearIndex) this.clearLegacyIndex = false;
      const scopeChanged = indexConfig(this.baseline) !== indexConfig(next);
      this.baseline = next;
      if (scopeChanged && this.indexer) {
        this.invalidateIndex();
        if (external || indexConfig(previous) !== indexConfig(next)) void this.cleanScope().catch(e => this.reportError(e));
      }
    });
    this.settingsQueue = run;
    return run;
  }
  // 恢复快照按设备区分，标识存在本机、不随库同步。1.8.7 以前没有这类存储，每次启动使用临时标识：
  // 合并照常，只是重启后找回中断写入的能力退化。
  private deviceId(): string {
    const key = "cobrain-device-id";
    const saved: unknown = requireApiVersion("1.8.7") ? this.app.loadLocalStorage(key) : null;
    if (validSessionId(saved)) return saved;
    const id = randomId("device");
    if (requireApiVersion("1.8.7")) this.app.saveLocalStorage(key, id);
    return id;
  }
  currentDocument(): TFile | null {
    const active = this.app.workspace.getActiveFile();
    if (active) this.lastDocumentPath = active.extension === "md" ? active.path : null;
    const file = this.lastDocumentPath ? this.app.vault.getAbstractFileByPath(this.lastDocumentPath) : null;
    return file instanceof TFile && file.extension === "md" ? file : null;
  }
  documentReference(file: TFile): MaterialReference {
    return { id: `document:${file.path}`, path: file.path, kind: "document", origin: "unknown" };
  }
  async createSession(): Promise<ChatSession> {
    const file = this.currentDocument();
    const session = newSession(file ? [this.documentReference(file)] : []);
    await this.sessions.save(session);
    return session;
  }
  async initialSession(viewType = VIEW_TYPE_COBRAIN_CHAT): Promise<ChatSession> {
    const legacy = viewType.match(/-(\d+)$/);
    const id = legacy && this.sessions.has(`legacy-${legacy[1]}`) ? `legacy-${legacy[1]}` : this.lastSessionId;
    if (id && this.sessions.has(id)) return this.sessions.get(id);
    const latest = this.sessions.list()[0];
    return latest ? this.sessions.get(latest.id) : this.createSession();
  }
  async rememberSession(id: string): Promise<void> {
    this.lastSessionId = id;
    if (requireApiVersion("1.8.7")) this.app?.saveLocalStorage?.("cobrain-last-session", id);
  }
  acquireSessionRequest(id: string): (() => void) | null {
    if (this.sessionRequests.has(id)) return null;
    const token = Symbol(id);
    this.sessionRequests.set(id, token);
    return () => {
      // 同步冲突会把活的会话分流到新 ID，请求锁跟随它直到这一轮真正结束。
      for (const [currentId, currentToken] of this.sessionRequests) if (currentToken === token) this.sessionRequests.delete(currentId);
    };
  }
  private sessionChanged(session: ChatSession, previousId: string): void {
    if (session.id !== previousId) {
      const token = this.sessionRequests.get(previousId);
      if (token) { this.sessionRequests.delete(previousId); this.sessionRequests.set(session.id, token); }
      const pending = this.sessionTimers.get(previousId);
      if (pending?.session === session) {
        window.clearTimeout(pending.timer); this.sessionTimers.delete(previousId);
        void this.persistSession(session, false).catch(e => this.reportError(e));
      }
      if (this.lastSessionId === previousId) {
        void this.rememberSession(session.id).catch(e => this.reportError(e));
      }
    }
    for (const view of this.chatViews()) {
      if (view.sessionId !== session.id) continue;
      if (session.id !== previousId) view.refreshSessionHeader();
      else void view.refreshStoredSession().catch(e => this.reportError(e));
    }
    void Promise.resolve(this.app.workspace.requestSaveLayout()).catch(e => this.reportError(e));
  }
  async persistSession(session: ChatSession, immediate = true): Promise<void> {
    if (!immediate) session.updatedAt = Date.now();
    if (session.title === "新对话") {
      const first = session.history.find(m => m.role === "user")?.content.trim();
      if (first) session.title = first.split("\n").find(Boolean)?.replace(/^>\s*/, "").slice(0, 50) || "新对话";
    }
    const pending = this.sessionTimers.get(session.id);
    if (pending) { window.clearTimeout(pending.timer); this.sessionTimers.delete(session.id); }
    if (immediate) await this.sessions.save(session);
    else {
      const id = session.id;
      const timer = window.setTimeout(() => {
        this.sessionTimers.delete(id);
        void this.sessions.save(session, true).catch(e => this.reportError(e));
      }, 450);
      this.sessionTimers.set(session.id, { timer, session });
    }
  }
  async flushSessions(): Promise<void> {
    for (const [id, { timer, session }] of this.sessionTimers) {
      this.sessionTimers.delete(id);
      window.clearTimeout(timer);
      await this.sessions.save(session);
    }

    await this.sessions.flush();
  }
  async deleteSession(id: string): Promise<void> {
    const views = this.chatViews().filter(view => view.sessionId === id);
    for (const view of views) view.stop();
    await Promise.all(views.map(view => view.waitForCompletion()));
    const pending = this.sessionTimers.get(id);
    if (pending) { window.clearTimeout(pending.timer); this.sessionTimers.delete(id); }
    try { await this.sessions.delete(id); }
    catch (e) {
      if (pending) await this.persistSession(pending.session, false);
      throw e;
    }
    if (this.lastSessionId === id) {
      this.lastSessionId = null;
      if (requireApiVersion("1.8.7")) this.app.saveLocalStorage("cobrain-last-session", null);
    }
    if (views.length) {
      const latest = this.sessions.list()[0];
      const replacement = latest ? await this.sessions.get(latest.id) : await this.createSession();
      for (const view of views) await view.replaceDeletedSession(id, replacement);
    }
  }
  private chatViews(): ChatView[] {
    const views: ChatView[] = [];
    this.app.workspace.iterateAllLeaves(leaf => { if (leaf.view instanceof ChatView) views.push(leaf.view); });
    return views;
  }
  async openSession(id: string, preferred?: ChatView): Promise<void> {
    const already = this.chatViews().find(v => v.sessionId === id);
    if (already) { await this.app.workspace.revealLeaf(already.leaf); return; }
    const view = preferred ?? this.chatViews()[0];
    if (view) {
      await view.openSession(await this.sessions.get(id));
      await this.app.workspace.revealLeaf(view.leaf);
    } else await this.openLeaf(await this.sessions.get(id));
  }
  async startConversation(preferred?: ChatView): Promise<void> {
    const session = await this.createSession();
    await this.openSession(session.id, preferred);
  }
  async openNewChatView(): Promise<void> {
    const session = await this.createSession();
    if (Platform.isMobile && this.chatViews().length) await this.openSession(session.id, this.chatViews()[0]);
    else await this.openLeaf(session);
  }
  private async openLeaf(session: ChatSession): Promise<WorkspaceLeaf | null> {
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) { new Notice("无法打开侧栏面板"); return null; }
    await leaf.setViewState({ type: VIEW_TYPE_COBRAIN_CHAT, state: { sessionId: session.id }, active: true });
    if (leaf.view instanceof ChatView) await leaf.view.openSession(session);
    await this.app.workspace.revealLeaf(leaf);
    return leaf;
  }
  async revealOrOpenChatView(): Promise<void> {
    const views = this.chatViews();
    const view = views.find(v => v.sessionId === this.lastSessionId) ?? views[0];
    if (view) await this.app.workspace.revealLeaf(view.leaf);
    else await this.openLeaf(await this.initialSession());
  }
  async activateChatView(): Promise<ChatView | null> {
    await this.revealOrOpenChatView();
    return this.chatViews().find(v => v.sessionId === this.lastSessionId) ?? this.chatViews()[0] ?? null;
  }
  private async quoteSelection(editor: Editor, ctx: MarkdownFileInfo, only = false): Promise<void> {
    const text = editor.getSelection();
    if (!text.trim() || !ctx.file) return;
    this.lastDocumentPath = ctx.file.path;
    const heading = findHeadingAbove(editor.getValue().split("\n"), editor.getCursor("from").line) ?? undefined;
    const meta = this.app.metadataCache.getFileCache(ctx.file)?.frontmatter;
    const author: unknown = meta?.author;
    const reference: MaterialReference = {
      id: `selection:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
      path: ctx.file.path, kind: "selection", origin: meta?.cobrain_generated === true ? "generated" : "unknown", text, heading,
      author: Array.isArray(author) ? author.join("、") : typeof author === "string" ? author : undefined,
      source: typeof meta?.source === "string" ? meta.source : undefined,
    };
    if (only) {
      const session = newSession([reference]);
      await this.sessions.save(session); await this.openSession(session.id); return;
    }
    const view = await this.activateChatView();
    const id = view?.sessionId;
    await view?.waitForCompletion();
    if (view && id === view.sessionId) view.attachSelection(reference);
    else new Notice("会话已切换，选文未添加。");
  }
  releaseSession(session: ChatSession, except?: ChatView): void {
    if (this.sessionTimers.has(session.id) || this.sessionRequests.has(session.id)) return;
    if (!this.chatViews().some(v => v !== except && v.sessionId === session.id)) this.sessions.release(session.id);
  }
  private async updateMaterialPaths(oldPath: string, path: string): Promise<void> {
    for (const id of this.sessions.referencing(oldPath)) {
      try {
        const session = await this.sessions.get(id);
        let changed = false;
        for (const material of session.materials) {
          if (material.path === oldPath || material.path.startsWith(`${oldPath}/`)) {
            material.path = path + material.path.slice(oldPath.length);
            if (material.kind === "document") material.id = `document:${material.path}`;
            changed = true;
          }
        }
        const sources = session.sources.map(source => source === oldPath || source.startsWith(`${oldPath}/`) ? path + source.slice(oldPath.length) : source);
        if (sources.some((p, i) => p !== session.sources[i])) { session.sources = sources; changed = true; }
        if (changed) await this.persistSession(session);
        this.releaseSession(session);
      } catch (e) { this.reportError(e); }
    }
    for (const view of this.chatViews()) view.refreshSessionHeader();
  }

  chatConfigProblem(): string | null {
    const s = this.settings;
    return !s.llmBaseUrl || !s.llmKey || !s.llmModel ? "请先在设置的「对话」中配置对话模型的地址、密钥和模型名称。" : null;
  }
  embedConfigProblem(): string | null {
    const s = this.settings;
    return !s.embedBaseUrl || !s.embedKey || !s.embedModel ? "请先在「资料检索」中配置嵌入端点。" : null;
  }
  openPluginSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (!setting) { new Notice("请在设置 → 第三方插件 → Cobrain 中配置"); return; }
    setting.open(); setting.openTabById(this.manifest.id);
  }
  private invalidateIndex(): void {
    this.indexEpoch++;
    this.indexer.invalidate();
    if (!this.settings.indexEnabled) this.indexer.resume();
    for (const path of [...this.modifyTimers.keys()]) this.clearModifyTimer(path);
  }
  resumeAutoIndex(): void {
    this.indexer?.resume();
  }
  async whenIndexReady(): Promise<void> {
    if (this.disposed || !this.settings.indexEnabled) return;
    const key = JSON.stringify([identity(this.settings), this.settings.indexConversations]);
    if (this.indexReady && this.loadedIdentity && (this.loadedIdentity !== key || (Platform.isMobile && await this.indexStore.changed()))) {
      await this.indexReady;
      this.indexReady = null;
    }
    if (!this.indexReady) {
      this.loadedIdentity = key;
      this.indexReady = this.enqueueIndexOperation(() => this.loadIndex()).catch(e => { this.indexReady = null; throw e; });
    }
    await this.indexReady;
  }
  private async loadIndex(): Promise<void> {
    await new Promise<void>(resolve => this.app.workspace.onLayoutReady(resolve));
    if (this.disposed) return;
    await this.indexStore.load({ expected: identity(this.settings), legacyDataIndex: this.legacyDataIndex });
    if (this.disposed) return;
    if (this.indexStore.skipped) new Notice("部分索引损坏或无法确认模型和端点，已停用。请在桌面端重建。");
    for (const path of this.store.allPaths()) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || !shouldIndexPath(path, this.settings)
        || (!this.settings.indexConversations && this.indexStore.isConversation(path)) || (!Platform.isMobile && file.stat.mtime !== this.store.getMtime(path))) {
        this.store.removeFile(path);
        if (!Platform.isMobile) await this.indexStore.removeFile(path);
      }
    }
  }
  private async cleanScope(): Promise<void> {
    await this.enqueueIndexOperation(async () => {
      const keep = (path: string, conversation = this.indexStore.isConversation(path)) =>
        (!conversation || this.settings.indexConversations) && shouldIndexPath(path, this.settings)
        && this.app.vault.getAbstractFileByPath(path) instanceof TFile;
      for (const path of this.store.allPaths()) if (!keep(path)) this.store.removeFile(path);
      if (!Platform.isMobile) await this.indexStore.prune(keep);
    });
    await this.dropLegacyIndex();
  }
  async indexScopeChanged(): Promise<void> {
    this.invalidateIndex();
    await this.saveSettings();
    await this.cleanScope();
    this.indexReady = null;
  }
  async resetIndexForEmbedModelChange(): Promise<void> {
    this.invalidateIndex();
    this.indexer.resume();
    await this.enqueueIndexOperation(async () => { this.store.deserialize(null); await this.indexStore.clearAll(); });
    await this.dropLegacyIndex();
    this.indexReady = null;
  }
  rebuildIndex(): Promise<void> {
    if (!this.rebuilding) this.rebuilding = this.rebuild().finally(() => { this.rebuilding = undefined; });
    return this.rebuilding;
  }
  private async rebuild(): Promise<void> {
    if (Platform.isMobile) { new Notice("请在桌面端重建索引。"); return; }
    if (!this.settings.indexEnabled || !parseFolders(this.settings.indexIncludeFolders).length) {
      new Notice("请在「资料检索」中启用检索并填写允许索引的目录。"); return;
    }
    const problem = this.embedConfigProblem();
    if (problem) { new Notice(problem); return; }
    const valid = this.indexGuard();
    await this.whenIndexReady();
    await this.enqueueIndexOperation(async () => {
      if (valid()) await this.indexer.reindexAll(this.indexStore, this.settings.embedModel);
    });
    if (valid()) await this.dropLegacyIndex();
  }
  private indexGuard(): () => boolean {
    const epoch = this.indexEpoch, config = indexConfig(this.settings);
    return () => !this.disposed && epoch === this.indexEpoch && config === indexConfig(this.settings);
  }
  async searchNotes(query: string, scope: RetrievalScope, active: () => boolean = () => true,
    report: (message: string) => void = () => undefined): Promise<QueryHit[]> {
    if (!this.settings.indexEnabled || !parseFolders(this.settings.indexIncludeFolders).length) {
      throw new Error("请在「资料检索」中启用检索、指定允许目录并在桌面建立索引。也可以直接添加文档。");
    }
    const problem = this.embedConfigProblem();
    if (problem) throw new Error(problem);
    const guard = this.indexGuard();
    const s = this.settings;
    const { rerankEnabled, rerankModel, rerankBaseUrl, rerankKey } = s;
    const valid = () => active() && guard() && s.rerankEnabled === rerankEnabled && s.rerankModel === rerankModel
      && s.rerankBaseUrl === rerankBaseUrl && s.rerankKey === rerankKey;
    const current = (path: string) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return file instanceof TFile && (s.indexConversations || !this.indexStore.isConversation(path))
        && (Platform.isMobile || file.stat.mtime === this.store.getMtime(path));
    };
    const messages: string[] = [];
    const hits = await this.retriever.retrieve(query, 30, scope, {
      active: valid, current, warn: warning => messages.push(warning),
    });
    if (!valid()) return [];
    const verified = new Map<string, number>();
    const fresh = (hit: QueryHit) => {
      const file = this.app.vault.getAbstractFileByPath(hit.path);
      return current(hit.path) && this.store.contains(hit) && (!verified.has(hit.path)
        || (file instanceof TFile && verified.get(hit.path) === file.stat.mtime));
    };
    let ranked = hits.filter(fresh);
    if (rerankEnabled && ranked.length > 1 && Platform.isMobile) {
      // 移动端的同步时间可能与桌面不同。发送前确认旧片段仍属于当前文件。
      for (const hit of ranked) {
        if (!valid()) return [];
        const file = this.app.vault.getAbstractFileByPath(hit.path);
        if (!(file instanceof TFile)) continue;
        const stamp = file.stat.mtime;
        try {
          if (fnv1a64(await this.app.vault.cachedRead(file)) === this.store.getHash(hit.path)) verified.set(hit.path, stamp);
        } catch { /* 未能验证的片段不外发 */ }
      }
      if (!valid()) return [];
      ranked = ranked.filter(hit => verified.has(hit.path) && fresh(hit));
      if (ranked.length < hits.length) messages.push("已跳过未能核对版本的笔记");
    }
    if (rerankEnabled && ranked.length > 1) {
      try {
        const order = await rerank(s, query, ranked.map(hit => hit.text));
        ranked = order.map(index => ranked[index]);
        messages.push("已重排");
      } catch (e) {
        messages.push((e instanceof Error ? e.message : "重排失败") + "，保留原排序");
      }
    }
    if (!valid()) return [];
    report(messages.join("。"));
    return ranked.filter(fresh).slice(0, 8);
  }
  openRetrievalTest(): void { new RetrievalModal(this.app, this).open(); }
  async indexSummary() {
    const summary = await this.indexStore.summary();
    return { ...summary, legacy: summary.legacy || !!this.legacyDataIndex };
  }
  async showIndexStatus(): Promise<void> {
    if (this.settings.indexEnabled) await this.whenIndexReady();
    const status = this.indexer.getStatus();
    new IndexStatusModal(this.app, {
      ...status, indexedFiles: this.store.allPaths().length, chunks: this.store.entryCount(),
      embedModel: this.settings.embedModel || "未配置",
    }).open();
  }
  private scheduleReindex(file: TFile): void {
    if (!shouldIndexPath(file.path, this.settings) || this.embedConfigProblem() || this.indexer.pausedReason()) return;
    const path = file.path, valid = this.indexGuard();
    this.clearModifyTimer(path);
    this.modifyTimers.set(path, window.setTimeout(() => {
      this.modifyTimers.delete(path);
      if (!valid() || file.path !== path || this.indexer.pausedReason()) return;
      void this.whenIndexReady().then(() => this.enqueueIndexOperation(async () => {
        if (valid() && file.path === path && !this.indexer.pausedReason()) await this.indexer.onModify(file, this.indexStore);
      })).catch(e => {
        this.indexer.recordFailure(path, e);
        if (e instanceof IndexEndpointError) {
          for (const pending of [...this.modifyTimers.keys()]) this.clearModifyTimer(pending);
          if (this.indexer.pause(e.message)) {
            console.error("Cobrain", e);
            new Notice(`自动索引已暂停：${e.message}。修复嵌入配置或充值后，请手动重建索引以恢复。`, 10000);
          }
          return;
        }
        this.reportError(e);
      });
    }, AUTO_INDEX_IDLE_MS));
  }
  private clearModifyTimer(path: string): void {
    const timer = this.modifyTimers.get(path);
    if (timer) window.clearTimeout(timer);
    this.modifyTimers.delete(path);
  }
  private enqueueIndexOperation<T>(op: () => Promise<T>): Promise<T> {
    const run = this.indexQueue.catch(() => undefined).then(op);
    this.indexQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  reportError(e: unknown): void {
    console.error("Cobrain", e);
    new Notice(e instanceof Error ? e.message : String(e), 8000);
  }
  onunload(): void {
    this.disposed = true;
    this.saveSettingsDebounced.cancel();
    for (const timer of this.modifyTimers.values()) window.clearTimeout(timer);
    this.modifyTimers.clear();
    for (const view of this.chatViews()) view.stop();
    void this.flushSessions().catch(e => this.reportError(e));
    void this.saveSettings().catch(e => this.reportError(e));
  }
}

class IndexStatusModal extends Modal {
  constructor(
    app: App,
    private status: {
      indexedFiles: number;
      chunks: number;
      embedModel: string;
      running: boolean;
      lastChangedAt: number | null;
      lastFullReindexAt: number | null;
      pausedReason: string | null;
      failures: IndexFailure[];
    },
  ) { super(app); }

  onOpen() {
    const { contentEl } = this;
    const fmt = (ts: number | null) => ts ? new Date(ts).toLocaleString() : "本次启动后暂无记录";
    const state = this.status.running
      ? "正在索引"
      : this.status.pausedReason ? `自动索引已暂停（${this.status.pausedReason}）` : "空闲";
    contentEl.createEl("h3", { text: "索引状态" });
    contentEl.createEl("p", {
      text: Platform.isMobile ? "本设备：移动端（只读检索，不写索引）" : "本设备：桌面端（索引写入方）",
    });
    contentEl.createEl("p", { text: `状态：${state}` });
    contentEl.createEl("p", { text: `嵌入模型：${this.status.embedModel}` });
    contentEl.createEl("p", { text: `已索引笔记：${this.status.indexedFiles} 篇` });
    contentEl.createEl("p", { text: `分片数量：${this.status.chunks} 个` });
    contentEl.createEl("p", { text: `最近更新：${fmt(this.status.lastChangedAt)}` });
    contentEl.createEl("p", { text: `最近全量重建：${fmt(this.status.lastFullReindexAt)}` });

    contentEl.createEl("h4", { text: "最近失败" });
    if (!this.status.failures.length) {
      contentEl.createEl("p", { text: "无" });
      return;
    }
    for (const f of this.status.failures.slice(0, 10)) {
      const row = contentEl.createDiv({ cls: "cobrain-index-failure" });
      row.createDiv({ text: `${new Date(f.at).toLocaleString()} · ${f.path}`, cls: "cobrain-index-failure-title" });
      row.createDiv({ text: f.message, cls: "cobrain-index-failure-message" });
    }
  }

  onClose() { this.contentEl.empty(); }
}
