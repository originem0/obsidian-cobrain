import tseslint from "typescript-eslint";
import obsidianmd from "eslint-plugin-obsidianmd";

// 与社区目录自动审核使用同一套规则（eslint-plugin-obsidianmd recommended），本地结果与线上评分卡逐条对应。
// 审核只扫插件源码与 manifest；测试、浏览器验证和构建脚本不进入发布包，这里同样不扫。
//
// 兼容旧版宿主、输入法及流式读取所需的例外在 scripts/lint.mjs 按规则和源码位置登记。其余警告一律阻断。
export default [
  {
    ignores: [
      "main.js", "src/**/*.test.ts", "tests/**", "scripts/**", "docs/**", ".audit/**",
      "esbuild.config.mjs", "deploy.mjs", "jest.config.js", "eslint.config.mjs",
    ],
  },
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    // 中文界面夹带的英文术语会被误判（例如要求把 Mermaid 方向 TD 改成 td），目录审核也不统计这一项。
    rules: { "obsidianmd/ui/sentence-case": "off" },
  },
  {
    // validate-manifest 依赖 TypeScript 解析 JSON 得到的语法树；描述含禁用词时目录会下架插件，因此按错误处理。
    files: ["manifest.json"],
    languageOptions: { parser: tseslint.parser, parserOptions: { extraFileExtensions: [".json"] } },
    rules: { "obsidianmd/validate-manifest": "error" },
  },
];
