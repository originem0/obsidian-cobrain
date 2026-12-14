export interface IndexScopeSettings {
  indexEnabled: boolean;
  indexConversations?: boolean;
  embedBaseUrl?: string;
  embedModel?: string;
  embedKey?: string;
  indexIncludeFolders: string;
  indexExcludeFolders: string;
}
export interface RetrievalScope { mode: "folders" | "vault"; folders?: string[]; }
export function parseFolders(raw: string): string[] {
  return [...new Set(raw.split(/[\n,，]/).map(normalizeFolder).filter(Boolean))];
}
export function normalizeFolder(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}
export function underFolder(path: string, folder: string): boolean {
  const f = normalizeFolder(folder);
  return f === "." || path === f || path.startsWith(`${f}/`);
}
export function indexFilter(settings: IndexScopeSettings): (path: string) => boolean {
  const include = parseFolders(settings.indexIncludeFolders), exclude = parseFolders(settings.indexExcludeFolders);
  return path => {
    const normalized = path.replace(/\\/g, "/");
    if (!settings.indexEnabled || normalized.split("/").some(p => p.startsWith("."))) return false;
    if (!settings.indexConversations && normalized.split("/").includes("会话记录")) return false;
    return include.some(f => underFolder(normalized, f)) && !exclude.some(f => underFolder(normalized, f));
  };
}
export function allowedIndexPath(path: string, settings: IndexScopeSettings): boolean {
  return indexFilter(settings)(path);
}
export function indexConfig(s: IndexScopeSettings): string {
  return JSON.stringify([s.indexEnabled, s.indexIncludeFolders, s.indexExcludeFolders,
    s.indexConversations, s.embedBaseUrl, s.embedModel, s.embedKey]);
}
export function allowedRetrievalPath(path: string, scope: RetrievalScope): boolean {
  return scope.mode === "vault" || (scope.folders ?? []).some(folder => underFolder(path, folder));
}
