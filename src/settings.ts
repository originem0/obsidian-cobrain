import type { RerankSettings } from "./rag/rerank";
import { App, Modal, PluginSettingTab, Setting, Notice, Platform } from "obsidian";
import { editEndpoint, endpoints, type EndpointKind, type Verification } from "./ui/endpointEditor";
import type CobrainPlugin from "./main";
import { fnv1a } from "./util/hash";

export interface CobrainSettings extends RerankSettings {
  llmBaseUrl: string;
  llmKey: string;
  llmModel: string;
  embedBaseUrl: string;
  embedKey: string;
  embedModel: string;
  noteFolder: string;
  useSecretStorage: boolean;
  indexConversations: boolean;
  indexEnabled: boolean;
  indexIncludeFolders: string;
  contextBudgetTokens: number;
  indexExcludeFolders: string; // 逗号/换行分隔，重建和自动索引时跳过
  retrievalMinScore: number;   // 检索命中最低相似度，低于此值不展示、不喂模型
  noteTags: string;             // 逗号分隔，写入笔记 frontmatter tags
  appendConversation: boolean;  // 存笔记时是否附上你的提问（原始问题，不含 AI 回答）
  conceptMapDirection: string;  // Mermaid 方向：TD / LR
  conceptMapDetail: string;     // 概念图详细度：简 / 中 / 详
  tutorPrompt: string;          // 导师系统提示词
  conceptMapPrompt: string;     // 概念图系统提示词（方向/详细度另行注入）
  notePrompt: string;           // 笔记综述系统提示词
}

// 任务策略可由用户修改；材料边界与归属规则在 tutor.ts 中统一追加。
export const DEFAULT_TUTOR_PROMPT = `你是用户的思考伙伴。围绕他明确选择的文档和问题，帮助他解释概念、检验前提、推敲论证、形成自己的判断。
- 先识别本轮要完成的任务。解释就讲清概念和适用条件；总结就保留主张、理由和限制；改写或列方案就直接给出结果。需要澄清时只问影响结果的一个关键问题。
- 检验观点时，先准确复述被检验的主张，再指出最影响结论的证据缺口、隐藏前提或反例，并给出可继续验证的一步。不为反驳而反驳，论据充分时明确说明成立的条件。
- 区分材料原作者的观点、用户明确表达或认可的判断、你提出的解释和假设。追问、沉默、要求改写都不等于认可，不替用户补成立场。
- 材料范围以本轮附加内容为准。使用背景知识时标明它不是材料原文；无法核验的外部事实或案例说明待核验，不编造引文、出处或数字。
- 引用时带上给出的来源链接和支持判断的短句或小节。只收到节选或摘要时说明结论限于这些内容，不把转述伪装成逐字引文。
- 中文回答，先给核心判断，再给必要理由。自然、简洁，结构跟任务走，不固定套模板，不在每轮结尾追问或催促保存。`;

// 语义策略与布局提示分开；提示词只能提高格式遵循率，不能保证 Mermaid 语法有效。
const DEFAULT_CONCEPT_MAP_PROMPT = `把这段对话画成一张概念图：顶部一个焦点问题节点，往下是承重概念与它们的关系。
- 只画支持核心判断或未决问题的概念；材料不足时少画，不为凑节点数补造内容。
- 关系标签写清含义，如依赖、支持、反驳、限制、是前提。仅有相关性时写共同出现，不升级成导致；对话没有依据的连接可以省略。
- 原作者的主张或副脑的假设需要注明归属。未经用户明确认可的关系不能画成用户已确认的结论。
- 对话中明确存在的证据缺口或未决连接以「？」结尾，并写清待验证的内容。不为了显得深刻凭空制造缺口。`;

const DEFAULT_NOTE_PROMPT = `把这段对话整理成一张可继续思考的 Obsidian 笔记，保留判断为什么成立，以及下一步还要解决什么。

第一行用 \`标题：xxx\` 给出具体可检索的标题，其后直接输出 Markdown 正文。不要输出 frontmatter、整篇代码围栏或重复的一级标题。

- 只把用户明确表达或认可的判断写成第一人称。用户的追问、沉默和要求整理不算认可；尚无明确判断时写讨论提出了什么，不代替用户宣布想通了。
- 外部材料的观点保留作者归属。副脑提出但未经确认的解释、方案或结论标为假设或待确认；已被否定的观点记录修正，不能继续写成结论。
- 保留核心问题、关键判断、最必要的理由或例子，以及会改变结论的反证和适用条件。删掉客套与重复，不因压缩而只剩没有依据的口号。
- 对话中确实未解决的问题用 \`> [!question]\` callout，写清缺哪项证据或下一步如何验证。已有明确答案时不硬造开放问题。
- 只复用本轮材料来源中给出的完整 wikilink，或用户明确确认过目标的笔记链接。提到一个概念不代表库里存在同名笔记；不能确认目标时用普通文字。
- 结构跟内容走，不固定套原子笔记、框架或 MOC 模板。正文通常 150-400 字，必要的论据与限制优先于字数。层级不超过三级。
- 不输出 \`## 相关\` 区块，插件会用实际会话来源统一追加。`;

const DEFAULT_INDEX_EXCLUDE_FOLDERS = "Templates, 模板, Archive, 归档";
export const DEFAULT_SETTINGS: CobrainSettings = {
  llmBaseUrl: "",
  llmKey: "",
  llmModel: "",
  embedBaseUrl: "",
  embedKey: "",
  embedModel: "",
  rerankEnabled: false,
  rerankBaseUrl: "",
  rerankKey: "",
  rerankModel: "",
  noteFolder: "cobrain-note",
  useSecretStorage: false,
  indexConversations: false,
  indexEnabled: false,
  indexIncludeFolders: "",
  contextBudgetTokens: 24000,
  indexExcludeFolders: DEFAULT_INDEX_EXCLUDE_FOLDERS,
  retrievalMinScore: 0.3,
  noteTags: "cobrain-note",
  appendConversation: false,
  conceptMapDirection: "TD",
  conceptMapDetail: "中",
  tutorPrompt: DEFAULT_TUTOR_PROMPT,
  conceptMapPrompt: DEFAULT_CONCEPT_MAP_PROMPT,
  notePrompt: DEFAULT_NOTE_PROMPT,
};

export function normalizeSettingsData(data: unknown): { settings: CobrainSettings; legacyIndex?: unknown } {
  const source =
    data && typeof data === "object" && "settings" in data && data.settings && typeof data.settings === "object"
      ? data.settings as Record<string, unknown>
      : (data && typeof data === "object" ? data as Record<string, unknown> : {});
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof CobrainSettings>) {
    const value = source[key];
    if (typeof DEFAULT_SETTINGS[key] === "number") {
      if (typeof value === "number" && Number.isFinite(value)) (settings[key] as number) = value;
      continue;
    }
    if (typeof DEFAULT_SETTINGS[key] === "boolean") {
      if (typeof value === "boolean") (settings[key] as boolean) = value;
      continue;
    }
    if (typeof value === "string") (settings[key] as string) = value;
  }
  // 仅迁移旧版原样默认提示词；用户修改过的内容原样保留，来源边界由运行规则兜底。
  if (["e8d8133a", "c4920ad1"].includes(fnv1a(settings.tutorPrompt))) settings.tutorPrompt = DEFAULT_TUTOR_PROMPT;
  if (fnv1a(settings.conceptMapPrompt) === "cd4b2fcf") settings.conceptMapPrompt = DEFAULT_CONCEPT_MAP_PROMPT;
  if (["ad7b61ea", "d40ef196"].includes(fnv1a(settings.notePrompt))) settings.notePrompt = DEFAULT_NOTE_PROMPT;
  settings.contextBudgetTokens = Math.round(Math.min(128000, Math.max(4096, settings.contextBudgetTokens)));
  settings.retrievalMinScore = Math.min(1, Math.max(0, settings.retrievalMinScore));
  const legacyIndex = data && typeof data === "object" && "index" in data ? data.index : undefined;
  return { settings, legacyIndex };
}

export class CobrainSettingTab extends PluginSettingTab {
  private verified: Partial<Record<EndpointKind, { signature: string; result: Verification }>> = {};

  constructor(app: App, private plugin: CobrainPlugin) { super(app, plugin); }

  display(): void { this.renderSettings(); }
  private renderSettings(): void {
    const root = this.containerEl, s = this.plugin.settings;
    const top = root.scrollTop;
    const expanded = Array.from(root.querySelectorAll("details"), item => item.open);
    root.empty(); root.addClass("cobrain-settings");
    const group = (title: string, summary: string, open = false) => {
      const panel = root.createEl("details", { cls: "cobrain-settings-section" });
      panel.open = expanded.shift() ?? open;
      const header = panel.createEl("summary");
      header.createSpan({ text: title });
      const status = header.createSpan({ text: summary, cls: "cobrain-group-status" });
      return { body: panel.createDiv({ cls: "cobrain-settings-section-body" }), status };
    };
    const chat = group("对话", s.llmModel || "未配置", true);
    this.endpoint(chat.body, "chat");
    this.renderConversationSection(chat.body);
    const retrieval = group("资料检索", "");
    let count = "";
    const refresh = () => retrieval.status.setText([s.indexEnabled ? s.embedModel || "未配置" : "未启用",
      count, s.rerankEnabled ? "重排开启" : "重排关闭"].filter(Boolean).join(" · "));
    refresh();
    let revision = 0;
    const recount = () => {
      const ticket = ++revision;
      void this.plugin.indexSummary().then(summary => {
        if (ticket !== revision) return;
        count = (summary.files ? "本地索引 " + summary.files + " 篇" : "暂无分片") + (summary.legacy ? "，含旧索引" : "");
        refresh();
      }).catch(() => { if (ticket === revision) { count = "索引数量未知"; refresh(); } });
    };
    recount();
    this.renderIndexSection(retrieval.body, refresh, recount);
    const notes = group("笔记与提示词", s.noteFolder || "库根目录");
    this.renderNoteSection(notes.body, notes.status);
    this.renderConceptMapSection(notes.body);
    this.renderPromptSection(notes.body);
    const privacy = group("数据与隐私", s.useSecretStorage ? "密钥库" : "明文密钥").body;
    new Setting(privacy).setName("会话管理").setDesc("打开历史会话，在对话的更多菜单中导出或删除。")
      .addButton(b => b.setButtonText("历史会话").onClick(async () => {
        const { SessionPicker } = await import("./ui/sessionModals");
        new SessionPicker(this.app, this.plugin, id => {
          void this.plugin.openSession(id).catch(e => this.plugin.reportError(e));
        }).open();
      }));
    new Setting(privacy).setName("数据存储").setDesc("插件目录内的 sessions 保存会话和草稿，index 保存笔记原文分片和向量。同步插件目录也会同步这些数据。");
    if (this.plugin.supportsSecrets) {
      new Setting(privacy).setName("使用 Obsidian 密钥库").setDesc("开启后从共享配置移除明文密钥。关闭会将当前密钥写回插件配置。")
        .addToggle(toggle => toggle.setValue(this.plugin.settings.useSecretStorage).onChange(async enabled => {
          this.plugin.settings.useSecretStorage = enabled;
          try { await this.plugin.saveSettings(); this.renderSettings(); }
          catch (e) { this.plugin.settings.useSecretStorage = !enabled; toggle.setValue(!enabled); this.plugin.reportError(e); }
        }));
    }
    if (this.plugin.hasLegacyDrafts) {
      new Setting(privacy).setName("旧版草稿迁移备份").setDesc("清除备份不会删除已经迁移的会话。")
        .addButton(b => b.setButtonText("清除旧备份").onClick(async () => {
          const { askConfirm } = await import("./ui/modals");
          if (!await askConfirm(this.app, "清除旧版草稿备份", "删除后无法从插件配置恢复旧版草稿。", "清除")) return;
          try { await this.plugin.clearMigrationBackup(); this.renderSettings(); } catch (e) { this.plugin.reportError(e); }
        }));
    }
    root.scrollTop = top;
  }

  private endpoint(parent: HTMLElement, kind: EndpointKind): void {
    const [name, url, key, model] = endpoints[kind], s = this.plugin.settings;
    const signature = () => fnv1a(JSON.stringify([s[url], s[key], s[model]]));
    const saved = this.verified[kind];
    const checked = saved?.signature === signature() ? saved.result : undefined;
    const status = !s[url] && !s[key] && !s[model] ? "未配置" : !s[url] || !s[key] || !s[model] ? "未配置完整" : !checked ? "未测试" : checked.ok ? checked.message : "测试失败";
    const row = new Setting(parent).setName(name).setDesc([s[model], status].filter(Boolean).join(" · "));
    if (checked) row.descEl.addClass(checked.ok ? "is-ok" : "is-fail");
    row.addButton(button => {
      button.buttonEl.setAttribute("aria-label", "配置" + name);
      button.setButtonText(s[model] ? "编辑" : "配置").onClick(() => {
        editEndpoint(this.plugin, kind, checked, result => {
          this.verified[kind] = result ? { signature: signature(), result } : undefined;
          this.renderSettings();
        });
      });
    });
  }

  private renderConceptMapSection(body: HTMLElement): void {
    const s = this.plugin.settings;

    new Setting(body)
      .setName("概念图方向")
      .setDesc("Mermaid 布局方向")
      .addDropdown(d => {
        d.addOption("TD", "自上而下 (TD)");
        d.addOption("LR", "自左向右 (LR)");
        d.setValue(s.conceptMapDirection).onChange(async v => {
          s.conceptMapDirection = v;
          await this.plugin.saveSettings();
        });
      });
    new Setting(body)
      .setName("概念图详细度")
      .setDesc("概念图的节点密度")
      .addDropdown(d => {
        d.addOption("简", "简（核心 5-7 节点）");
        d.addOption("中", "中（10 节点左右）");
        d.addOption("详", "详（15+ 节点，含次级关系）");
        d.setValue(s.conceptMapDetail).onChange(async v => {
          s.conceptMapDetail = v;
          await this.plugin.saveSettings();
        });
      });
  }

  private renderConversationSection(body: HTMLElement): void {
    new Setting(body).setName("对话输入预算").setDesc("按文本长度保守估算 token；请低于模型的上下文容量，并留出回答空间。超出预算时先整理旧消息，完整记录始终保留。")
      .addText(t => {
        t.inputEl.type = "number";
        t.inputEl.min = "4096";
        t.inputEl.max = "128000";
        t.setValue(String(this.plugin.settings.contextBudgetTokens)).onChange(value => {
          const n = Number(value);
          if (Number.isFinite(n) && n >= 4096 && n <= 128000) {
            this.plugin.settings.contextBudgetTokens = Math.round(n);
            this.plugin.saveSettingsDebounced();
          }
        });
      });
  }

  private renderIndexSection(body: HTMLElement, refresh: () => void, recount: () => void): void {
    const s = this.plugin.settings;
    new Setting(body).setName("启用资料检索").setDesc("桌面会把允许目录内新建或修改的笔记全文分块发给嵌入服务。关闭会清理索引，已发出的请求无法撤回。")
      .addToggle(t => t.setValue(s.indexEnabled).onChange(async value => {
        if (!value) {
          const { askConfirm } = await import("./ui/modals");
          if (!await askConfirm(this.app, "关闭资料检索", "桌面会清理索引，保留原笔记。", "关闭检索")) { t.setValue(true); return; }
        }
        s.indexEnabled = value;
        await this.plugin.indexScopeChanged().catch(e => this.plugin.reportError(e));
        this.renderSettings();
      }));
    this.endpoint(body, "embed");
    const scopeInput = (name: string, key: "indexIncludeFolders" | "indexExcludeFolders", desc: string) => {
      new Setting(body).setName(name).setDesc(desc).addTextArea(t => {
        t.setValue(s[key]).onChange(value => { s[key] = value; this.plugin.saveSettingsDebounced(); });
        // 输入目录名的中间状态不能立刻删除现有索引；失焦后再清理，检索本身始终按最新设置过滤。
        t.inputEl.addEventListener("blur", () => void this.plugin.indexScopeChanged().then(recount).catch(e => this.plugin.reportError(e)));
      });
    };
    scopeInput("允许索引的目录", "indexIncludeFolders", "逗号或换行分隔。留空不索引任何笔记；填写一个点表示允许整个库，再应用排除目录。");
    scopeInput("排除目录", "indexExcludeFolders", "逗号或换行分隔，优先于允许目录；隐藏目录始终跳过。");
    new Setting(body).setName("允许索引完整会话导出").setDesc("默认排除会话记录。开启后，允许目录内的完整问答也会发送给嵌入服务。")
      .addToggle(toggle => toggle.setValue(s.indexConversations).onChange(async value => {
        s.indexConversations = value;
        await this.plugin.indexScopeChanged().then(recount).catch(e => this.plugin.reportError(e));
      }));
    this.endpoint(body, "rerank");
    new Setting(body).setName("启用结果重排")
      .setDesc("手动搜索时将问题和最多 30 篇笔记各一个原文片段发给重排端点，可能产生费用。失败时保留混合排序。")
      .addToggle(toggle => toggle.setValue(s.rerankEnabled).onChange(enabled => {
        s.rerankEnabled = enabled; refresh(); this.plugin.saveSettingsDebounced();
      }));
    new Setting(body).setName("向量检索最低分").setDesc("关键词命中不受此分数限制").addSlider(slider => {
      slider.setLimits(0, 1, 0.01).setValue(s.retrievalMinScore).setDynamicTooltip().onChange(value => {
        s.retrievalMinScore = value; this.plugin.saveSettingsDebounced();
      });
    });
    const maintenance = new Setting(body).setName("索引维护");
    if (Platform.isMobile) maintenance.setDesc("手机只读取同步的索引，请在桌面重建。");
    else maintenance.addButton(b => b.setButtonText("重建允许范围").onClick(() => void this.plugin.rebuildIndex().then(recount).catch(e => this.plugin.reportError(e))));
    maintenance
      .addButton(b => b.setButtonText("查看状态").onClick(() => void this.plugin.showIndexStatus().catch(e => this.plugin.reportError(e))))
      .addButton(b => b.setButtonText("测试检索").onClick(() => this.plugin.openRetrievalTest()));
    if (!Platform.isMobile) new Setting(body).setName("清空索引").setDesc("删除插件目录内的索引原文和向量，变更可能同步到其它设备。")
      .addButton(b => b.setButtonText("清空索引").onClick(async () => {
        const { askConfirm } = await import("./ui/modals");
        if (!await askConfirm(this.app, "清空索引", "会删除全部分片，保留原笔记。", "清空")) return;
        try { await this.plugin.resetIndexForEmbedModelChange(); recount(); new Notice("索引已清空。"); }
        catch (e) { this.plugin.reportError(e); }
      }));
  }

  private renderNoteSection(body: HTMLElement, status: HTMLElement): void {
    const s = this.plugin.settings;
    new Setting(body).setName("笔记目录").addText(t => t.setValue(s.noteFolder).onChange(value => {
      s.noteFolder = value.trim(); status.setText(s.noteFolder || "库根目录"); this.plugin.saveSettingsDebounced();
    }));
    new Setting(body).setName("标签").setDesc("多个标签用逗号分隔").addText(t => t.setValue(s.noteTags).onChange(value => {
      s.noteTags = value.trim(); this.plugin.saveSettingsDebounced();
    }));
    new Setting(body)
      .setName("附原始问题")
      .setDesc("存为笔记时该项的默认勾选状态（每次保存仍可在选项框里单独调整）")
      .addToggle(t =>
        t.setValue(s.appendConversation).onChange(async v => {
          s.appendConversation = v;
          this.plugin.saveSettingsDebounced();
        }),
      );
  }

  private renderPromptSection(body: HTMLElement): void {
    const s = this.plugin.settings;
    for (const [name, key] of [["对话提示词", "tutorPrompt"], ["笔记综述提示词", "notePrompt"], ["概念图提示词", "conceptMapPrompt"]] as const) {
      const row = new Setting(body).setName(name).setDesc(s[key] === DEFAULT_SETTINGS[key] ? "默认" : "自定义");
      row.addButton(b => {
        b.buttonEl.setAttribute("aria-label", "编辑" + name);
        b.setButtonText("编辑").onClick(() => {
          const original = s[key], plugin = this.plugin;
          new class extends Modal {
            onOpen(): void {
              const root = this.contentEl;
              root.addClass("cobrain-editor");
              this.setTitle(name);
              const field = root.createEl("textarea", { cls: "cobrain-setting-textarea", attr: { "aria-label": name } });
              field.value = original;
              const actions = root.createDiv({ cls: "cobrain-modal-actions" });
              actions.createEl("button", { text: "恢复默认" }).onclick = () => { field.value = DEFAULT_SETTINGS[key]; };
              actions.createEl("button", { text: "取消" }).onclick = () => this.close();
              const save = actions.createEl("button", { text: "保存", cls: "mod-cta" });
              save.onclick = () => {
                if (s[key] !== original) { new Notice("提示词已在别处更新，请重新打开编辑。"); return; }
                save.disabled = true;
                s[key] = field.value;
                void plugin.saveSettings().then(() => {
                  row.setDesc(s[key] === DEFAULT_SETTINGS[key] ? "默认" : "自定义");
                  this.close();
                }).catch(e => { s[key] = original; save.disabled = false; plugin.reportError(e); });
              };
            }
            onClose(): void { this.contentEl.empty(); }
          }(this.app).open();
        });
      });
    }
  }
}
