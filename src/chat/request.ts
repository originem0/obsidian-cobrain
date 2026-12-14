import { same, isPrefix } from "./sessionMerge";
import { randomId, type ChatSession } from "./session";
import type { ChatMsg } from "../llm/chatClient";
import { CancelledError, makeCancellable } from "../util/cancellable";

export type Task = NonNullable<ChatMsg["task"]>;
export function pendingKey(s: ChatSession): string | null {
  const last = s.history[s.history.length - 1];
  return last && (last.role === "user" || last.incomplete)
    ? JSON.stringify([s.id, s.history.length, last.id ?? last]) : null;
}

// 使用点击时的身份。取消等待不依赖宿主的 Markdown 渲染或网络请求能否真正中断。
export class ChatRequest {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly id: string;
  private readonly materials: ChatSession["materials"];
  private readonly count: number;
  private cancel?: () => void;
  private saved = false;
  private readonly history: ChatMsg[];
  used: ChatMsg["materials"];

  constructor(readonly session: ChatSession, readonly kind: Task,
    private readonly persist: () => Promise<void>, private readonly ownsView: () => boolean) {
    this.id = session.id;
    this.count = session.history.length;
    this.materials = session.materials.map(m => ({ ...m }));
    this.history = session.history.slice();
  }

  stop(): void { this.controller.abort(); this.cancel?.(); }
  async wait<T>(work: Promise<T>): Promise<T> {
    if (this.signal.aborted) throw new CancelledError();
    const pending = makeCancellable(work);
    this.cancel = pending.cancel;
    try { return await pending.result; } finally { this.cancel = undefined; }
  }
  current(): boolean {
    return !this.signal.aborted && this.ownsView() && this.id === this.session.id
      && same(this.materials, this.session.materials);
  }
  accepts(text: string, retry: string | null): boolean {
    if (!this.current()) return false;
    const s = this.session;
    if (retry !== null) return retry === pendingKey(s);
    if (this.kind !== "ask") return true;
    return !!text.trim() && s.composer === text && isPrefix(this.history, s.history)
      && !s.history.slice(this.count).some(m => m.role === "user" && m.content === text.trim());
  }
  async submit(text: string): Promise<void> {
    const s = this.session;
    if (text) {
      s.history.push({ role: "user", content: text.trim(), id: randomId("message") });
      s.composer = "";
    }
    const history = s.history.slice();
    await this.persist();
    if (!this.current() || !same(history, s.history)) throw new CancelledError();
  }
  get committed(): boolean { return this.saved; }
  async commit(text: string, incomplete = false): Promise<void> {
    if (this.saved || !text.trim()) return;
    this.saved = true;
    const s = this.session;
    s.history.push({ role: "assistant", content: text, id: randomId("message"),
      ...(incomplete ? { incomplete: true } : {}), task: this.kind, ...(this.used ? { materials: this.used } : {}) });
    for (const { path } of this.used ?? []) if (!s.sources.includes(path)) s.sources.push(path);
    await this.persist();
  }
}
