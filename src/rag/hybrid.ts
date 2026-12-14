import type { Entry, QueryHit } from "./vectorStore";

// 中文按相邻双字匹配，保留单字查询。英文和编号按完整词匹配，避免 API 命中 rapid。
const runs = /[\u3400-\u9fff]+|(?:(?![\u3400-\u9fff])[\p{L}\p{N}])+/gu;
function tokenize(text: string, visit: (word: string) => void, single: boolean): number {
  let size = 0;
  for (const [word] of text.toLowerCase().matchAll(runs)) {
    if (!/^[\u3400-\u9fff]/.test(word)) { visit(word); size++; continue; }
    if (single || word.length === 1) for (const char of word) visit(char);
    for (let i = 1; i < word.length; i++) visit(word.slice(i - 1, i + 1));
    size += Math.max(1, word.length - 1);
  }
  return size;
}

export function queryTerms(query: string): Set<string> {
  const terms = new Set<string>();
  tokenize(query, term => terms.add(term), false);
  return terms;
}

// 只统计本次查询涉及的词频，不保存第二份全文索引。每个分块作为一个 BM25 文档。
export async function keywordSearch(query: string, files: Map<string, Entry[]>, k: number,
  allowed: (path: string) => boolean, valid: () => boolean): Promise<QueryHit[]> {
  const df = new Map<string, number>();
  for (const term of queryTerms(query)) df.set(term, 0);
  if (!df.size) return [];
  const single = [...df.keys()].some(term => /^[\u3400-\u9fff]$/.test(term));
  const matches: { entry: Entry; length: number; counts: Map<string, number> }[] = [];
  let total = 0, count = 0;
  for (const [path, entries] of files) {
    if (!allowed(path)) continue;
    const title = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
    for (const entry of entries) {
      const counts = new Map<string, number>();
      const length = tokenize([title, entry.heading, entry.text].join("\n"), term => {
        if (df.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
      }, single);
      total += length;
      if (counts.size) {
        for (const term of counts.keys()) df.set(term, df.get(term)! + 1);
        matches.push({ entry, length, counts });
      }
      if (++count % 256 === 0) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        if (!valid()) return [];
      }
    }
  }
  if (!matches.length) return [];
  const best = new Map<string, QueryHit>();
  const avg = total / count, k1 = 1.2, b = 0.75;
  for (const { entry, length, counts } of matches) {
    let score = 0;
    const norm = k1 * (1 - b + b * length / avg);
    for (const [term, tf] of counts) {
      const frequency = df.get(term)!;
      const idf = Math.log1p((count - frequency + 0.5) / (frequency + 0.5));
      score += idf * tf * (k1 + 1) / (tf + norm);
    }
    const { path, heading, text } = entry;
    if (score > (best.get(path)?.score ?? 0)) best.set(path, { path, heading, text, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, k);
}

// 两路分数尺度不同，用倒数排名融合。双路命中时保留能看到关键词的片段。
export function fuse(keywords: QueryHit[], vectors: QueryHit[], limit: number): QueryHit[] {
  const merged = new Map<string, QueryHit>();
  for (const list of [keywords, vectors]) {
    list.forEach((hit, rank) => {
      const prior = merged.get(hit.path);
      const weight = 1 / (60 + rank + 1);
      if (prior) prior.score += weight;
      else merged.set(hit.path, { ...hit, score: weight });
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
