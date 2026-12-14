import { App, PluginManifest, Platform, normalizePath } from "obsidian";
import { VectorStore } from "./vectorStore";
import { fnv1a64 } from "../util/hash";

// 索引分片持久化：index/<hash64(path)>.json 每篇一片 + index/meta.json({v,embedModel})。
// 改一篇只写它的分片(消灭整份重写)；移动端只读——所有写方法 no-op，杜绝双写冲突。
const META = "meta.json";
const SHARD_V = 4;
export type Identity = { embedModel: string; endpoint: string };
type Meta = Identity & { v: number; dimension: number; batch: string; revision: string };
export function identity(s: { embedModel?: string; embedBaseUrl?: string }): Identity {
  return { embedModel: s.embedModel ?? "", endpoint: fnv1a64((s.embedBaseUrl ?? "").replace(/\/+$/, "")) };
}
const unique = () => Date.now().toString(36) + Math.random().toString(36).slice(2);

export class IndexStore {
  constructor(
    private app: App,
    private manifest: PluginManifest,
    private store: VectorStore,
    private readOnly = Platform.isMobile,
  ) {}

  private get adapter() { return this.app.vault.adapter; }
  private base(): string { return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`; }
  private dir(): string { return normalizePath(`${this.base()}/index`); }
  private metaPath(): string { return normalizePath(`${this.dir()}/${META}`); }
  private legacyPath(): string { return normalizePath(`${this.base()}/index.json`); }
  private shardName(path: string): string { return `${fnv1a64(path)}.json`; }
  private shardPath(path: string): string { return normalizePath(`${this.dir()}/${this.shardName(path)}`); }

  private meta?: Meta;
  private conversations = new Set<string>();
  isConversation(path: string): boolean { return this.conversations.has(path); }
  private seenRevision?: string;
  private retryAfter = 0;
  private writes: Promise<void> = Promise.resolve();
  skipped = 0;
  private async metadata(): Promise<Meta | undefined> {
    if (!await this.adapter.exists(this.metaPath())) return;
    try {
      const meta = JSON.parse(await this.adapter.read(this.metaPath())) as Meta;
      if (meta.v === SHARD_V && meta.embedModel && meta.endpoint && meta.batch && meta.revision
        && Number.isSafeInteger(meta.dimension) && meta.dimension > 0) return meta;
    } catch { /* 不使用无法确认来源的分片 */ }
  }
  // 只统计磁盘分片，避免打开设置触发整库加载或过期分片清理。
  async summary(): Promise<{ files: number; dimension?: number; legacy: boolean }> {
    const entries = await this.adapter.exists(this.dir()) ? (await this.adapter.list(this.dir())).files : [];
    const files = entries.filter(p => p.endsWith(".json") && p !== this.metaPath()).length;
    return { files, dimension: (await this.metadata())?.dimension, legacy: await this.adapter.exists(this.legacyPath()) };
  }
  async changed(): Promise<boolean> {
    // 同步可能先送来元数据。版本变更立即刷新，损坏或迟到的分片限频重读。
    return (await this.metadata())?.revision !== this.seenRevision || (this.skipped > 0 && Date.now() >= this.retryAfter);
  }
  async load(opts: { expected?: Identity; legacyDataIndex?: unknown } = {}): Promise<string | undefined> {
    this.conversations.clear();
    this.store.deserialize(null);
    this.skipped = 0;
    const meta = await this.metadata();
    this.seenRevision = meta?.revision;
    this.retryAfter = Date.now() + 60_000;
    this.meta = meta;
    if (!meta || (opts.expected && (meta.embedModel !== opts.expected.embedModel || meta.endpoint !== opts.expected.endpoint))) {
      if (meta || opts.legacyDataIndex || await this.adapter.exists(this.legacyPath()) || await this.adapter.exists(this.dir())) this.skipped++;
      this.meta = undefined;
      return;
    }
    const files = (await this.adapter.list(this.dir())).files.filter(p => p.endsWith(".json") && p !== this.metaPath());
    let cursor = 0;
    const worker = async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        try {
          const shard = JSON.parse(await this.adapter.read(file)) as Meta & { conversation: boolean } & Parameters<VectorStore["deserializeFile"]>[0];
          if (typeof shard.conversation !== "boolean" || !shard.path || this.shardPath(shard.path) !== file || shard.batch !== meta.batch || shard.v !== meta.v
            || shard.endpoint !== meta.endpoint || shard.embedModel !== meta.embedModel || shard.dimension !== meta.dimension
            || !shard.revision || !Number.isFinite(shard.mtime) || !shard.hash) throw new Error("索引分片来源不符");
          this.store.deserializeFile(shard);
          if (shard.conversation) this.conversations.add(shard.path);
        } catch { this.skipped++; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(files.length, 4) }, worker));
    return meta.embedModel;
  }

  // 文件间可并发计算。磁盘提交串行，首批只初始化一份元数据，写成功才对查询可见。
  saveFile(path: string, staged: VectorStore, model: Identity, valid: () => boolean, conversation = false): Promise<void> {
    const run = this.writes.then(async () => {
      if (this.readOnly || !valid()) return;
      const dimension = staged.dimension(), sf = staged.serializeFile(path);
      if (!sf || !model.embedModel) throw new Error("缺少模型或分片。");
      if (this.meta && (this.meta.endpoint !== model.endpoint || this.meta.embedModel !== model.embedModel
        || this.meta.dimension !== dimension)) throw new Error("索引与当前嵌入配置不符，请清空后重建。");
      const meta: Meta = { ...model, v: SHARD_V, dimension, batch: this.meta?.batch ?? unique(), revision: unique() };
      await this.ensureDir(this.dir());
      if (!valid()) return;
      await this.adapter.write(this.shardPath(path), JSON.stringify({ ...sf, ...meta, conversation }));
      if (conversation) this.conversations.add(path);
      else this.conversations.delete(path);
      this.meta = meta;
      await this.adapter.write(this.metaPath(), JSON.stringify(meta));
      if (!valid()) await this.removeFile(path);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
  async removeFile(path: string): Promise<void> {
    if (this.readOnly) return;
    this.conversations.delete(path);
    // 旧格式的所有原文都在一个文件中，不能只删除对应的新分片。
    if (await this.adapter.exists(this.legacyPath())) await this.adapter.remove(this.legacyPath());
    const p = this.shardPath(path);
    if (await this.adapter.exists(p)) { await this.adapter.remove(p); await this.bump(); }
  }
  private async bump(): Promise<void> {
    const meta = this.meta ?? await this.metadata();
    if (!meta) return;
    this.meta = { ...meta, revision: unique() };
    await this.adapter.write(this.metaPath(), JSON.stringify(this.meta));
  }
  async finalize(_embedModel: string): Promise<void> {
    const paths = new Set(this.store.allPaths());
    await this.prune(path => paths.has(path));
  }
  async prune(keep: (path: string, conversation: boolean) => boolean): Promise<void> {
    if (this.readOnly) return;
    if (await this.adapter.exists(this.legacyPath())) await this.adapter.remove(this.legacyPath());
    if (!await this.adapter.exists(this.dir())) return;
    let changed = false;
    for (const p of (await this.adapter.list(this.dir())).files) {
      if (!p.endsWith(".json") || p === this.metaPath()) continue;
      const raw = await this.adapter.read(p);
      let path = "", conversation = false;
      try {
        const shard = JSON.parse(raw) as { path: string; conversation?: boolean };
        path = shard.path;
        // 无类型标识的旧索引不能证明不含会话导出。
        conversation = shard.conversation !== false;
      } catch { /* 移除残片 */ }
      if (typeof path === "string" && path && keep(path, conversation) && this.shardPath(path) === p) continue;
      await this.adapter.remove(p); changed = true;
    }
    if (changed) await this.bump();
  }
  async clearAll(): Promise<void> {
    if (this.readOnly) return;
    this.meta = undefined;
    this.conversations.clear();
    if (await this.adapter.exists(this.legacyPath())) await this.adapter.remove(this.legacyPath());
    if (await this.adapter.exists(this.dir())) await this.adapter.rmdir(this.dir(), true);
    if (await this.adapter.exists(this.dir())) throw new Error("索引目录仍存在，请检查文件权限。");
  }

  private async ensureDir(dir: string): Promise<void> {
    const parts = normalizePath(dir).split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!(await this.adapter.exists(cur))) await this.adapter.mkdir(cur);
    }
  }
}
