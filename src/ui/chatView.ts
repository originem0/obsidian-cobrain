import { Component, ItemView, WorkspaceLeaf, MarkdownRenderer, Notice, Menu, TFile, Platform, setIcon } from "obsidian";
import type { ViewStateResult } from "obsidian";
import type CobrainPlugin from "../main";
import type { ChatSession, MaterialReference } from "../chat/session";
import { conversationMarkdown, randomId } from "../chat/session";
import { readMaterials } from "../chat/materials";
import type { ContextOpts } from "../tutor/tutor";
import { same } from "../chat/sessionMerge";
import { ChatRequest, pendingKey, type Task } from "../chat/request";
import { stripTrailingRelatedSection } from "../util/noteFormat";
import { fnv1a64 } from "../util/hash";
import { extractMermaid } from "../util/mermaid";
import { makeCancellable, CancelledError } from "../util/cancellable";
import { formatNote, saveNote, saveConversation } from "../noteWriter";
import { type SaveOptions, askConfirm, askPrompt, askSaveOptions } from "./modals";
import { SessionPicker, MaterialModal, NotePicker } from "./sessionModals";
import { RetrievalModal } from "./retrievalModal";

export const VIEW_TYPE_COBRAIN_CHAT = "cobrain-chat";
export function shouldSendOnEnter(event: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "isComposing" | "keyCode">, mobile: boolean, composing = false): boolean {
  return event.key === "Enter" && !event.isComposing && !composing && event.keyCode !== 229
    && !event.shiftKey && (!mobile || event.ctrlKey || event.metaKey);
}
export function nearBottom(el: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 72;
}
export function sessionSignature(session: ChatSession): string {
  return fnv1a64(JSON.stringify({ history: session.history, materials: session.materials, mermaid: session.lastMermaid }));
}

export class ChatView extends ItemView {
  private session: ChatSession | null = null;
  private messagesEl!: HTMLElement;
  private olderBtn!: HTMLButtonElement;
  private titleEl!: HTMLElement;
  private materialBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private bottomBtn!: HTMLButtonElement;
  private composing = false;
  private request?: ChatRequest;
  private edits = 0;
  private shownMaterials: MaterialReference[] = [];
  private switchTicket = 0;
  private busy = false;
  private closed = false;
  private generation = 0;
  private renderedFrom = 0;
  private following = true;
  private currentAbort: AbortController | null = null;
  private currentCancel: (() => void) | null = null;
  private currentTask: Promise<void> | null = null;
  private renderers = new Map<HTMLElement, Component>();

  constructor(leaf: WorkspaceLeaf, private plugin: CobrainPlugin, private viewType = VIEW_TYPE_COBRAIN_CHAT) { super(leaf); }
  get sessionId(): string | null { return this.session?.id ?? null; }
  getViewType(): string { return this.viewType; }
  getDisplayText(): string { return this.session?.title ?? "副脑"; }
  getIcon(): string { return "brain"; }
  getState(): Record<string, unknown> { return { sessionId: this.sessionId }; }
  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const id = state && typeof state === "object" && "sessionId" in state ? state.sessionId : null;
    const session = typeof id === "string" && this.plugin.sessions.has(id)
      ? await this.plugin.sessions.get(id) : await this.plugin.initialSession(this.viewType);
    await this.openSession(session);
    await super.setState(state, result);
  }
  async onOpen(): Promise<void> {
    this.closed = false;
    const root = this.contentEl;
    root.empty(); root.addClass("cobrain-root");
    const top = root.createDiv({ cls: "cobrain-top" });
    const header = top.createDiv({ cls: "cobrain-header" });
    this.titleEl = header.createDiv({ cls: "cobrain-title", text: "副脑" });
    const history = this.iconButton(header, "history", "历史会话");
    history.onclick = () => new SessionPicker(this.app, this.plugin, id => this.ui(() => this.plugin.openSession(id, this))).open();
    const fresh = this.iconButton(header, "plus", "新建对话");
    fresh.onclick = () => this.ui(() => this.plugin.startConversation(this));
    const more = this.iconButton(header, "more-horizontal", "更多操作");
    more.onclick = event => this.showMenu(event);
    const scope = top.createDiv({ cls: "cobrain-scope" });
    this.materialBtn = scope.createEl("button", { cls: "cobrain-scope-button", text: "选择讨论文档" });
    this.materialBtn.onclick = () => this.editMaterials();
    scope.createEl("button", { text: "＋ 添加材料", cls: "cobrain-attach" }).onclick = () => this.addMaterials(false);
    scope.createEl("button", { text: "查找资料", cls: "cobrain-find" }).onclick = () => this.addMaterials(true);
    const area = root.createDiv({ cls: "cobrain-reading-area" });
    this.messagesEl = area.createDiv({ cls: "cobrain-messages", attr: { role: "log", "aria-label": "对话记录" } });
    this.messagesEl.onscroll = () => {
      this.following = nearBottom(this.messagesEl);
      this.bottomBtn.hidden = this.following;
    };
    this.bottomBtn = area.createEl("button", { text: "回到最新", cls: "cobrain-jump-bottom" });
    this.bottomBtn.hidden = true;
    this.bottomBtn.onclick = () => this.scrollToBottom();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => { if (this.following && !this.closed) this.scrollToBottom(); });
      observer.observe(this.messagesEl);
      this.register(() => observer.disconnect());
    }
    this.statusEl = root.createDiv({ cls: "cobrain-status", attr: { "aria-live": "polite" } });
    this.statusEl.hidden = true;
    const composer = root.createDiv({ cls: "cobrain-composer" });
    this.inputEl = composer.createEl("textarea", { cls: "cobrain-input", attr: {
      rows: "1", placeholder: "围绕这些材料继续聊…", "aria-label": "发给副脑的消息", name: "cobrain-message", autocomplete: "off",
    } });
    this.sendBtn = composer.createEl("button", { text: "发送", cls: "cobrain-send mod-cta" });
    this.sendBtn.onclick = () => this.busy ? this.stop() : this.ui(() => this.send());
    this.inputEl.oninput = () => {
      this.edits++; this.autoGrow();
      if (this.session) { this.session.composer = this.inputEl.value; this.ui(() => this.plugin.persistSession(this.session!, false)); }
    };
    this.inputEl.addEventListener("compositionstart", () => { this.composing = true; });
    this.inputEl.addEventListener("compositionend", () => { this.composing = false; });
    this.inputEl.onkeydown = event => {
      if (shouldSendOnEnter(event, Platform.isMobile, this.composing)) {
        event.preventDefault(); if (!this.busy) this.ui(() => this.send());
      }
    };
    // 切回窗口或从后台恢复时接上其它设备的更新，减少在旧内容上继续编辑。
    const doc = this.contentEl.ownerDocument, win = doc.defaultView ?? window;
    const catchUp = () => {
      const session = this.session;
      if (session && !this.busy) this.ui(() => this.plugin.sessions.reconcile(session));
    };
    this.registerDomEvent(win, "focus", catchUp);
    this.registerDomEvent(doc, "visibilitychange", () => { if (doc.visibilityState === "visible") catchUp(); });
  }
  private iconButton(parent: HTMLElement, icon: string, label: string): HTMLButtonElement {
    const button = parent.createEl("button", { cls: "cobrain-icon-button" });
    button.setAttribute("aria-label", label); button.title = label; setIcon(button, icon);
    if (!button.querySelector("svg") && !button.textContent) button.textContent = icon === "plus" ? "+" : icon === "history" ? "历史" : "⋯";
    return button;
  }
  private ui(action: () => Promise<unknown>): void { void action().catch(e => this.plugin.reportError(e)); }
  async openSession(session: ChatSession): Promise<void> {
    if (this.session === session || this.closed) return;
    const ticket = ++this.switchTicket;
    this.stop();
    if (this.currentTask) await this.currentTask;
    if (this.session) await this.plugin.persistSession(this.session);
    if (ticket !== this.switchTicket || this.closed) return;
    this.generation++;
    const previous = this.session;
    this.session = session;
    if (previous) this.plugin.releaseSession(previous, this);
    this.inputEl.value = session.composer;
    this.setStatus(""); this.autoGrow(); this.refreshSessionHeader();
    await this.renderHistory();
    if (ticket !== this.switchTicket || this.closed) return;
    await this.plugin.rememberSession(session.id);
    this.app.workspace.requestSaveLayout();
    this.scrollToBottom();
  }
  refreshSessionHeader(): void {
    if (!this.session || !this.titleEl) return;
    this.titleEl.setText(this.session.title); this.titleEl.title = this.session.title;
    const materials = this.session.materials;
    this.shownMaterials = materials.map(m => ({ ...m }));
    const first = materials[0];
    const name = first?.path.split("/").pop()?.replace(/\.md$/i, "");
    const label = first ? (first.kind === "selection" ? "选文 · " : "文档 · ") + name : "仅对话";
    this.materialBtn.empty();
    this.materialBtn.createSpan({ text: label });
    if (materials.length > 1) this.materialBtn.createSpan({ text: materials.length + " 项" });
    this.materialBtn.createSpan({ text: "▾", attr: { "aria-hidden": "true" } });
    this.materialBtn.classList.toggle("has-materials", !!first);
    this.inputEl.placeholder = first ? "围绕这些材料继续聊…" : "输入问题…";
    this.messagesEl.querySelector(".cobrain-empty p")?.setText(first ? "可以解释一个概念，追问一段论证，或沿着一个问题往下想。" : "添加一篇文档，或直接开始对话。");
    this.materialBtn.title = `${materials.map(m => m.path).join("\n") || "添加文档，无需索引"}\n点击管理本会话范围`;
    this.materialBtn.setAttribute("aria-label", `管理讨论范围，${label}，${materials.length} 项`);
  }
  async refreshStoredSession(): Promise<void> {
    if (this.closed || !this.session) return;
    this.refreshSessionHeader();
    if (this.busy) return;
    const top = this.messagesEl.scrollTop, following = this.following;
    // 只在草稿确实变化时重设输入框，否则正在输入时光标会跳到末尾。
    if (this.inputEl.value !== this.session.composer) { this.inputEl.value = this.session.composer; this.autoGrow(); }
    await this.renderHistory();
    if (following) this.scrollToBottom(); else this.messagesEl.scrollTop = top;
  }
  private addMaterials(search: boolean): void {
    const session = this.session;
    if (!session || this.busy || this.closed) return;
    const attach = (items: MaterialReference[]) => {
      if (this.closed || this.busy || session !== this.session) { new Notice("会话已变化，未添加材料。"); return; }
      const before = session.materials.length;
      for (const item of items) if (!session.materials.some(m => m.id === item.id)) session.materials.push(item);
      const added = session.materials.length - before;
      if (!added) { new Notice("所选文档已在讨论范围中。"); return; }
      this.refreshSessionHeader();
      this.ui(() => this.plugin.persistSession(session));
      new Notice("已添加 " + added + " 篇文档");
    };
    if (search) new RetrievalModal(this.app, this.plugin, attach).open();
    else new NotePicker(this.app, file => attach([this.plugin.documentReference(file)])).open();
  }
  private editMaterials(): void {
    const session = this.session;
    if (!session || this.busy) return;
    new MaterialModal(this.app, this.plugin, session, () => {
      if (this.session === session) this.refreshSessionHeader();
      this.ui(() => this.plugin.persistSession(session));
    }).open();
  }
  attachSelection(reference: MaterialReference): void {
    const session = this.session;
    if (!session || this.busy) return;
    session.materials = session.materials.filter(m => m.path !== reference.path || m.kind !== "document");
    session.materials.push(reference);
    this.refreshSessionHeader(); this.inputEl.focus();
    this.ui(() => this.plugin.persistSession(session));
    if (session.materials.length > 1) this.editMaterials();
  }
  private showMenu(event: MouseEvent): void {
    const session = this.session;
    if (!session) return;
    const menu = new Menu();
    const add = (title: string, icon: string, action: () => Promise<unknown>, disabled = false) => {
      menu.addItem(item => item.setTitle(title).setIcon(icon).setDisabled(disabled).onClick(() => this.ui(action)));
    };
    if (this.titleEl.getClientRects().length === 0) {
      menu.addItem(item => item.setTitle("历史会话").setIcon("history").onClick(() => {
        new SessionPicker(this.app, this.plugin, id => this.ui(() => this.plugin.openSession(id, this))).open();
      }));
      add("新建对话", "plus", () => this.plugin.startConversation(this));
      menu.addSeparator();
    }
    add("整理为笔记", "file-plus", () => this.saveAsNote(), this.busy || !session.history.length);
    if (session.lastSavedNote) add("重新整理为笔记", "refresh-cw", () => this.saveAsNote(true), this.busy);
    add("导出完整会话", "download", () => this.exportConversation(), this.busy || !session.history.length);
    menu.addSeparator();
    add("推敲观点", "scan-search", () => this.startResponse("critique"), this.busy || !session.history.length);
    add("生成概念图", "network", () => this.startResponse("concept"), this.busy || !session.history.length);
    menu.addSeparator();
    add("重命名会话", "pencil", async () => {
      const title = await askPrompt(this.app, "会话名称", session.title);
      if (title) { session.title = title; this.refreshSessionHeader(); await this.plugin.persistSession(session); }
    });
    if (!Platform.isMobile) add("新开对话面板", "panel-right-open", () => this.plugin.openNewChatView());
    menu.addItem(item => item.setTitle("设置").setIcon("settings").onClick(() => this.plugin.openPluginSettings()));
    menu.addSeparator();
    add("删除当前会话", "trash", async () => {
      if (!await askConfirm(this.app, "删除这段会话", "会删除这段会话的完整记录，已导出的笔记、旧版迁移备份和未合并的设备记录会保留。", "删除会话")) return;
      this.stop(); if (this.currentTask) await this.currentTask;
      await this.plugin.deleteSession(session.id);
    });
    menu.showAtMouseEvent(event);
  }
  private autoGrow(): void {
    this.inputEl.addClass("cobrain-input-measuring");
    const height = this.inputEl.scrollHeight + 2;
    this.inputEl.removeClass("cobrain-input-measuring");
    this.inputEl.setCssProps({ "--cobrain-input-height": `${height}px` });
  }
  private setStatus(text: string): void {
    if (this.closed) return;
    this.statusEl.setText(text); this.statusEl.title = text; this.statusEl.hidden = !text;
  }
  private setBusy(busy: boolean): void {
    this.busy = busy;
    if (this.closed) return;
    this.sendBtn.setText(busy ? "停止" : "发送");
    this.sendBtn.setAttribute("aria-label", busy ? "停止当前回答" : "发送消息");
    this.contentEl.classList.toggle("is-busy", busy);
    this.contentEl.querySelectorAll<HTMLButtonElement>(".cobrain-scope button").forEach(b => { b.disabled = busy; });
    // 保留输入能力，手机键盘不会因禁用输入框反复收起，也可以在等待时起草下一问。
  }
  private scrollToBottom(): void {
    this.following = true;
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    this.bottomBtn.hidden = true;
  }
  private clearMessages(): void {
    for (const component of this.renderers.values()) this.removeChild(component);
    this.renderers.clear(); this.messagesEl.empty();
  }
  private async renderAssistant(body: HTMLElement, text: string): Promise<void> {
    const previous = this.renderers.get(body);
    if (previous) this.removeChild(previous);
    const component = new Component(); this.addChild(component); this.renderers.set(body, component);
    body.empty(); await MarkdownRenderer.render(this.app, text, body, "", component);
  }
  private messageActions(el: HTMLElement, role: "user" | "assistant", text: () => string): void {
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", role === "user" ? "我的提问" : "副脑回答");
    const actions = el.createDiv({ cls: "cobrain-message-actions" });
    const copy = actions.createEl("button", { cls: "cobrain-copy", text: "复制" });
    copy.setAttribute("aria-label", role === "user" ? "复制这条提问" : "复制这条回答");
    copy.onclick = () => this.ui(async () => { await navigator.clipboard.writeText(text()); new Notice("已复制"); });
    if (role === "assistant") {
      // 这两个操作针对整段会话，只在最近一条完整回答下展示。
      const note = actions.createEl("button", { text: "整理笔记", cls: "cobrain-session-action" });
      note.title = "将整段会话整理为笔记";
      note.onclick = () => this.ui(() => this.saveAsNote());
      const critique = actions.createEl("button", { text: "推敲观点", cls: "cobrain-session-action" });
      critique.title = "推敲当前会话的观点";
      critique.onclick = () => this.ui(() => this.startResponse("critique"));
    }
  }
  private turnMaterials(el: HTMLElement, used: ChatRequest["used"]): void {
    if (!used?.length || el.querySelector(".cobrain-turn")) return;
    const turn = el.createEl("details", { cls: "cobrain-turn" });
    el.querySelector(".cobrain-message-actions")?.before(turn);
    turn.createEl("summary", { text: "本轮材料 · " + used.length + " 项" });
    turn.ontoggle = () => {
      if (!turn.open) return;
      turn.querySelectorAll(".cobrain-turn-row, :scope > .cobrain-muted").forEach(row => row.remove());
      turn.createDiv({ text: "本轮发送给模型的材料，具体引用请核对原文。", cls: "cobrain-muted" });
      for (const ref of used) {
        const row = turn.createDiv({ cls: "cobrain-turn-row" });
        const link = row.createEl("a", { text: ref.path.replace(/\.md$/i, ""), href: "#" });
        link.onclick = event => {
          event.preventDefault();
          if (!(this.app.vault.getAbstractFileByPath(ref.path) instanceof TFile)) { new Notice("原文已移动或删除。"); return; }
          this.ui(() => this.app.workspace.openLinkText(ref.path, ""));
        };
        const selection = ref.kind === "selection";
        const origin = new Map([["self", "我的笔记"], ["external", "外部材料"], ["generated", "AI 整理"]]).get(ref.origin) ?? "归属未确认";
        const desc = row.createDiv({ cls: "cobrain-muted", text: [selection ? "选文" : "文档", ref.ranges, origin].join(" · ") });
        desc.title = "材料版本 " + ref.version;
        if (selection) {
          const snapshot = this.session?.materials.find(m => m.kind === "selection" && m.path === ref.path && fnv1a64(m.text ?? "") === ref.version);
          if (snapshot) row.createDiv({ cls: "cobrain-selection-preview", text: snapshot.text });
          else row.createDiv({ cls: "cobrain-muted", text: "选文快照已不在会话中。" });
        } else {
          const reference: MaterialReference = { id: "document:" + ref.path, path: ref.path, kind: "document", origin: "unknown" };
          void readMaterials(this.app, [reference]).then(([doc]) => {
            if (fnv1a64(doc.text) !== ref.version) row.createDiv({ cls: "cobrain-muted", text: "原文已修改，链接打开当前版本。" });
          }).catch(() => row.createDiv({ cls: "cobrain-muted", text: "原文已移动或无法读取。" }));
        }
      }
    };
  }
  private async bubble(role: "user" | "assistant", text: string, index?: number): Promise<HTMLElement> {
    const el = this.messagesEl.createDiv({ cls: `cobrain-bubble cobrain-bubble-${role}` });
    if (index !== undefined) el.dataset.historyIndex = String(index);
    const body = el.createDiv({ cls: "cobrain-body" });
    this.messageActions(el, role, () => text);
    if (role === "assistant") {
      if (index !== undefined) this.turnMaterials(el, this.session?.history[index]?.materials);
      await this.renderAssistant(body, text);
    } else body.setText(text);
    return el;
  }
  private async renderHistory(): Promise<void> {
    if (!this.session) return;
    const gen = ++this.generation;
    this.clearMessages();
    this.olderBtn = this.messagesEl.createEl("button", { cls: "cobrain-load-older" });
    this.renderedFrom = Math.max(0, this.session.history.length - 60);
    this.updateOlderButton();
    this.olderBtn.onclick = () => this.ui(() => this.loadOlder());
    if (!this.session.history.length) {
      const empty = this.messagesEl.createDiv({ cls: "cobrain-empty" });
      empty.createDiv({ text: "从正在读的这一篇开始", cls: "cobrain-empty-title" });
      empty.createEl("p", { text: this.session.materials.length ? "文档已附加。可以解释一个概念，追问一段论证，或沿着一个问题往下想。" : "添加一篇文档，或直接开始对话。" });
      if (this.plugin.chatConfigProblem()) empty.createEl("button", { text: "配置对话模型" }).onclick = () => this.plugin.openPluginSettings();
    }
    for (let i = this.renderedFrom; i < this.session.history.length; i++) {
      if (gen !== this.generation || this.closed) return;
      const message = this.session.history[i];
      await this.bubble(message.role as "user" | "assistant", message.content, i);
    }
    if (gen === this.generation && !this.closed && pendingKey(this.session)) this.retryLine("上次回答尚未完成。");
  }
  private updateOlderButton(): void {
    this.olderBtn.hidden = this.renderedFrom === 0;
    this.olderBtn.setText(`显示更早的记录（还有 ${this.renderedFrom} 条）`);
  }
  private async loadOlder(): Promise<void> {
    if (!this.session || !this.renderedFrom) return;
    this.olderBtn.disabled = true;
    const gen = this.generation, before = this.messagesEl.scrollHeight, top = this.messagesEl.scrollTop;
    const from = Math.max(0, this.renderedFrom - 40);
    const anchor = this.olderBtn.nextSibling;
    for (let i = from; i < this.renderedFrom; i++) {
      const message = this.session.history[i];
      const el = await this.bubble(message.role as "user" | "assistant", message.content, i);
      if (gen !== this.generation) return;
      this.messagesEl.insertBefore(el, anchor);
    }
    this.renderedFrom = from; this.updateOlderButton(); this.olderBtn.disabled = false;
    this.messagesEl.scrollTop = top + this.messagesEl.scrollHeight - before;
  }
  private trimRendered(): void {
    const elements = this.messagesEl.querySelectorAll<HTMLElement>("[data-history-index]");
    if (elements.length <= 100 || !this.following) return;
    for (const el of Array.from(elements).slice(0, elements.length - 60)) {
      const body = el.querySelector<HTMLElement>(".cobrain-body");
      const renderer = body ? this.renderers.get(body) : null;
      if (renderer) { this.removeChild(renderer); this.renderers.delete(body!); }
      this.renderedFrom = Math.max(this.renderedFrom, Number(el.dataset.historyIndex) + 1); el.remove();
    }
    this.updateOlderButton();
  }
  private async send(): Promise<void> {
    const text = this.inputEl.value;
    if (text.trim()) await this.startResponse("ask", null, text);
  }
  private async startResponse(kind: Task, retry = this.session ? pendingKey(this.session) : null, text = ""): Promise<void> {
    const session = this.session;
    if (!session || this.busy || this.closed || (kind === "ask" && !text && !retry)) return;
    const problem = this.plugin.chatConfigProblem();
    if (problem) { new Notice(problem); return; }
    const ticket = this.switchTicket, edits = this.edits;
    const { llmBaseUrl, llmModel, llmKey } = this.plugin.settings;
    const owns = () => !this.closed && this.session === session && this.switchTicket === ticket;
    const request = new ChatRequest(session, kind, () => this.plugin.persistSession(session), () => owns()
      && llmBaseUrl === this.plugin.settings.llmBaseUrl && llmModel === this.plugin.settings.llmModel && llmKey === this.plugin.settings.llmKey);
    const release = this.plugin.acquireSessionRequest(session.id);
    if (!release) { new Notice("这段会话正在另一个面板中回答，请稍后继续。"); return; }
    this.request = request;
    const run = async () => {
      this.setBusy(true);
      const before = session.history.length, shown = this.shownMaterials;
      const synced = await request.wait(this.plugin.sessions.reconcile(session));
      if (!owns()) return;
      if (session.history.length !== before) await request.wait(this.renderHistory());
      if (!owns()) return;
      if (!synced || !same(shown, session.materials) || (text && (edits !== this.edits || text !== this.inputEl.value))
        || !request.accepts(text, text ? null : retry)) {
        this.setStatus("会话、草稿或材料已变化，本次未发送。请核对后再操作。");
        if (text && text !== session.composer && edits === this.edits
          && !session.history.slice(before).some(m => m.role === "user" && m.content === text.trim())) {
          const old = this.statusEl.createEl("details");
          old.createEl("summary", { text: "查看发送前的草稿" });
          old.createEl("pre", { text });
        }
        await request.wait(this.renderHistory());
        return;
      }
      this.messagesEl.querySelectorAll(".cobrain-empty, .cobrain-retry").forEach(el => el.remove());
      if (text) { this.inputEl.value = ""; this.autoGrow(); }
      await request.submit(text);
      if (text) {
        await this.bubble("user", text.trim(), session.history.length - 1);
        if (!request.current()) return;
        this.scrollToBottom();
      }
      await this.respond(request);
    };
    const task = run().catch(async e => {
      if (!owns()) return;
      if (!(e instanceof CancelledError)) this.plugin.reportError(e);
      await this.renderHistory();
    }).finally(() => {
      release(); this.request = undefined; this.currentTask = null; this.setBusy(false);
      if (owns()) {
        this.refreshSessionHeader();
        if (this.inputEl.value !== session.composer) { this.inputEl.value = session.composer; this.autoGrow(); }
      }
    });
    this.currentTask = task;
    await task;
  }
  private async respond(request: ChatRequest): Promise<void> {
    const { session, kind, signal } = request;
    const snapshot = session.history.slice();
    const references = session.materials.map(m => ({ ...m }));
    const sameHistory = () => snapshot.length === session.history.length &&
      same(snapshot[snapshot.length - 1], session.history[session.history.length - 1]);
    const active = () => request.current() && (request.committed || sameHistory());
    let streamed = "", settled = false;
    const el = this.messagesEl.createDiv({ cls: "cobrain-bubble cobrain-bubble-assistant" });
    const body = el.createDiv({ cls: "cobrain-body cobrain-stream", text: "思考中…" });
    this.messageActions(el, "assistant", () => streamed);
    if (this.following) this.scrollToBottom();
    const finish = async (text: string) => {
      if (!active()) return;
      body.removeClass("cobrain-stream");
      await this.renderAssistant(body, text);
      if (this.following) this.scrollToBottom();
    };
    try {
      this.refreshSessionHeader();
      const work = async () => {
        const documents = await readMaterials(this.app, references);
        if (!active()) throw new CancelledError();
        const opts: ContextOpts = {
          valid: active,
          documents, summary: session.contextSummary, signal: signal,
          onDelta: delta => {
            if (settled || !active()) return;
            streamed += delta; body.setText(streamed);
            if (this.following) this.scrollToBottom();
          },
          onSummary: summary => {
            if (settled || signal.aborted || !active()) return;
            session.contextSummary = summary;
          },
          onStatus: text => { if (!settled && active() && !streamed) body.setText(text); },
          onPrepared: info => {
            if (settled || !active()) throw new CancelledError();
            request.used = info.materials;
            const parts = [
              ...(info.excerpted.length ? [`${info.excerpted.length} 篇长文使用文内节选`] : []),
              ...(info.summarizedCount ? [`较早 ${info.summarizedCount} 条已整理，完整记录保留`] : []),
            ];
            this.setStatus(parts.join(" · "));
          },
        };
        if (kind === "ask") {
          const latest = snapshot[snapshot.length - 1];
          if (latest.role !== "user" && !latest.incomplete) throw new CancelledError();
          const result = latest.incomplete
            ? await this.plugin.tutor.ask(snapshot, "从上一条未完成的回答继续，不重复已有内容。", opts)
            : await this.plugin.tutor.ask(snapshot.slice(0, -1), latest.content, opts);
          return { text: result.reply, sources: result.sources };
        }
        const text = kind === "critique" ? await this.plugin.tutor.critique(snapshot, opts) : await this.plugin.tutor.conceptMap(snapshot, opts);
        return { text, sources: references.map(r => r.path) };
      };
      const result = await request.wait(work());
      if (!active()) throw new CancelledError();
      settled = true; streamed = result.text;
      if (kind === "concept") session.lastMermaid = extractMermaid(result.text);
      await request.commit(result.text);
      el.dataset.historyIndex = String(session.history.length - 1);
      this.turnMaterials(el, request.used);
      await finish(result.text);
    } catch (error) {
      settled = true;
      if (streamed.trim()) {
        if (request.committed) await this.plugin.persistSession(session).catch(e => this.plugin.reportError(e));
        else if (sameHistory()) await request.commit(streamed, true);
        else {
          // 外部已经回复时，部分回答仍属于原提问，不得接在远端的新问题后面。
          const copy = { ...session, id: randomId("chat"), title: session.title + " · 中断副本",
            history: snapshot, materials: references, composer: "", contextSummary: null, lastSavedNote: null };
          copy.history.push({ role: "assistant", content: streamed, id: randomId("message"), incomplete: true,
            task: kind, materials: request.used });
          await this.plugin.sessions.save(copy);
          this.plugin.releaseSession(copy);
          new Notice("同步时收到新记录，未完成的回答已另存为中断副本。");
          return;
        }
        el.dataset.historyIndex = String(session.history.length - 1);
        if (!this.closed && this.session === session) {
          body.removeClass("cobrain-stream");
          this.turnMaterials(el, request.used);
          await this.renderAssistant(body, streamed);
        }
      } else el.remove();
      if (!this.closed && this.session === session) {
        const stopped = signal.aborted || error instanceof CancelledError;
        const message = stopped ? "已停止，已有内容已保存。" : error instanceof Error ? error.message : String(error);
        if (pendingKey(session)) this.retryLine(message);
        else this.setStatus(message);
      }
    } finally {
      this.trimRendered();
      // 回答结束不主动聚焦输入框，不抢移动端键盘，也不打断往回阅读。
    }
  }
  private retryLine(message: string): void {
    const row = this.messagesEl.createDiv({ cls: "cobrain-retry", attr: { role: "status" } });
    row.createSpan({ text: message });
    const session = this.session!;
    const key = pendingKey(session), kind = session.history[session.history.length - 1]?.task ?? "ask";
    row.createEl("button", { text: "继续回答" }).onclick = () => this.ui(() => this.startResponse(kind, key));
  }
  stop(): void { this.request?.stop(); this.currentAbort?.abort(); this.currentCancel?.(); }
  async waitForCompletion(): Promise<void> { if (this.currentTask) await this.currentTask; }
  async replaceDeletedSession(id: string, replacement: ChatSession): Promise<void> {
    if (this.session?.id !== id) return;
    this.session = null;
    await this.openSession(replacement);
  }
  private async saveAsNote(force = false): Promise<void> {
    const current = this.session;
    if (!current || !current.history.length || this.busy || this.closed) return;
    const release = this.plugin.acquireSessionRequest(current.id);
    if (!release) { new Notice("请等待本轮回答保存后再整理。"); return; }
    const abort = new AbortController();
    this.currentAbort = abort; this.setBusy(true); this.setStatus("正在整理为笔记…");
    const work = async () => {
      const shown = this.shownMaterials;
      if (!await this.plugin.sessions.reconcile(current)) throw new Error("会话版本已改变或无法核实，请检查本地记录。");
      if (abort.signal.aborted) return;
      if (!same(shown, current.materials)) throw new Error("材料已更新，请核对后重新整理。");
      const snapshot = JSON.parse(JSON.stringify(current)) as ChatSession;
      const settings = { ...this.plugin.settings };
      const documents = await readMaterials(this.app, snapshot.materials);
      if (abort.signal.aborted) return;
      const signature = fnv1a64(JSON.stringify([sessionSignature(snapshot), documents, settings.notePrompt,
        settings.llmModel, settings.llmBaseUrl, settings.contextBudgetTokens, settings.noteTags, settings.noteFolder, settings.appendConversation]));
      const saved = snapshot.lastSavedNote;
      if (!force && saved?.stateSignature === signature && this.app.vault.getAbstractFileByPath(saved.path)) {
        await this.app.workspace.openLinkText(saved.path, ""); return;
      }
      const sources = new Set(snapshot.sources);
      const note = await this.plugin.tutor.summarizeNote(snapshot.history, {
        documents, summary: snapshot.contextSummary, signal: abort.signal,
        valid: () => settings.llmBaseUrl === this.plugin.settings.llmBaseUrl && settings.llmModel === this.plugin.settings.llmModel
          && settings.llmKey === this.plugin.settings.llmKey && settings.notePrompt === this.plugin.settings.notePrompt,
        onPrepared: info => info.materials?.forEach(m => sources.add(m.path)),
        onSummary: summary => { if (!abort.signal.aborted) current.contextSummary = summary; },
      });
      return { snapshot, note, sources, settings, signature };
    };
    const pending = makeCancellable(work()); this.currentCancel = pending.cancel;
    const task = pending.result.then(() => undefined, () => undefined);
    this.currentTask = task;
    let result: Awaited<ReturnType<typeof work>>;
    try { result = await pending.result; }
    catch (e) { if (!abort.signal.aborted) this.plugin.reportError(e); return; }
    finally {
      release(); this.currentTask = null; this.currentAbort = null; this.currentCancel = null;
      this.setBusy(false); this.setStatus("");
    }
    if (!result || abort.signal.aborted || this.closed) return;
    const { snapshot, note, settings, signature, sources } = result;
    const payload = (options: SaveOptions) => ({
      title: options.title, body: options.body, sources: [...sources], mermaid: snapshot.lastMermaid,
      conversation: options.append ? snapshot.history.filter(m => m.role === "user").map(m => `**我**\n\n${m.content}`).join("\n\n") : null,
    });
    const options = await askSaveOptions(this.app, note.title, stripTrailingRelatedSection(note.body), settings.appendConversation,
      choice => formatNote(settings, payload(choice)));
    if (!options) return;
    const path = await saveNote(this.app, settings, payload(options));
    if (this.plugin.sessions.has(snapshot.id)) {
      const owner = await this.plugin.sessions.get(snapshot.id);
      owner.lastSavedNote = { stateSignature: signature, path, savedAt: Date.now() };
      await this.plugin.persistSession(owner);
      this.plugin.releaseSession(owner);
    }
    new Notice(`已保存笔记：${path}`);
  }
  private async exportConversation(): Promise<void> {
    const session = this.session, ticket = this.switchTicket;
    if (!session || this.busy) return;
    const release = this.plugin.acquireSessionRequest(session.id);
    if (!release) { new Notice("请等待本轮回答保存后再导出。"); return; }
    try {
      const synced = await this.plugin.sessions.reconcile(session).catch(() => false);
      if (this.closed || this.switchTicket !== ticket) return;
      if (!synced && !await askConfirm(this.app, "无法确认最新版本", "仅导出此面板可见的本地记录，内容可能不完整。", "导出本地副本")) return;
      if (this.closed || this.switchTicket !== ticket) return;
      const path = await saveConversation(this.app, this.plugin.settings, session.title, conversationMarkdown(session));
      new Notice(`完整会话已导出：${path}`);
    } finally { release(); }
  }
  async onClose(): Promise<void> {
    this.closed = true; this.stop();
    if (this.currentTask) await this.currentTask;
    if (this.session) await this.plugin.persistSession(this.session);
    if (this.session) this.plugin.releaseSession(this.session, this);
    this.generation++; this.clearMessages(); this.contentEl.empty();
  }
}
