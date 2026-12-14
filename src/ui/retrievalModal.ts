import { App, Modal } from "obsidian";
import type CobrainPlugin from "../main";
import type { MaterialReference } from "../chat/session";
import type { QueryHit } from "../rag/vectorStore";
import { parseFolders } from "../rag/scope";
import { queryTerms } from "../rag/hybrid";

// 优先显示整句命中，再使用与关键词检索相同的分词。仅有语义匹配时保留片段开头。
function preview(el: HTMLElement, text: string, query: string, terms: Set<string>): void {
  const lower = text.toLowerCase();
  let at = lower.indexOf(query.toLowerCase()), length = query.length;
  if (at < 0) {
    for (const match of text.matchAll(/[\u3400-\u9fff]+|(?:(?![\u3400-\u9fff])[\p{L}\p{N}])+/gu)) {
      const word = match[0].toLowerCase();
      if (terms.has(word)) { at = match.index; length = word.length; break; }
      if (!/^[\u3400-\u9fff]/.test(word)) continue;
      for (let i = 0; i < word.length; i++) {
        length = terms.has(word.slice(i, i + 2)) ? 2 : 1;
        if (terms.has(word.slice(i, i + length))) { at = match.index + i; break; }
      }
      if (at >= 0) break;
    }
  }
  let start = Math.max(0, Math.min(at - 54, text.length - 160)), end = Math.min(start + 160, text.length);
  if (/[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end++;
  if (start) el.append("…");
  if (at >= 0) {
    el.append(text.slice(start, at));
    el.createEl("mark", { text: text.slice(at, Math.min(at + length, end)) });
    start = at + length;
  }
  el.append(text.slice(start, end) + (end < text.length ? "…" : ""));
}

export class RetrievalModal extends Modal {
  private generation = 0;
  constructor(app: App, private plugin: CobrainPlugin, private attach?: (materials: MaterialReference[]) => void) { super(app); }
  onOpen(): void {
    const root = this.contentEl;
    root.addClass("cobrain-retrieval-modal");
    root.createEl("h3", { text: this.attach ? "查找资料" : "测试检索" });
    const settings = this.plugin.settings;
    const sentTo = settings.rerankEnabled ? settings.rerankBaseUrl : null;
    root.createEl("p", { text: "搜索词会发送给嵌入服务。" + (this.attach ? "只有选中并添加的文档才进入对话。" : "测试不会添加材料。"), cls: "cobrain-muted" });
    if (sentTo !== null) root.createEl("p", {
      text: "已开启重排。搜索词和最多 30 个候选原文片段会发送至 " + (sentTo || "待配置的重排端点"),
      cls: "cobrain-endpoint-warning",
    });
    const modeLabel = root.createEl("label", { cls: "cobrain-field-label", text: "搜索范围" });
    const mode = modeLabel.createEl("select");
    mode.createEl("option", { value: "folders", text: "指定目录" });
    mode.createEl("option", { value: "vault", text: "全部允许索引的范围" });
    const folders = root.createEl("input", { type: "text", cls: "cobrain-modal-input" });
    folders.setAttribute("aria-label", "要搜索的目录，逗号分隔");
    folders.placeholder = "要搜索的目录，逗号分隔…";
    const current = this.plugin.currentDocument()?.parent?.path;
    folders.value = current && current !== "/" ? current : parseFolders(this.plugin.settings.indexIncludeFolders).find(f => f !== ".") ?? "";
    const query = root.createEl("input", { type: "search", cls: "cobrain-modal-input" });
    query.setAttribute("aria-label", "要查找的问题或关键词");
    query.placeholder = "问题或关键词…";
    const status = root.createDiv({ cls: "cobrain-muted", attr: { "aria-live": "polite" } });
    const search = root.createEl("button", { text: "搜索", cls: "mod-cta" });
    const results = root.createDiv({ cls: "cobrain-search-results" });
    const selected = new Set<string>();
    const add = this.attach ? root.createEl("button", { text: "添加所选文档", cls: "mod-cta" }) : null;
    if (add) {
      add.disabled = true;
      add.onclick = () => {
        this.attach?.([...selected].map(path => ({ id: `document:${path}`, path, kind: "document", origin: "unknown" })));
        this.close();
      };
    }
    const draw = (hits: QueryHit[], text: string) => {
      const terms = queryTerms(text);
      results.empty();
      for (const hit of hits) {
        const item = results.createDiv({ cls: "cobrain-search-item" });
        const row = item.createEl("label", { cls: "cobrain-search-result" });
        if (this.attach) {
          const check = row.createEl("input", { type: "checkbox" });
          check.onchange = () => {
            check.checked ? selected.add(hit.path) : selected.delete(hit.path);
            if (add) { add.disabled = !selected.size; add.setText(`添加所选文档${selected.size ? `（${selected.size}）` : ""}`); }
          };
        }
        const info = row.createDiv();
        const title = hit.path.split("/").pop()!.replace(/\.md$/i, "");
        info.createDiv({ text: title, cls: "cobrain-search-title" });
        if (hit.heading && hit.heading !== title) info.createDiv({ text: hit.heading, cls: "cobrain-search-heading" });
        preview(info.createDiv({ cls: "cobrain-muted" }), hit.text, text, terms);
        const details = item.createEl("details");
        details.createEl("summary", { text: "预览片段与路径" });
        details.createDiv({ cls: "cobrain-muted", text: hit.path });
        details.createDiv({ cls: "cobrain-selection-preview", text: hit.text });
      }
    };
    const run = async () => {
      if (search.disabled) return;
      const text = query.value.trim();
      if (!text) { query.focus(); return; }
      const scope = mode.value === "vault" ? { mode: "vault" as const } : { mode: "folders" as const, folders: parseFolders(folders.value) };
      if (scope.mode === "folders" && !scope.folders?.length) { status.setText("请明确填写搜索目录。"); return; }
      if (sentTo !== (settings.rerankEnabled ? settings.rerankBaseUrl : null)) {
        status.setText("重排设置已更改，请重新打开搜索窗口。"); return;
      }
      const gen = ++this.generation;
      search.disabled = true; status.setText("正在搜索…"); selected.clear();
      if (add) { add.disabled = true; add.setText("添加所选文档"); }
      results.empty();
      try {
        let message = "";
        const hits = await this.plugin.searchNotes(text, scope, () => gen === this.generation, value => { message = value; });
        if (gen !== this.generation) return;
        draw(hits, text);
        const result = hits.length ? "找到 " + hits.length + " 篇，仅供选择。" : "在指定范围内没有找到相关材料。";
        status.setText(message ? message + "。" + result : result);
      } catch (e) {
        if (gen === this.generation) status.setText(e instanceof Error ? e.message : String(e));
      } finally { if (gen === this.generation) search.disabled = false; }
    };
    const reset = () => {
      this.generation++;
      results.empty(); selected.clear(); status.setText(""); search.disabled = false;
      if (add) { add.disabled = true; add.setText("添加所选文档"); }
    };
    query.oninput = folders.oninput = reset;
    mode.onchange = () => { folders.disabled = mode.value === "vault"; reset(); };
    search.onclick = () => void run();
    query.onkeydown = e => { if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) void run(); };
  }
  onClose(): void { this.generation++; this.contentEl.empty(); }
}
