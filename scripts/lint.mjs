import { ESLint } from "eslint";
import { relative } from "node:path";

// 保持社区规则开启。每个例外仅匹配一次，规则、文件、列和对应代码都必须吻合。
const deprecated = "@typescript-eslint/no-deprecated";
const known = [
  // 流式输出和中止请求需要 fetch。
  ...[53, 89].map(column => ["src/llm/chatClient.ts", "no-restricted-globals", column, "private fetchImpl: typeof fetch"]),
  // 最低支持的宿主尚无声明式设置和内置数值提示。
  ["src/settings.ts", "obsidianmd/settings-tab/prefer-setting-definitions", 14, "export class CobrainSettingTab "],
  ["src/settings.ts", deprecated, 66, ".setDynamicTooltip()"],
  // 输入法确认候选仍需检查 229。
  ["src/ui/chatView.ts", deprecated, 77, "event.keyCode !== 229"],
  ["src/ui/modals.ts", deprecated, 77, "e.keyCode !== 229"],
  ["src/ui/retrievalModal.ts", deprecated, 75, "e.keyCode !== 229"],
];
const eslint = new ESLint();
const results = await eslint.lintFiles(["."]);
let failed = false;
for (const result of results) {
  const file = relative(process.cwd(), result.filePath).replaceAll("\\", "/");
  const lines = result.source?.split("\n") ?? [];
  for (const m of result.messages) {
    const i = known.findIndex(([path, rule, column, fragment]) =>
      file === path && m.ruleId === rule && m.column === column && lines[m.line - 1]?.includes(fragment));
    if (m.severity === 1 && i >= 0) known.splice(i, 1);
    else failed = true;
  }
}
console.log((await eslint.loadFormatter("stylish")).format(results));
if (known.length) console.warn("请更新已消失的警告登记", known);
if (failed || known.length) process.exitCode = 1;
