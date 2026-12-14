export interface Chunk { text: string; heading: string; start: number; end: number; }

// 策略：按 ATX 标题分节 → 节内按段落累积到 ~maxChars 一块；过长段落硬切。
export function chunkMarkdown(content: string, maxChars = 1000): Chunk[] {
  const lines = content.split("\n");
  const chunks: Chunk[] = [];
  let heading = "";
  let start = 0, offset = 0;
  let inFence = false;
  const flush = () => {
    for (let i = start; i < offset; ) {
      let end = Math.min(i + Math.max(2, maxChars), offset);
      if (end < offset && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
      const text = content.slice(i, end);
      if (text.trim()) chunks.push({ text, heading, start: i, end });
      i = end;
    }
    start = offset;
  };
  for (const line of lines) {
    // 代码围栏（``` 或 ~~~，允许 ≤3 空格缩进）：进入/退出。围栏内所有行原样累积，
    // 不参与标题/段落边界判定——否则代码里的「# 注释」会被当成 Markdown 标题，污染分块与 heading 归属。
    if (/^\s{0,3}(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && line.match(/^#{1,6}\s+(.+)$/);
    if (m) {
      flush();
      heading = m[1].trim();
    } else if (!inFence && !line.trim() && offset - start >= maxChars) flush();
    // 标题也属于原文，保留无正文的章节和准确的字符区间。
    offset = Math.min(content.length, offset + line.length + 1);
  }
  flush();
  return chunks;
}
