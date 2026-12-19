import { App, TFile, Notice } from "obsidian";
import { IndexEndpointError, IndexRateLimitError, type Embedder } from "./embedder";
import { VectorStore } from "./vectorStore";
import { chunkMarkdown } from "./chunker";
import { fnv1a64 } from "../util/hash";
import { identity, type IndexStore } from "./indexStore";
import { indexConfig, allowedIndexPath, type IndexScopeSettings } from "./scope";

export type IndexFileResult = "saved" | "removed" | "unchanged";
export interface IndexFailure { path: string; message: string; at: number; }

// 文件并发允许读写与网络请求重叠。发送频率由嵌入端点统一控制。
export const REINDEX_CONCURRENCY = 4;
export interface IndexStatus {
  running: boolean;
  lastChangedAt: number | null;
  lastFullReindexAt: number | null;
  pausedReason: string | null;
  failures: IndexFailure[];
}

export const shouldIndexPath = allowedIndexPath;

export class Indexer {
  private running = false; // 防「重建索引」重入：两个全量重建并发会互踩 store 与分片写
  private lastChangedAt: number | null = null;
  private lastFullReindexAt: number | null = null;
  private paused: { reason: string; endpoint: string } | null = null;
  private failures: IndexFailure[] = [];
  constructor(
    private app: App,
    private embedder: Embedder,
    private store: VectorStore,
    private settings: IndexScopeSettings,
    private active: () => boolean = () => true,
  ) {}

  private epoch = 0;
  invalidate(): void { this.epoch++; }
  private guard(): () => boolean {
    const epoch = this.epoch, config = indexConfig(this.settings);
    return () => this.active() && epoch === this.epoch && config === indexConfig(this.settings);
  }
  private async indexFile(file: TFile, persist: IndexStore, force: boolean): Promise<IndexFileResult> {
    const { path } = file, mtime = file.stat.mtime, active = this.guard();
    const valid = () => active() && file.path === path && file.stat.mtime === mtime
      && (!this.app.vault.getAbstractFileByPath || this.app.vault.getAbstractFileByPath(path) === file)
      && shouldIndexPath(path, this.settings);
    const remove = async (): Promise<IndexFileResult> => {
      this.store.removeFile(path);
      await persist.removeFile(path);
      this.markChanged(path);
      return "removed";
    };
    if (!shouldIndexPath(path, this.settings)) return remove();
    if (!valid()) return "removed";
    const content = await this.app.vault.cachedRead(file);
    if (!valid()) return "removed";
    // 改名移出会话记录目录后也要尊重导出文件的标记。
    const conversation = /^---\r?\n/.test(content)
      && /^cobrain_kind:\s*["']?conversation["']?\s*$/m.test(content.split(/\r?\n---\s*(?:\r?\n|$)/, 1)[0]);
    if (conversation && !this.settings.indexConversations) return remove();
    const hash = fnv1a64(content), unchanged = this.store.getHash(path) === hash;
    const staged = new VectorStore();
    if (!force && unchanged) {
      if (this.store.getMtime(path) === mtime) return "unchanged";
      staged.adopt(path, this.store);
      staged.setMtime(path, mtime);
    } else {
      const chunks = chunkMarkdown(content);
      if (!chunks.length) return remove();
      // 新向量落盘成功前保留旧分片，避免嵌入失败或编辑中止时丢失已有索引。
      let vectors: number[][];
      try { vectors = await this.embedder.embedDocuments(chunks.map(c => c.text), valid); }
      catch (e) { if (!valid()) return "removed"; throw e; }
      if (!valid()) return "removed";
      if (vectors.length !== chunks.length) throw new Error("嵌入返回数量不匹配。");
      staged.setFile(path, mtime, chunks.map((c, i) => ({ text: c.text, heading: c.heading, vector: vectors[i] })));
      staged.setHash(path, hash);
    }
    await persist.saveFile(path, staged, identity(this.settings), valid, conversation);
    if (!valid()) return "removed";
    this.store.adopt(path, staged);
    this.markChanged(path);
    return "saved";
  }

  private markChanged(path: string): void {
    this.lastChangedAt = Date.now();
    this.failures = this.failures.filter(f => f.path !== path);
  }

  recordChange(path: string): void {
    this.markChanged(path);
  }

  recordFailure(path: string, e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.failures = [{ path, message, at: Date.now() }, ...this.failures.filter(f => f.path !== path)].slice(0, 20);
  }

  private endpointKey(): string {
    return JSON.stringify([this.settings.embedBaseUrl ?? "", this.settings.embedKey ?? "", this.settings.embedModel ?? ""]);
  }

  pausedReason(): string | null {
    if (this.paused && this.paused.endpoint !== this.endpointKey()) this.paused = null;
    return this.paused?.reason ?? null;
  }

  pause(reason: string): boolean {
    const endpoint = this.endpointKey();
    if (this.paused && this.paused.endpoint === endpoint) return false;
    this.paused = { reason, endpoint };
    return true;
  }

  resume(): void {
    this.paused = null;
  }

  getStatus(): IndexStatus {
    return {
      running: this.running,
      lastChangedAt: this.lastChangedAt,
      lastFullReindexAt: this.lastFullReindexAt,
      pausedReason: this.pausedReason(),
      failures: [...this.failures],
    };
  }

  // 只并发计算不同文件。新分片落盘成功前保留旧分片。
  async reindexAll(persist: IndexStore, embedModel: string, opts: { force?: boolean } = {}): Promise<void> {
    if (this.running) { new Notice("索引正在进行中，请稍候…"); return; }
    this.running = true;
    this.resume();
    let notice: Notice | undefined;
    let timer: number | undefined;
    try {
      const active = this.guard();
      const files = this.app.vault.getMarkdownFiles().filter(f => shouldIndexPath(f.path, this.settings));
      const present = new Set(files.map(f => f.path));
      for (const p of this.store.allPaths()) {
        if (!active()) return;
        if (!present.has(p)) { this.store.removeFile(p); await persist.removeFile(p); }
      }
      let done = 0;
      let failed = 0;
      let cursor = 0;
      let stopped: IndexRateLimitError | IndexEndpointError | undefined;
      notice = new Notice("索引中… 0/" + files.length, 0);
      let lastMessage = "";
      const progress = () => {
        const seconds = Math.ceil(((this.embedder.cooldownUntil ?? 0) - Date.now()) / 1000);
        const prefix = seconds > 0 ? `嵌入限流，${seconds} 秒后自动续建` : "索引中…";
        const message = `${prefix} ${done}/${files.length}`;
        if (message !== lastMessage) notice?.setMessage(message);
        lastMessage = message;
      };
      if (this.embedder.cooldownUntil !== undefined) timer = window.setInterval(progress, 1000);
      const worker = async (): Promise<void> => {
        for (;;) {
          if (stopped) return;
          const f = files[cursor++];
          if (!f || !active()) return;
          try {
            await this.indexFile(f, persist, opts.force === true);
          } catch (e) {
            failed++;
            this.recordFailure(f.path, e);
            // 持续限流与端点级不可恢复错误影响整个端点，避免把队列里的每一篇都记成失败。
            if (e instanceof IndexRateLimitError || e instanceof IndexEndpointError) { stopped = e; return; }
            console.error(`索引失败：${f.path}`, e);
          }
          done++;
          progress();
        }
      };
      const results = await Promise.allSettled(Array.from({ length: Math.min(REINDEX_CONCURRENCY, files.length) }, worker));
      for (const result of results) if (result.status === "rejected") throw result.reason;
      if (!active()) return;
      if (stopped) {
        if (stopped instanceof IndexEndpointError) {
          this.pause(stopped.message);
          new Notice(`索引已暂停，已保留进度。${stopped.message}。修复嵌入配置或充值后，请再次手动重建。`, 10000);
        } else {
          new Notice(`索引已停止，已保留进度。${stopped.message}再次重建会跳过已完成的笔记。`, 10000);
        }
        return;
      }
      await persist.finalize(embedModel);
      this.lastFullReindexAt = Date.now();
      new Notice(
        failed ? `索引完成：${files.length} 篇，${failed} 篇失败（见控制台）` : `索引完成：${files.length} 篇`,
      );
    } finally {
      if (timer !== undefined) window.clearInterval(timer);
      this.running = false;
      notice?.hide();
    }
  }

  // 增量：单文件变更/删除。onModify 透传 changed，供调用方决定是否落分片。
  async onModify(file: TFile, persist: IndexStore): Promise<IndexFileResult> {
    return this.indexFile(file, persist, false);
  }
  onDelete(path: string): void {
    this.store.removeFile(path);
    this.markChanged(path);
  }
}
