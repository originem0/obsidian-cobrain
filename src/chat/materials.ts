import { TFile } from "obsidian";
import type { App } from "obsidian";
import type { MaterialReference, MaterialOrigin } from "./session";
import { fnv1a64 } from "../util/hash";
import { estimateTokens } from "./context";
import { chunkMarkdown } from "../rag/chunker";
import { formatWikiLink } from "../util/noteFormat";

export interface MaterialDocument {
  reference: MaterialReference;
  text: string;
  author?: string;
  source?: string;
}
export const ORIGIN_LABELS: Record<MaterialOrigin, string> = {
  unknown: "作者归属未确认，不代表用户的立场", self: "用户明确标注为自己的笔记",
  external: "外部材料，不代表用户认可其中的观点", generated: "AI 整理材料，未经用户确认的推论不代表用户立场",
};

export async function readMaterials(app: App, references: MaterialReference[]): Promise<MaterialDocument[]> {
  return Promise.all(references.map(async reference => {
    if (reference.kind === "selection") return { reference, text: reference.text ?? "", author: reference.author, source: reference.source };
    const file = app.vault.getAbstractFileByPath(reference.path);
    const meta = file instanceof TFile ? app.metadataCache.getFileCache(file)?.frontmatter : undefined;
    const active = app.workspace.activeEditor;
    // 选文用原文快照；文档优先读当前编辑器（可能还没落盘），其它文档直接读 vault，避免移动端依赖旧索引快照。
    let text: string;
    if (!(file instanceof TFile)) throw new Error(`讨论文档已移动或删除：${reference.path}。请在材料范围中重新选择。`);
    else text = active?.file?.path === reference.path && active.editor ? active.editor.getValue() : await app.vault.read(file);
    const origin = reference.origin === "unknown" && meta?.cobrain_generated === true ? "generated" : reference.origin;
    const rawAuthor: unknown = meta?.author;
    const author = Array.isArray(rawAuthor) ? rawAuthor.join("、") : rawAuthor;
    return {
      reference: { ...reference, origin }, text,
      author: typeof author === "string" ? author : undefined,
      source: typeof meta?.source === "string" ? meta.source : undefined,
    };
  }));
}

function terms(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9_]{2,}|[\u3400-\u9fff]{2,}/g) ?? [];
  return new Set(tokens.flatMap(t => /^[a-z0-9_]/.test(t) ? [t] : Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2))));
}
export function selectDocumentText(text: string, query: string, budget: number) {
  if (estimateTokens(text) <= budget) return { text, excerpted: false, ranges: "全文" };
  const chunks = chunkMarkdown(text, 700);
  const queryTerms = terms(query);
  const ranked = chunks.map((chunk, index) => {
    const tokens = terms(`${chunk.heading}\n${chunk.text}`);
    let score = index === 0 ? 0.5 : 0;
    for (const term of queryTerms) if (tokens.has(term)) score++;
    return { chunk, index, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const chosen: { start: number; end: number }[] = [];
  let left = budget - 80;
  for (const { chunk } of ranked) {
    if (left < 60) break;
    const cost = estimateTokens(chunk.text) + 22;
    if (cost <= left) { chosen.push(chunk); left -= cost; continue; }
    // 预算不足一块时，从命中处向两边扩展，而非截取段首。
    const lower = chunk.text.toLowerCase();
    const at = [...queryTerms].map(term => lower.indexOf(term)).find(i => i >= 0);
    if (at === undefined && chosen.length && !chosen.some(c => c.end === chunk.start)) continue;
    const center = chunk.start + (at ?? 0);
    let start = center, end = center;
    let room = left - 22;
    while (room >= 2 && (start > chunk.start || end < chunk.end)) {
      const right = end < chunk.end && (start === chunk.start || end - center <= center - start);
      const c = right ? text[end++] : text[--start];
      room -= c.charCodeAt(0) < 128 ? 1 / 3 : 2;
    }
    if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    chosen.push({ start, end });
    break;
  }
  const spans: typeof chosen = [];
  for (const c of chosen.sort((a, b) => a.start - b.start)) {
    const prev = spans[spans.length - 1];
    if (prev && prev.end === c.start) prev.end = c.end;
    else spans.push({ start: c.start, end: c.end });
  }
  if (!spans.length) throw new Error("没有可用的材料节选，请检查原文或提高输入预算。");
  return {
    text: "[材料较长，本轮仅附文内相关节选；未附入的部分不可据此推断。]\n"
      + spans.map(c => text.slice(c.start, c.end)).join("\n\n[中间内容省略]\n\n"),
    excerpted: true, ranges: "字符 " + spans.map(c => `${c.start + 1}–${c.end}`).join("、"),
  };
}

export function formatMaterials(documents: MaterialDocument[], query: string, budget: number) {
  const used: { path: string; origin: string; version: string; ranges: string; kind: string }[] = [];
  if (!documents.length) return { text: "", excerpted: [], sources: [], used };
  const sizes = documents.map(d => estimateTokens(d.text));
  let remaining = budget - documents.length * 200;
  const allocations: number[] = [];
  const sorted = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  sorted.forEach((i, rank) => {
    const share = Math.floor(remaining / (sizes.length - rank));
    if (share < Math.min(sizes[i], 256)) throw new Error("附加材料过多，请减少文档数量，或在「对话」设置中增加对话输入预算。");
    allocations[i] = Math.min(share, sizes[i]);
    remaining -= allocations[i];
  });
  const excerpted: string[] = [];
  const text = documents.map((doc, i) => {
    const selected = selectDocumentText(doc.text, query, allocations[i]);
    const { path, origin, kind } = doc.reference;
    used.push({ path, origin, kind, version: fnv1a64(doc.text), ranges: selected.ranges });
    if (selected.excerpted) excerpted.push(doc.reference.path);
    return [
      `来源：${formatWikiLink(doc.reference.path, doc.reference.heading)}`,
      `材料类型：${doc.reference.kind === "selection" ? "用户明确选中的原文快照" : "会话固定的文档，本轮读取最新内容"}`,
      `归属：${ORIGIN_LABELS[doc.reference.origin]}`,
      ...(doc.author ? [`文档标注作者：${doc.author}`] : []),
      ...(doc.source ? [`文档标注出处：${doc.source}`] : []), selected.text,
    ].join("\n");
  }).join("\n\n---\n\n");
  return { text, excerpted, used, sources: [...new Set(documents.map(d => d.reference.path))] };
}
