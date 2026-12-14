import { keywordSearch } from "./hybrid";
import { quantizeToBytes, dotQuantized, int8ToBase64, int8FromBase64 } from "../util/quantize";

export interface Entry { path: string; chunkIdx: number; text: string; heading: string; q: Int8Array; scale: number; }
export interface QueryHit { path: string; text: string; heading: string; score: number; }
interface ChunkInput { text: string; heading: string; vector: number[]; }
// 磁盘存储格式：向量量化为 int8(base64)，体积约为 float64 JSON 的 1/15
interface StoredEntry { path: string; chunkIdx: number; text: string; heading: string; scale: number; q: string; }

// 大库检索分批让出主线程：超过阈值后每批 await 一次，避免一次性同步点积卡死 UI。
const QUERY_YIELD_THRESHOLD = 8000;
const QUERY_BATCH = 2000;
function yieldToMain(): Promise<void> {
  return new Promise(r => window.setTimeout(r, 0));
}

// 反序列化单条 entry 到内存量化表示：q(base64)→Int8Array；旧 vector(float 数组)→量化转入。
function toMemoryVector(e: Record<string, unknown>): { q: Int8Array; scale: number } {
  if (typeof e.q === "string") {
    return { q: int8FromBase64(e.q), scale: (e.scale as number) ?? 0 };
  }
  const r = quantizeToBytes((e.vector as number[]) ?? []);
  return { q: r.bytes, scale: r.scale };
}

export class VectorStore {
  // 运行时索引：向量以 int8(Int8Array)+scale 常驻，而非 float64，内存约降 8 倍。
  private files = new Map<string, Entry[]>();
  private mtimes: Record<string, number> = {};
  // 每文件内容哈希：用于跳过「内容没变」的重嵌（见 Indexer.indexFile）
  private hashes: Record<string, string> = {};

  setFile(path: string, mtime: number, chunks: ChunkInput[]): void {
    const entries = chunks.map((c, i) => {
      if (!c.vector.length || !c.vector.every(Number.isFinite)) throw new Error("无效向量。");
      const { scale, bytes } = quantizeToBytes(c.vector);
      return { path, chunkIdx: i, text: c.text, heading: c.heading, q: bytes, scale };
    });
    this.checkDimensions(entries);
    this.files.set(path, entries);
    delete this.hashes[path];
    this.mtimes[path] = mtime;
  }

  removeFile(path: string): void {
    this.files.delete(path);
    delete this.mtimes[path];
    delete this.hashes[path];
  }

  // 改名/移动：把某篇的条目/mtime/hash 整体改键到新路径（内容没变，不重嵌）。
  renameFile(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const entries = this.files.get(oldPath);
    if (!entries) return;
    this.files.delete(oldPath);
    this.files.set(newPath, entries.map(e => ({ ...e, path: newPath })));
    if (oldPath in this.mtimes) { this.mtimes[newPath] = this.mtimes[oldPath]; delete this.mtimes[oldPath]; }
    if (oldPath in this.hashes) { this.hashes[newPath] = this.hashes[oldPath]; delete this.hashes[oldPath]; }
  }

  getMtime(path: string): number | null {
    return path in this.mtimes ? this.mtimes[path] : null;
  }

  setMtime(path: string, mtime: number): void {
    this.mtimes[path] = mtime;
  }

  getHash(path: string): string | null {
    return path in this.hashes ? this.hashes[path] : null;
  }

  setHash(path: string, hash: string): void {
    this.hashes[path] = hash;
  }

  // 两路搜索异步完成，先返回的片段可能已经被后来的分片替换。
  contains(hit: QueryHit): boolean {
    return this.files.get(hit.path)?.some(entry => entry.text === hit.text && entry.heading === hit.heading) ?? false;
  }

  async keywords(query: string, k: number, allowed: (path: string) => boolean, valid: () => boolean): Promise<QueryHit[]> {
    const snapshot = new Map(this.files);
    const hits = await keywordSearch(query, snapshot, k, allowed, valid);
    return hits.filter(hit => this.files.get(hit.path) === snapshot.get(hit.path) && allowed(hit.path));
  }

  async query(vector: number[], k: number, minScore = -Infinity, allowed?: (path: string) => boolean): Promise<QueryHit[]> {
    if (k <= 0) return [];
    const hits: QueryHit[] = [];
    let scanned = 0;
    const big = this.entryCount() > QUERY_YIELD_THRESHOLD;
    const snapshot = new Map(this.files);
    for (const [path, entries] of snapshot) {
      if (allowed && !allowed(path)) continue;
      let best: Entry | undefined, score = -Infinity;
      for (const e of entries) {
        const value = dotQuantized(vector, e.q, e.scale);
        if (value > score) { best = e; score = value; }
        if (big && ++scanned % QUERY_BATCH === 0) await yieldToMain();
      }
      if (!best || score < minScore || (hits.length === k && score <= hits[k - 1].score)) continue;
      hits.push({ path, text: best.text, heading: best.heading, score });
      hits.sort((a, b) => b.score - a.score);
      if (hits.length > k) hits.pop();
    }
    return hits.filter(h => this.files.get(h.path) === snapshot.get(h.path) && (!allowed || allowed(h.path)));
  }

  dimension(): number {
    const first = this.files.values().next().value;
    return first?.[0]?.q.length ?? 0;
  }
  private checkDimensions(entries: Entry[]): void {
    const dim = this.dimension() || entries[0]?.q.length;
    if (!dim || entries.some(e => e.q.length !== dim)) throw new Error("嵌入维度不一致，请重建索引。");
  }
  adopt(path: string, source: VectorStore): void {
    const entries = source.files.get(path);
    if (!entries) throw new Error("没有可写入的分片。");
    this.checkDimensions(entries);
    this.files.set(path, entries);
    this.mtimes[path] = source.mtimes[path];
    this.hashes[path] = source.hashes[path];
  }

  serialize(): { v: number; entries: StoredEntry[]; mtimes: Record<string, number>; hashes: Record<string, string> } {
    const entries = [...this.files.values()].flat().map((e): StoredEntry => ({
      path: e.path, chunkIdx: e.chunkIdx, text: e.text, heading: e.heading, scale: e.scale, q: int8ToBase64(e.q),
    }));
    return { v: 2, entries, mtimes: this.mtimes, hashes: this.hashes };
  }

  // 兼容两种 entry：带 q(base64) 是 v2 量化格式，回到 Int8Array；带 vector(数组) 是旧 float64，量化转入。
  deserialize(
    data: { entries?: unknown[]; mtimes?: Record<string, number>; hashes?: Record<string, string> } | null,
  ): void {
    const raw = (data?.entries ?? []) as Array<Record<string, unknown>>;
    const groups = new Map<string, unknown[]>();
    for (const entry of raw) {
      const path = entry.path as string;
      if (!groups.has(path)) groups.set(path, []);
      groups.get(path)!.push(entry);
    }
    const next = new VectorStore();
    for (const [path, entries] of groups) next.deserializeFile({ path, entries, mtime: data?.mtimes?.[path], hash: data?.hashes?.[path] });
    this.files = next.files; this.mtimes = next.mtimes; this.hashes = next.hashes;
  }

  // 单篇分片序列化：entries 省去 path(在顶层)以减小体积；该篇无条目返回 null。
  serializeFile(path: string): { path: string; mtime: number; hash: string; entries: Omit<StoredEntry, "path">[] } | null {
    const es = this.files.get(path) ?? [];
    if (!es.length) return null;
    const entries = es.map(e => ({ chunkIdx: e.chunkIdx, text: e.text, heading: e.heading, scale: e.scale, q: int8ToBase64(e.q) }));
    return { path, mtime: this.mtimes[path] ?? 0, hash: this.hashes[path] ?? "", entries };
  }

  // 整片验证完成后再替换，损坏的尾项不会留下半片结果。
  deserializeFile(payload: { path: string; mtime?: number; hash?: string; entries?: unknown[]; dimension?: number }): void {
    const { path, entries, mtime = 0, hash = "" } = payload;
    if (typeof path !== "string" || !path || !Number.isFinite(mtime) || typeof hash !== "string"
      || !Array.isArray(entries) || !entries.length) throw new Error("无效分片。");
    const decoded = entries.map((item, i) => {
      const e = item as Record<string, unknown>;
      const { q, scale } = toMemoryVector(e);
      if (typeof e.text !== "string" || typeof e.heading !== "string" || e.chunkIdx !== i
        || !Number.isFinite(scale) || scale < 0 || !q.length || (payload.dimension !== undefined && q.length !== payload.dimension)
        || (typeof e.q === "string" ? typeof e.scale !== "number" : !Array.isArray(e.vector) || !e.vector.every(Number.isFinite))) {
        throw new Error("无效分片内容。");
      }
      return { path, chunkIdx: i, text: e.text, heading: e.heading, q, scale };
    });
    this.checkDimensions(decoded);
    this.files.set(path, decoded);
    this.mtimes[path] = mtime; this.hashes[path] = hash;
  }

  allPaths(): string[] { return [...this.files.keys()]; }
  entryCount(): number {
    let total = 0;
    for (const entries of this.files.values()) total += entries.length;
    return total;
  }
}
