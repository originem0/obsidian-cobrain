import { fuse } from "./hybrid";
import type { Embedder } from "./embedder";
import { VectorStore, type QueryHit } from "./vectorStore";
import type { CobrainSettings } from "../settings";
import { indexFilter, indexConfig, allowedRetrievalPath, type IndexScopeSettings, type RetrievalScope } from "./scope";

export class Retriever {
  // ready：检索前先 await 它，确保索引后台加载完成（见 main.ts 的 indexReady）。
  constructor(
    private embedder: Embedder,
    private store: VectorStore,
    private settings: Pick<CobrainSettings, "retrievalMinScore"> & IndexScopeSettings,
    private ready?: () => Promise<void>,
  ) {}

  async retrieve(query: string, k = 8, scope?: RetrievalScope, options: {
    active?: () => boolean;
    current?: (path: string) => boolean;
    warn?: (message: string) => void;
  } = {}): Promise<QueryHit[]> {
    if (!scope || !this.settings.indexEnabled || !query.trim() || k <= 0) return [];
    if (scope.mode === "folders" && !scope.folders?.length) return [];
    const config = indexConfig(this.settings);
    const valid = () => (options.active?.() ?? true) && config === indexConfig(this.settings);
    const inIndex = indexFilter(this.settings);
    const allowed = (path: string) => inIndex(path) && allowedRetrievalPath(path, scope) && (options.current?.(path) ?? true);
    if (this.ready) await this.ready();
    if (!valid()) return [];
    // 嵌入服务不可用时仍能查本地关键词。
    let vector: number[] | undefined;
    try { vector = await this.embedder.embedQuery(query, valid); }
    catch {
      if (!valid()) return [];
      options.warn?.("嵌入请求失败，仅用关键词检索");
    }
    if (!valid()) return [];
    const dimension = this.store.dimension();
    if (vector && dimension && vector.length !== dimension) {
      options.warn?.("嵌入维度与索引不符，仅用关键词检索，请在桌面核对模型");
      vector = undefined;
    }
    const limit = Math.max(30, k);
    const [keywords, vectors] = await Promise.all([
      this.store.keywords(query, limit, allowed, valid),
      vector ? this.store.query(vector, limit, this.settings.retrievalMinScore, allowed) : [],
    ]);
    return valid() ? fuse(keywords, vectors, k).filter(hit => allowed(hit.path)) : [];
  }
}
