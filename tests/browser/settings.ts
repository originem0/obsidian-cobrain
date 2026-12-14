import { CobrainSettingTab, DEFAULT_SETTINGS } from "../../src/settings";
import { Platform } from "obsidian";

const w = window as any;
let modal: HTMLElement;
let tab: CobrainSettingTab;
let plugin: any;
let embedResets = 0;

w.openSettingsTest = (constrained = false) => {
  modal?.remove();
  modal = document.body.createDiv({ cls: "cobrain-settings-test-host" });
  modal.createDiv({ cls: "settings-test-title", text: "Cobrain 设置" });
  const frame = modal.createDiv({ cls: "vertical-tab-content-container" });
  embedResets = 0;
  plugin = { app: {}, indexSummary: async () => ({ files: 12, dimension: 3 }), settings: { ...DEFAULT_SETTINGS }, saveSettings: async () => undefined, saveSettingsDebounced: () => undefined,
    resetIndexForEmbedModelChange: async () => { embedResets++; }, reportError: (e: Error) => { throw e; } };
  tab = new CobrainSettingTab({} as any, plugin);
  frame.appendChild(tab.containerEl);
  // Include a host that clips content: the plugin must own its scroll region.
  modal.classList.toggle("constrained-settings", constrained);
  tab.display();
};
const editor = () => document.querySelector<HTMLElement>(".cobrain-editor")!;
const click = (name: string) => {
  const b = [...document.querySelectorAll<HTMLButtonElement>(".cobrain-settings button, .modal button")].reverse().find(b => b.getAttribute("aria-label") === name || b.textContent === name);
  if (!b) throw new Error("Missing " + name);
  b.click();
};
const fill = (name: string, value: string) => {
  const input = editor().querySelector<HTMLInputElement>('input[name$="-' + name + '"]')!;
  input.value = value; input.dispatchEvent(new Event("input")); return input;
};
w.editorLayout = (mode: string) => {
  if (editor()) click("取消");
  if (mode === "overview") return tab.containerEl.querySelectorAll("details[open]").length === 1;
  click(mode === "model" ? "配置对话模型" : "编辑对话提示词");
  const root = editor();
  return root.scrollWidth <= root.clientWidth && [...root.querySelectorAll("input, textarea, button")].every(el => {
    const { left, right } = el.getBoundingClientRect(); return left >= 0 && right <= innerWidth;
  });
};
w.expandSettings = () => {
  if (editor()) click("取消");
  tab.containerEl.querySelectorAll("details").forEach(el => { el.open = true; });
};
w.settingsLayout = () => {
  const scroller = tab.containerEl;
  const controls = [...scroller.querySelectorAll<HTMLElement>("textarea, button, input, select")];
  const view = scroller.getBoundingClientRect();
  const wheelMoved = scroller.scrollTop > 0;
  scroller.scrollTop = scroller.scrollHeight;
  const last = [...scroller.querySelectorAll<HTMLButtonElement>("button")].at(-1)!;
  const bottom = last.getBoundingClientRect();
  const topAfter = scroller.scrollTop;
  const overflowY = getComputedStyle(scroller).overflowY;
  return {
    width: innerWidth, height: innerHeight, overflowY, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
    scrollTop: topAfter, wheelMoved, canScroll: /auto|scroll/.test(overflowY) && topAfter > 0,
    lastControlVisible: bottom.top >= view.top && bottom.bottom <= view.bottom,
    controlsFit: controls.every(el => { const r = el.getBoundingClientRect(); return r.left >= view.left && r.right <= view.right; }),
    openPanels: scroller.querySelectorAll("details[open]").length,
  };
};
w.settingsScrollTarget = () => {
  tab.containerEl.scrollTop = 0;
  const view = tab.containerEl.getBoundingClientRect();
  return { x: view.right - 8, y: view.top + 80 };
};
w.closeSettingsTest = () => modal.remove();

w.runSettingsTests = async () => {
  const previousMobile = Platform.isMobile;
  const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    Platform.isMobile = false;
    w.openSettingsTest();
    assert(tab.containerEl.querySelectorAll("details").length === 4, "Expected four sections");
    assert(!tab.containerEl.querySelector(".cobrain-setting-textarea"), "Prompt editor rendered inline");
    click("配置对话模型");
    assert(editor().textContent?.includes("明文保存在库内插件数据中"), "Missing key disclosure");
    fill("url", "https://example.test/v1"); fill("key", "test");
    const chat = fill("model", "custom-chat-model"); click("刷新模型列表"); await tick();
    assert(chat.value === "custom-chat-model" && editor().textContent?.includes("仍可手填"), "Failed detection changed input");
    click("应用"); await tick();
    assert(plugin.settings.llmModel === chat.value, "Manual model not saved");
    click("配置嵌入模型"); click("复用对话模型的地址和密钥");
    const voyage = "voyage/voyage-4-large";
    const model = fill("model", voyage); model.dispatchEvent(new Event("change")); await tick();
    assert(embedResets === 0 && !plugin.settings.embedModel, "Blur reset index");
    const calls: any[] = [];
    w.mockEndpoint = (req: any) => {
      calls.push(req);
      return { status: 200, json: { data: req.url.endsWith("/models") ? [{ id: "BAAI/bge-m3" }] : [{ embedding: [1, 2] }] } };
    };
    click("刷新模型列表"); await tick();
    assert(calls.length === 1 && !document.querySelector(".suggestions") && model.value === voyage && editor().textContent?.includes("列表未包含"), "Detection misclassified missing model");
    click("测试连接"); await tick();
    assert(JSON.parse(calls[1].body).model === voyage && editor().textContent?.includes("验证成功 · 2 维"), "Manual test failed");
    click("应用"); await tick();
    assert(document.body.textContent?.includes("12 篇笔记的索引"), "Missing impact count");
    click("取消"); await tick();
    assert(!plugin.settings.embedModel && embedResets === 0, "Cancelled change cleared index");
    click("应用"); await tick(); click("应用并清空索引"); await tick();
    assert(plugin.settings.embedModel === voyage && embedResets === 1, "Explicit change must reset once");
    click("配置嵌入模型"); click("测试连接"); await tick();
    assert(editor().textContent?.includes("维不符"), "Missing dimension mismatch");
    fill("key", "test-embed"); click("应用"); await tick();
    assert(embedResets === 1, "Key rotation reset index");
    click("配置嵌入模型"); fill("url", "https://other.test/v1"); click("应用"); await tick();
    click("取消"); await tick(); click("取消");
    assert(plugin.settings.embedBaseUrl === "https://example.test/v1" && embedResets === 1, "Address applied after cancellation");
    click("配置重排模型"); click("复用嵌入模型的地址和密钥");
    assert(!plugin.settings.rerankEnabled && !plugin.settings.rerankKey, "Copy applied without consent");
    w.mockEndpoint = () => ({ status: 200, json: { data: [{ id: "BAAI/bge-m3" }, { id: "voyage/rerank-2.5" }] } });
    click("刷新模型列表"); await tick();
    fill("model", "voyage");
    const match = document.querySelector<HTMLButtonElement>(".suggestions button")!;
    assert(match.textContent === "voyage/rerank-2.5", "Suggestions not filtered"); match.click();
    click("应用"); await tick();
    assert(plugin.settings.rerankModel === "voyage/rerank-2.5" && plugin.settings.rerankKey === "test-embed" && !plugin.settings.rerankEnabled, "Copy enabled rerank");
    const rankRow = [...tab.containerEl.querySelectorAll(".setting-item")].find(row => row.textContent?.includes("启用结果重排"))!;
    assert(rankRow.textContent?.includes("原文片段"), "Disclosure missing");
    rankRow.querySelector<HTMLInputElement>("input")!.click();
    assert(plugin.settings.rerankEnabled && embedResets === 1, "Rerank reset index");
    click("配置重排模型");
    let finish!: (value: any) => void;
    w.mockEndpoint = () => new Promise(resolve => { finish = resolve; });
    click("测试连接"); fill("model", "another-reranker");
    finish({ status: 200, json: { results: [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: 0 }] } }); await tick();
    assert(editor().textContent?.includes("尚未测试"), "Late verification leaked to different model");
    fill("url", "https://other.test/v1");
    assert(!editor().querySelector<HTMLInputElement>('input[type="password"]')!.value, "Endpoint leaked a key");
    click("取消");
    click("编辑对话提示词"); editor().querySelector("textarea")!.value = "  自定义\n提示词"; click("保存"); await tick();
    click("编辑对话提示词"); click("恢复默认"); click("取消");
    assert(plugin.settings.tutorPrompt === "  自定义\n提示词", "Prompt cancel lost custom edits");
    click("编辑对话提示词"); click("恢复默认"); click("保存"); await tick();
    assert(plugin.settings.tutorPrompt === DEFAULT_SETTINGS.tutorPrompt, "Reset prompt failed");
    Platform.isMobile = true; w.openSettingsTest(); click("配置嵌入模型");
    const mobileUrl = editor().querySelector<HTMLInputElement>('[name="cobrain-embed-url"]')!;
    const mobileModel = editor().querySelector<HTMLInputElement>('[name="cobrain-embed-model"]')!;
    assert(!mobileUrl.disabled && !mobileModel.disabled, "Mobile endpoint fields should be editable");
    assert(editor().textContent?.includes("手机不会清理同步分片"), "Missing mobile index notice");
    fill("url", "https://mobile.example.test/v1"); fill("key", "mobile-key");
    fill("model", "voyage/mobile-model"); click("应用"); await tick();
    assert(plugin.settings.embedBaseUrl === "https://mobile.example.test/v1" && plugin.settings.embedKey === "mobile-key"
      && plugin.settings.embedModel === "voyage/mobile-model", "Mobile endpoint changes not saved");
    assert(embedResets === 1, "Mobile identity change should invalidate the in-memory index");
    return ["four sections", "manual model survives failed discovery", "key storage disclosure", "unlisted Voyage test", "index change consent", "dimension mismatch", "key rotation", "address cancellation", "search and choose a candidate", "late test invalidation", "rerank opt-in and isolation", "prompt editor save, reset and cancel", "mobile embedding endpoint editing"];
  } finally { delete w.mockEndpoint; w.closeSettingsTest(); Platform.isMobile = previousMobile; }
};
