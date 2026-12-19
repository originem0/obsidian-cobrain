import { AbstractInputSuggest, Modal, Notice, Platform, Setting } from "obsidian";
import type CobrainPlugin from "../main";
import { classifyModels, listModels, testChat, testEmbedding } from "../llm/probe";
import { rerank } from "../rag/rerank";
import { identity } from "../rag/indexStore";
import { askConfirm } from "./modals";

export const endpoints = {
  chat: ["对话模型", "llmBaseUrl", "llmKey", "llmModel"],
  embed: ["嵌入模型", "embedBaseUrl", "embedKey", "embedModel"],
  rerank: ["重排模型", "rerankBaseUrl", "rerankKey", "rerankModel"],
} as const;
export type EndpointKind = keyof typeof endpoints;
export type Verification = { ok: boolean; message: string };

export function editEndpoint(plugin: CobrainPlugin, kind: EndpointKind, previous: Verification | undefined,
  applied: (result?: Verification) => void): void {
  const [title, urlKey, keyKey, modelKey] = endpoints[kind];
  const s = plugin.settings;
  const original = { url: s[urlKey], key: s[keyKey], model: s[modelKey] };
  const mobileEmbed = kind === "embed" && Platform.isMobile;
  new class extends Modal {
    private closed = false;
    private suggestions?: AbstractInputSuggest<string>;
    onOpen(): void {
      const root = this.contentEl;
      root.addClass("cobrain-editor");
      this.setTitle(title);
      if (kind === "embed") root.createEl("p", { cls: "cobrain-endpoint-warning", text: mobileEmbed
        ? "手机只读取索引。更换地址或模型后，旧索引会停用，需在桌面重建；手机不会清理同步分片。"
        : "建立索引会将允许范围内的笔记全文分块发送到此地址。" });
      if (kind !== "chat") {
        const source = kind === "embed" ? "chat" : "embed";
        const [label, fromUrl, fromKey] = endpoints[source];
        root.createEl("button", { text: "复用" + label + "的地址和密钥" }).onclick = () => {
          if (!s[fromUrl] || !s[fromKey]) { new Notice("请先配置" + label); return; }
          url.value = s[fromUrl]; key.value = s[fromKey]; key.type = "password"; invalidate(true);
        };
      }
      const field = (name: string, label: string, value: string, help: string) => {
        const item = new Setting(root).setName(label).setDesc(help);
        const input = item.controlEl.createEl("input", { type: "text", attr: {
          name: "cobrain-" + kind + "-" + name, "aria-label": label, autocomplete: "off", autocapitalize: "off", spellcheck: "false",
        } });
        input.value = value;
        return input;
      };
      const url = field("url", "服务地址", original.url, kind === "rerank" ? "填写基础地址，自动追加 /rerank" : "兼容 OpenAI 的基础地址，含版本路径");
      url.placeholder = "https://example.com/v1";
      const key = field("key", "API Key", original.key, s.useSecretStorage ? "由 Obsidian 密钥库管理，需逐台确认。" : "明文保存在库内插件数据中，同步插件目录也会同步密钥。");
      key.type = "password";
      const eye = key.parentElement!.createEl("button", { text: "显示", attr: { "aria-label": "显示或隐藏密钥" } });
      eye.onclick = () => {
        key.type = key.type === "password" ? "text" : "password";
        eye.setText(key.type === "password" ? "显示" : "隐藏");
      };
      const model = field("model", "模型名称", original.model, "可直接输入模型 ID，或刷新列表后搜索。测试仅发送示例内容。");
      model.placeholder = "输入或选择模型";
      let options: string[] = [];
      // 使用宿主的候选弹层，让桌面与移动 WebView 共用键盘导航和主题。
      this.suggestions = new class extends AbstractInputSuggest<string> {
        getSuggestions(query: string): string[] {
          const q = query.trim().toLowerCase();
          return options.filter(value => value.toLowerCase().includes(q));
        }
        renderSuggestion(value: string, el: HTMLElement): void { el.setText(value); }
        selectSuggestion(value: string): void {
          model.value = value;
          invalidate(false);
          this.close();
        }
      }(this.app, model);
      const actions = root.createDiv({ cls: "cobrain-modal-actions cobrain-material-actions" });
      const list = actions.createEl("button", { text: "刷新模型列表" });
      const test = actions.createEl("button", { text: "测试连接" });
      const hint = root.createDiv({ cls: "cobrain-muted", attr: { "aria-live": "polite" } });
      const status = root.createDiv({ cls: "cobrain-endpoint-status", attr: { role: "status" } });
      let revision = 0, result = previous, ids: string[] | undefined;
      const paint = () => {
        status.classList.toggle("is-ok", result?.ok === true);
        status.classList.toggle("is-fail", result?.ok === false);
        status.setText(result?.message ?? "尚未测试");
      };
      const describe = () => {
        const absent = model.value.trim() && !ids?.includes(model.value.trim());
        hint.setText(ids ? "服务返回 " + ids.length + " 个模型。" + (absent ? "列表未包含当前名称，仍可直接测试。" : "") : "");
      };
      const invalidate = (endpoint: boolean) => {
        revision++; result = undefined; paint();
        if (endpoint) { ids = undefined; options = []; this.suggestions?.close(); eye.setText(key.type === "password" ? "显示" : "隐藏"); }
        describe();
      };
      url.oninput = () => { key.value = ""; key.type = "password"; invalidate(true); };
      key.oninput = () => invalidate(true);
      model.oninput = () => invalidate(false);
      paint();
      const run = async (listing: boolean) => {
        const base = url.value.trim(), secret = key.value.trim(), id = model.value.trim();
        if (!base || !secret || (!listing && !id)) {
          (!base ? url : !secret ? key : model).focus();
          new Notice(listing ? "请填写地址和密钥" : "请填写地址、密钥和模型名称"); return;
        }
        const button = listing ? list : test, label = button.textContent, ticket = revision;
        const active = () => !this.closed && ticket === revision;
        button.disabled = true; button.setText(listing ? "刷新中…" : "测试中…");
        try {
          if (listing) {
            const all = [...new Set(await listModels(base, secret))];
            if (!active()) return;
            ids = all;
            // 名字只影响推荐顺序，未知的兼容模型仍可搜索。
            const first = new Set(kind === "rerank" ? ids.filter(v => /re-?rank/i.test(v)) : classifyModels(ids)[kind]);
            options = [...first, ...ids.filter(v => !first.has(v))];
            describe();
            if (!mobileEmbed && options.length) { model.focus(); model.select(); }
            return;
          }
          let message: string;
          if (kind === "chat") {
            const check = await testChat(base, secret, id);
            if (!check.ok) throw new Error(check.error || "未返回有效回答");
            message = "验证成功 · " + check.ms + " ms";
          } else if (kind === "embed") {
            const dim = await testEmbedding(base, secret, id);
            const summary = await plugin.indexSummary();
            if (!changedIdentity() && summary.files && summary.dimension && dim !== summary.dimension) {
              throw new Error("返回 " + dim + " 维，与已有索引的 " + summary.dimension + " 维不符，请在桌面清空并重建索引。");
            }
            if (base === s.embedBaseUrl && secret === s.embedKey && id === s.embedModel) plugin.resumeAutoIndex();
            message = "验证成功 · " + dim + " 维";
          } else {
            await rerank({ rerankEnabled: true, rerankBaseUrl: base, rerankKey: secret, rerankModel: id },
              "植物如何获得能量？", ["植物通过光合作用储存能量。", "火车沿铁轨行驶。"]);
            message = "验证成功 · 重排可用";
          }
          if (active()) result = { ok: true, message };
        } catch (e) {
          if (!active()) return;
          const error = (e instanceof Error ? e.message : String(e)).split(secret).join("***");
          if (listing) { ids = undefined; options = []; this.suggestions?.close(); hint.setText(error + "。仍可手填模型并测试。"); }
          else result = { ok: false, message: "测试失败 · " + error };
        } finally {
          button.disabled = false; button.setText(label);
          if (active()) paint();
        }
      };
      list.onclick = () => void run(true);
      test.onclick = () => void run(false);
      const changedIdentity = () => kind === "embed" && (original.model !== model.value.trim() ||
        identity({ embedBaseUrl: original.url }).endpoint !== identity({ embedBaseUrl: url.value.trim() }).endpoint);
      const footer = root.createDiv({ cls: "cobrain-modal-actions" });
      footer.createEl("button", { text: "取消" }).onclick = () => this.close();
      const apply = footer.createEl("button", { text: "应用", cls: "mod-cta" });
      const save = async () => {
        const reset = changedIdentity(), ticket = revision;
        let clear = false;
        if (reset && !mobileEmbed) {
          const { files, legacy, dimension } = await plugin.indexSummary();
          if (this.closed || ticket !== revision) return;
          clear = !!(files || legacy || dimension);
          if (clear && !await askConfirm(this.app, "更换嵌入配置",
            "将清空 " + files + " 篇笔记的索引" + (legacy ? "和旧版索引" : "") + "，保留原文。请在桌面重新建立索引。", "应用并清空索引")) return;
        }
        if (this.closed || ticket !== revision) return;
        if (s[urlKey] !== original.url || s[keyKey] !== original.key || s[modelKey] !== original.model) {
          throw new Error("配置已在别处更新，请重新打开后核对。");
        }
        const next = { [urlKey]: url.value.trim(), [keyKey]: key.value.trim(), [modelKey]: model.value.trim() };
        const verified = result;
        Object.assign(s, next);
        try { await plugin.saveSettings(); }
        catch (e) {
          Object.assign(s, { [urlKey]: original.url, [keyKey]: original.key, [modelKey]: original.model });
          throw e;
        }
        this.close();
        // 移动端只读索引目录。身份变更仍需清除内存快照，避免继续查询旧模型的向量。
        try { if (reset) await plugin.resetIndexForEmbedModelChange(); }
        finally { applied(verified); }
      };
      apply.onclick = () => {
        if (apply.disabled) return;
        apply.disabled = true;
        void save().catch(e => plugin.reportError(e)).finally(() => { apply.disabled = false; });
      };
    }
    onClose(): void { this.closed = true; this.suggestions?.close(); this.contentEl.empty(); }
  }(plugin.app).open();
}
