import type { ChatMsg } from "../llm/chatClient";
import type { ContextSummaryState } from "./session";

// 无需引入 tokenizer。按非 ASCII 字符 2 token、ASCII 约 3 字符/token 保守估算；设置中标明是估算预算。
export function estimateTokens(text: string): number {
  let ascii = 0, unicode = 0;
  for (const c of text) c.charCodeAt(0) < 128 ? ascii++ : unicode++;
  return Math.ceil(ascii / 3) + unicode * 2;
}
export function messageTokens(m: ChatMsg): number { return estimateTokens(m.content) + 8; }
export function historyTokens(history: ChatMsg[]): number { return history.reduce((n, m) => n + messageTokens(m), 0); }

export function historyCutoff(history: ChatMsg[], budget: number, alreadyCovered = 0): number {
  let cutoff = history.length, used = 0;
  for (let i = history.length - 1; i >= alreadyCovered; i--) {
    const cost = messageTokens(history[i]);
    if (used + cost > budget) break;
    cutoff = i;
    used += cost;
  }
  // 以用户发言开始近期窗口，避免只留下一个脱离提问的回答。
  while (cutoff < history.length && history[cutoff].role === "assistant") cutoff++;
  return Math.max(alreadyCovered, cutoff);
}

// 摘要长度每轮变化，只计算本批能容纳的前缀。以三分之一 token 为单位避免浮点舍入。
export function summaryBatch(messages: ChatMsg[], budget: number): ChatMsg[] {
  const batch: ChatMsg[] = [];
  let left = budget;
  for (const m of messages) {
    if (left < 10) break;
    let end = 0, units = 0;
    for (const c of m.content) {
      const next = units + (c.charCodeAt(0) < 128 ? 1 : 6);
      if (next > (left - 8) * 3) break;
      units = next;
      end += c.length;
    }
    batch.push({ role: m.role, content: m.content.slice(0, end) });
    if (end < m.content.length) break;
    left -= 8 + Math.ceil(units / 3);
  }
  return batch;
}

export function validSummary(summary: ContextSummaryState | null | undefined, length: number): ContextSummaryState | null {
  return summary?.text.trim() && Number.isInteger(summary.coveredCount)
    && summary.coveredCount >= 0 && summary.coveredCount <= length ? summary : null;
}
