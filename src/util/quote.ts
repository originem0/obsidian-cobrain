// 从 fromLine 起向上找最近的 ATX 标题文本（含本行；找不到返回 null）。
// 简单上扫，不处理代码围栏内的 #（少见，可接受）。
export function findHeadingAbove(lines: string[], fromLine: number): string | null {
  for (let i = Math.min(fromLine, lines.length - 1); i >= 0; i--) {
    const m = lines[i].match(/^#{1,6}\s+(.+)$/);
    if (m) return m[1].trim();
  }
  return null;
}
