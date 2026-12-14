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

  async retrieve(query: string, k = 8, scope?: RetrievalScope): Promise<QueryHit[]> {
    if (!scope || !this.settings.indexEnabled) return [];
    if (scope.mode === "folders" && !scope.folders?.length) return [];
    const config = indexConfig(this.settings);
    const valid = () => config === indexConfig(this.settings);
    const allowed = indexFilter(this.settings);
    if (this.ready) await this.ready();
    if (!valid()) return [];
    const qv = await this.embedder.embedQuery(query, valid);
    if (!valid()) return [];
    const hits = await this.store.query(qv, k, this.settings.retrievalMinScore,
      path => allowed(path) && allowedRetrievalPath(path, scope));
    return valid() ? hits : [];
  }
}
