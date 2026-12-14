import type { DataAdapter } from "obsidian";
import { ChatSession, SessionInfo, normalizeSession, randomId, validSessionId } from "./session";
import { type Clock, compareClocks, mergeClocks, mergeSessions, parseClock, tick, isPrefix, same } from "./sessionMerge";
import { fnv1a64 } from "../util/hash";

const KEEP_MS = 14 * 86400000;
const clone = (s: ChatSession): ChatSession => JSON.parse(JSON.stringify(s)) as ChatSession;
function equivalent(a: ChatSession, b: ChatSession, ignoreDraft = false): boolean {
  const { updatedAt: _timeA, composer: first, ...left } = a;
  const { updatedAt: _timeB, composer: second, ...right } = b;
  return (ignoreDraft || first === second) && same(left, right);
}
type Stored = { session: ChatSession; clock: Clock; legacy: boolean };
type Version = Stored & { disk: string | null; fallback?: boolean };
type Row = SessionInfo & { paths?: string[]; stamp?: string; snapshot?: string; writer?: string };
type Draft = { composer: string; clock: Clock; updatedAt: number; base: string; count: number };
class Changed extends Error {}

// 旧格式缺字段可以补默认值，已存在的消息或材料不能在校验时被悄悄丢弃。
function parseFile(text: string | null, id: string): Stored | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const s = normalizeSession(raw);
    if (!s || s.id !== id || !Array.isArray(raw.history) || s.history.length !== raw.history.length) return null;
    if (raw.materials !== undefined && (!Array.isArray(raw.materials) || raw.materials.length !== s.materials.length)) return null;
    if (raw.sources !== undefined && (!Array.isArray(raw.sources) || raw.sources.length !== s.sources.length)) return null;
    if (raw.composer !== undefined && typeof raw.composer !== "string") return null;
    if (raw.title !== undefined && raw.title !== s.title) return null;
    if (raw.contextSummary != null && !s.contextSummary) return null;
    if (raw.lastMermaid != null && !s.lastMermaid && raw.lastMermaid !== "") return null;
    if (raw.lastSavedNote != null && !s.lastSavedNote) return null;
    for (const [i, m] of s.history.entries()) {
      const input = raw.history[i] as Record<string, unknown>;
      if (["materials", "task", "id"].some(key => key in input && !same(input[key], m[key as keyof typeof m]))) return null;
    }
    const clock = parseClock(raw.clock);
    if ("clock" in raw && (!raw.clock || Array.isArray(raw.clock) || typeof raw.clock !== "object" || Object.keys(raw.clock).length !== Object.keys(clock).length)) return null;
    return { session: s, clock, legacy: !("clock" in raw) };
  } catch { return null; }
}
function combine(base: Stored, local: ChatSession, remote: Stored): ChatSession | null {
  const order = remote.legacy ? "concurrent" : compareClocks(base.clock, remote.clock);
  // 后继也必须包含全部已确认的消息。丢失前缀时不能仅凭时间或计数替换。
  if (order === "before" && isPrefix(base.session.history, remote.session.history)) {
    return equivalent(local, base.session) ? remote.session : mergeSessions(base.session, local, remote.session);
  }
  if (order === "after" && isPrefix(remote.session.history, base.session.history)) return local;
  if (equivalent(base.session, remote.session)) return local;
  return mergeSessions(null, local, remote.session);
}

export class SessionStore {
  private infos = new Map<string, Row>();
  private cache = new Map<string, ChatSession>();
  private versions = new Map<string, Version>();
  private deleted = new Set<string>();
  private verified = new Map<string, string>();
  private dirtyIndex = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private pending: Promise<void> = Promise.resolve();
  readonly warnings: string[] = [];

  constructor(
    private adapter: DataAdapter, private dir: string, private onWarning?: (message: string) => void,
    private onChanged?: (session: ChatSession, previousId: string) => void,
    private deviceId = randomId("device"),
  ) {}
  private warn(message: string): void { this.warnings.push(message); this.onWarning?.(message); }
  private path(id: string): string {
    if (!validSessionId(id) || id === "index") throw new Error("会话标识无效。");
    return `${this.dir}/${id}.json`;
  }
  private snapshot(id: string): string { return `${this.dir}/recovery/${id}.${this.deviceId}.json`; }
  private marker(id: string): string { return `${this.dir}/${id}.deleted`; }
  private async readText(p: string): Promise<string | null> {
    return await this.adapter.exists(p) ? this.adapter.read(p) : null;
  }
  private async stamp(path: string): Promise<string | undefined> {
    const st = await this.adapter.stat?.(path);
    return st ? `${st.mtime}/${st.size}` : undefined;
  }
  private async files(folder: string): Promise<string[]> {
    return await this.adapter.exists(folder) ? (await this.adapter.list(folder)).files : [];
  }
  private info(s: ChatSession): Row {
    return { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
      paths: [...new Set([...s.materials.map(m => m.path), ...s.sources])] };
  }
  private remember(s: ChatSession): void {
    this.cache.set(s.id, s);
    this.infos.set(s.id, { ...this.infos.get(s.id), ...this.info(s) });
  }
  private forget(id: string): void {
    this.cache.delete(id); this.versions.delete(id); this.infos.delete(id);
  }
  // 只淘汰已经持久化、且没有面板或待保存任务持有的对象。
  release(id: string): void {
    const s = this.cache.get(id), base = this.versions.get(id);
    if (s && base && !this.dirtyIndex.has(id) && equivalent(s, base.session)) {
      this.cache.delete(id); this.versions.delete(id);
    }
  }
  referencing(path: string): string[] {
    return [...this.infos.values()].filter(row => {
      const s = this.cache.get(row.id);
      const paths = s ? this.info(s).paths : row.paths;
      return !paths || paths.some(p => p === path || p.startsWith(path + "/"));
    }).map(row => row.id);
  }
  list(): SessionInfo[] { return [...this.infos.values()].sort((a, b) => b.updatedAt - a.updatedAt); }
  has(id: string): boolean { return this.infos.has(id); }

  async init(): Promise<void> {
    if (!await this.adapter.exists(this.dir)) await this.adapter.mkdir(this.dir);
    await this.refresh(true);
    const recovery = await this.files(this.dir + "/recovery").catch(() => {
      this.warn("无法读取恢复目录，打开会话时会再次核对。"); return [];
    });
    for (const path of recovery) {
      const name = /\/([\w-]{1,100})\.([\w-]{1,100})\.json$/.exec(path);
      if (!name) continue;
      const [, id, writer] = name;
      try {
        const row = this.infos.get(id);
        if (row?.writer === writer && row.snapshot && row.stamp && Date.now() - row.updatedAt < KEEP_MS
          && row.snapshot === await this.stamp(path) && row.stamp === await this.stamp(this.path(id))) continue;
        const hash = this.verified.get(id);
        if (row && hash && Date.now() - row.updatedAt < KEEP_MS && fnv1a64(await this.adapter.read(path)) === hash) continue;
        await this.recover(path, id, writer);
      } catch { this.warn(`会话 ${id} 暂时无法恢复，已保留原文件和快照。`); }
    }
    this.verified.clear();
  }
  refresh(initial = false): Promise<void> {
    return this.enqueue(async () => {
      const rows = new Map((await this.readIndex()).map(row => [row.id, row]));
      const files = await this.files(this.dir);
      const ids = new Set<string>();
      const removed = new Set<string>();
      for (const p of files) {
        const m = /^([\w-]{1,100})\.(json(?:\.bak)?|deleted)$/.exec(p.split("/").pop() ?? "");
        if (m && m[1] !== "index") (m[2] === "deleted" ? removed : ids).add(m[1]);
      }
      for (const id of this.infos.keys()) if (!ids.has(id) || removed.has(id)) this.infos.delete(id);
      // 没有可靠时间戳的适配器仍要读取主文件，分批让出主线程。
      let scanned = 0;
      for (const id of ids) {
        if (++scanned % 32 === 0 && typeof window !== "undefined") await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        if (removed.has(id) || this.deleted.has(id)) continue;
        try {
          const row = rows.get(id), stamp = await this.stamp(this.path(id));
          if (row?.paths && stamp && stamp === row.stamp) { this.infos.set(id, row); continue; }
          const file = await this.readPrimary(id);
          if (initial && file.disk && !file.fallback) this.verified.set(id, fnv1a64(file.disk));
          this.infos.set(id, { ...this.info(file.session), stamp });
        } catch { this.warn(`会话 ${id} 暂时无法读取，原文件已保留。`); }
      }
    });
  }

  // 首次读取也排队，两个恢复中的面板只能拿到同一个可写对象。
  get(id: string): Promise<ChatSession> {
    return this.enqueue(async () => {
      this.path(id);
      if (this.deleted.has(id) || await this.adapter.exists(this.marker(id))) throw new Error("这段会话已删除。");
      const cached = this.cache.get(id);
      if (cached) {
        if (!this.versions.get(id)?.fallback && !await this.sync(cached) && cached.id === id) throw new Error("这段会话已删除。");
        return cached;
      }
      // 面板释放后也可能发生回滚。重新打开时先核对本机快照，避免下一次写入覆盖最后一份答案。
      const own = this.snapshot(id);
      if (await this.adapter.exists(own)) {
        try { await this.recover(own, id, this.deviceId); }
        catch {
          this.warn("暂时无法核对本机快照，已保留原件。编辑时会另存副本。");
          const fallback = await this.readPrimary(id);
          const live = clone(fallback.session);
          this.versions.set(id, { ...fallback, fallback: true }); this.remember(live);
          return live;
        }
      }
      const version = await this.withDrafts(id, await this.readPrimary(id));
      const live = clone(version.session);
      this.versions.set(id, version);
      this.remember(live);
      return live;
    });
  }
  reconcile(s: ChatSession): Promise<boolean> {
    return this.enqueue(() => this.sync(s));
  }
  private async sync(s: ChatSession): Promise<boolean> {
    const id = s.id, version = this.versions.get(id);
    if (!version) return this.cache.get(id) === s && !this.deleted.has(id);
    if (version.fallback) return false;
    if (this.cache.get(id) !== s) throw new Error("会话已重新打开，请刷新后重试。");
    if (await this.adapter.exists(this.marker(id)) || !await this.adapter.exists(this.path(id))) {
      if (!equivalent(s, version.session)) await this.fork(s, clone(s), null);
      else this.infos.delete(id);
      return false;
    }
    const primary = await this.readPrimary(id);
    if (primary.fallback) throw new Error("主文件暂时不可用，请先导出备份。");
    const remote = await this.withDrafts(id, primary, version);
    if (remote.disk === version.disk && compareClocks(remote.clock, version.clock) === "equal"
      && equivalent(remote.session, version.session)) return true;
    const next = combine(version, clone(s), remote);
    if (!next) { await this.fork(s, clone(s), remote); return false; }
    const order = compareClocks(version.clock, remote.clock);
    if (order === "after" || order === "concurrent" || !isPrefix(version.session.history, remote.session.history) || (order === "equal" && !equivalent(version.session, remote.session))) {
      // 回滚和并发不能挪低基准。先持久化两边的并集再允许新的操作。
      await this.persist(s, false);
      return s.id === id;
    }
    this.versions.set(id, remote);
    this.apply(s, next);
    return true;
  }
  private apply(s: ChatSession, next: ChatSession): void {
    const changed = !equivalent(s, next);
    s.updatedAt = next.updatedAt;
    if (changed) Object.assign(s, clone(next));
    this.remember(s);
    if (changed) this.onChanged?.(s, s.id);
  }
  save(s: ChatSession, draftOnly = false): Promise<void> {
    if (!validSessionId(s.id) || s.id === "index") return Promise.reject(new Error("会话标识无效。"));
    if (this.deleted.has(s.id)) return Promise.reject(new Error("这段会话已删除。"));
    return this.enqueue(() => this.persist(s, draftOnly));
  }
  private async persist(s: ChatSession, draftOnly: boolean): Promise<void> {
    const id = s.id;
    if (this.deleted.has(id)) throw new Error("这段会话已删除。");
    const owner = this.cache.get(id);
    if (owner && owner !== s) throw new Error("旧面板不能覆盖已打开的会话。");
    const version = this.versions.get(id);
    if (!owner && this.infos.has(id)) throw new Error("请重新打开这段会话后保存。");
    if (!owner) this.remember(s);
    if (version?.fallback) {
      if (!equivalent(s, version.session)) await this.fork(s, clone(s), version);
      return;
    }
    // 草稿文件只包含本设备的输入。主文件未变时无需再读、解析或复制长历史。
    if (version && !this.dirtyIndex.has(id) && (draftOnly || (version.disk?.length ?? 0) >= 65536)
      && this.infos.get(id)?.stamp && !await this.adapter.exists(this.marker(id))
      && this.infos.get(id)?.stamp === await this.stamp(this.path(id))) {
      const remote = await this.withDrafts(id, version);
      if (same(remote.clock, version.clock) && equivalent(s, version.session, true)) {
        if (s.composer !== version.session.composer) await this.writeDraft(s, tick(version.clock, this.deviceId), version);
        return;
      }
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const deleted = await this.adapter.exists(this.marker(id));
      const disk = deleted ? null : await this.readText(this.path(id));
      if (deleted || (version && disk === null && version.disk !== null)) {
        if (version && equivalent(s, version.session)) { this.forget(id); return; }
        await this.fork(s, clone(s), null); return;
      }
      const parsed = parseFile(disk, id);
      if (disk !== null && !parsed) {
        this.warn("主文件损坏，保留原件，另存可读内容。");
        await this.fork(s, clone(s), null); return;
      }
      const remote = parsed ? await this.withDrafts(id, { ...parsed, disk }, version) : null;
      const local = clone(s);
      const next = remote ? (version ? combine(version, local, remote) : null) : local;
      if (!next) { await this.fork(s, local, remote); return; }
      if (remote && version && compareClocks(version.clock, remote.clock) === "equal"
        && !equivalent(version.session, remote.session)) this.warn("同一版本出现不同内容，已重新核对历史。");
      const clock = mergeClocks(version?.clock ?? {}, remote?.clock ?? {});
      const contained = remote && compareClocks(clock, remote.clock) === "equal";
      if (remote && contained && equivalent(next, remote.session)) {
        this.versions.set(id, remote); this.apply(s, next);
        if (this.dirtyIndex.has(id)) await this.saveIndex(this.info(next));
        return;
      }
      if (remote) next.updatedAt = Math.max(Date.now(), next.updatedAt);
      const updated = tick(clock, this.deviceId);
      let wrotePrimary = false;
      try {
        if (remote && contained && (draftOnly || (disk?.length ?? 0) >= 65536) && equivalent(next, remote.session, true)) {
          await this.writeDraft(next, updated, remote);
        } else {
          await this.writeSession(next, updated, disk);
          wrotePrimary = true;
        }
      } catch (e) {
        if (e instanceof Changed) continue;
        throw e;
      }
      // 写盘期间的逐键输入仍在活对象中。仅把磁盘合并所得字段接回去。
      const live = equivalent(s, local) ? next : mergeSessions(local, s, next);
      if (live) this.apply(s, live);
      else { await this.fork(s, clone(s), this.versions.get(id)!); return; }
      if (wrotePrimary) await this.saveIndex(this.info(next));
      return;
    }
    throw new Error("会话正在同步，请稍后重试。");
  }

  private async readPrimary(id: string): Promise<Version> {
    const path = this.path(id);
    let disk: string | null = null;
    try {
      disk = await this.readText(path);
      const file = parseFile(disk, id);
      if (file) return { ...file, disk };
    } catch { /* 读取异常只允许使用备份，不覆盖无法读取的主文件。 */ }
    const bak = parseFile(await this.readText(path + ".bak"), id);
    if (!bak) throw new Error("会话文件无法读取，原文件已保留。");
    this.warn(`会话「${bak.session.title}」已从备份恢复。`);
    return { ...bak, disk, fallback: true };
  }

  private async drafts(id: string): Promise<string[]> {
    return (await this.files(this.dir + "/drafts")).filter(p => p.split("/").pop()?.startsWith(id + ".") && p.endsWith(".json"));
  }
  private async withDrafts(id: string, primary: Version, known?: Version): Promise<Version> {
    const entries: { path: string; draft: Draft }[] = [];
    for (const path of await this.drafts(id)) {
      try {
        const d = JSON.parse(await this.adapter.read(path)) as Draft;
        if (typeof d.composer !== "string" || !Number.isFinite(d.updatedAt) || !Number.isInteger(d.count)
          || typeof d.base !== "string" || !Object.keys(parseClock(d.clock)).length) throw new Error();
        entries.push({ path, draft: { ...d, clock: parseClock(d.clock) } });
      } catch { throw new Error("草稿暂时无法读取，已保留原文件。"); }
    }
    // 固定处理顺序，避免设备因目录枚举顺序不同分别采纳自己的草稿。
    entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    let current = primary;
    for (const { draft, path } of entries) {
      const order = compareClocks(draft.clock, current.clock);
      if (order === "before" || order === "equal") continue;
      if (entries.some(other => compareClocks(other.draft.clock, draft.clock) === "after")) continue;
      // 主文件回滚时，已确认的草稿仍在本机基准里。不能把它的版本号借给旧历史。
      if (known && !primary.legacy && compareClocks(known.clock, primary.clock) === "after"
        && ["before", "equal"].includes(compareClocks(draft.clock, known.clock))
        && draft.count <= known.session.history.length && isPrefix(primary.session.history, known.session.history)
        && primary.disk !== known.disk) continue;
      if (draft.count > current.session.history.length) {
        if (path.endsWith("." + this.deviceId + ".json")) throw new Error("草稿对应的历史尚未同步完成，已保留草稿。");
        continue;
      }
      const pending = draft.composer.trim();
      const sent = pending && current.session.history.slice(draft.count).some(m => m.role === "user" && m.content === pending);
      if (order === "concurrent" && draft.base !== fnv1a64(current.session.composer)
        && current.session.composer && current.session.composer !== draft.composer && !sent) {
        if (path.endsWith("." + this.deviceId + ".json")) {
          await this.keepRecoveryCopy({ ...current.session, composer: draft.composer });
          await this.adapter.remove(path);
        }
        continue;
      }
      current = { ...current, clock: mergeClocks(current.clock, draft.clock),
        session: { ...current.session, composer: sent ? current.session.composer : draft.composer,
          updatedAt: Math.max(current.session.updatedAt, draft.updatedAt) } };
    }
    return current;
  }
  private async writeDraft(s: ChatSession, clock: Clock, remote: Version): Promise<void> {
    const dir = this.dir + "/drafts";
    const path = `${dir}/${s.id}.${this.deviceId}.json`;
    const draft: Draft = { composer: s.composer, clock, updatedAt: s.updatedAt,
      base: fnv1a64(remote.session.composer), count: remote.session.history.length };
    if (!await this.adapter.exists(dir)) await this.adapter.mkdir(dir);
    await this.adapter.write(path, JSON.stringify(draft));
    this.versions.set(s.id, { ...remote, session: { ...remote.session, composer: draft.composer, updatedAt: draft.updatedAt }, clock });
  }
  private async writeSession(s: ChatSession, clock: Clock, expected: string | null): Promise<void> {
    const path = this.path(s.id), text = JSON.stringify({ ...s, clock });
    const recovery = this.dir + "/recovery";
    if (!await this.adapter.exists(recovery)) await this.adapter.mkdir(recovery);
    await this.adapter.write(this.snapshot(s.id), text);
    if (await this.readText(path) !== expected || await this.adapter.exists(this.marker(s.id))) throw new Changed();
    if (expected && parseFile(expected, s.id)) await this.adapter.write(path + ".bak", expected);
    // process 对同一本地文件提供原子比较写入。外部同步仍需设备独立快照。
    if (expected !== null && typeof this.adapter.process === "function") {
      await this.adapter.process(path, previous => {
        if (previous !== expected) throw new Changed();
        return text;
      });
    } else {
      if (await this.readText(path) !== expected) throw new Changed();
      await this.adapter.write(path, text);
    }
    this.versions.set(s.id, { disk: text, session: clone(s), clock, legacy: false });
    this.dirtyIndex.add(s.id);
  }
  private async fork(s: ChatSession, local: ChatSession, remote: Version | null): Promise<void> {
    const oldId = local.id, id = randomId("chat");
    const title = local.title.replace(/ · 同步副本$/, "") + " · 同步副本";
    const saved = { ...local, id, title };
    await this.writeSession(saved, tick({}, this.deviceId), null);
    this.forget(oldId);
    if (remote) this.infos.set(oldId, this.info(remote.session));
    s.id = id;
    if (s.title === local.title) s.title = title;
    this.remember(s); this.onChanged?.(s, oldId);
    const own = this.snapshot(oldId);
    if (remote && !remote.fallback && await this.adapter.exists(own)) await this.adapter.remove(own);
    const draft = this.dir + "/drafts/" + oldId + "." + this.deviceId + ".json";
    if (await this.adapter.exists(draft)) {
      const previous = JSON.parse(await this.adapter.read(draft)) as Draft;
      if (previous.composer === local.composer) await this.adapter.remove(draft);
    }
    await this.saveIndex(this.info(saved));
    if (!equivalent(s, saved)) await this.persist(s, false);
    this.warn(`会话「${local.title}」存在同步冲突，本机内容已保存为「${title}」。`);
  }
  delete(id: string): Promise<void> {
    if (!validSessionId(id) || id === "index") return Promise.reject(new Error("会话标识无效。"));
    this.deleted.add(id);
    return this.enqueue(async () => {
      const p = this.path(id);
      const version = this.versions.get(id), disk = await this.readText(p);
      if (version && (version.fallback || disk !== version.disk)) throw new Error("会话已在其它设备更新，请重新打开后再删除。");
      const main = parseFile(disk, id);
      if (!main) throw new Error("主文件不可读，已停止删除。");
      const clock = version?.clock ?? main.clock;
      if (version && !isPrefix(version.session.history, main.session.history)) throw new Error("主文件缺少历史记录，已停止删除。");
      const purge = new Map<string, string>();
      for (const path of await this.files(this.dir + "/recovery")) {
        if (!path.split("/").pop()?.startsWith(id + ".")) continue;
        const text = await this.readText(path);
        const other = parseFile(text, id);
        if (!other) continue;
        const order = compareClocks(clock, other.clock);
        if ((order === "after" && isPrefix(other.session.history, main.session.history))
          || equivalent(other.session, main.session)) purge.set(path, text!);
        else this.warn("已保留尚未合并的设备快照，写入设备下次启动时可恢复。");
      }
      for (const path of await this.drafts(id)) {
        const text = await this.adapter.read(path);
        const d = JSON.parse(text) as Draft;
        if (["after", "equal"].includes(compareClocks(clock, parseClock(d.clock)))) purge.set(path, text);
        else throw new Error("草稿已在其它设备更新，请重新打开后再删除。");
      }
      if (await this.readText(p) !== disk) throw new Error("会话已在其它设备更新，请重新打开后再删除。");
      await this.adapter.write(this.marker(id), JSON.stringify({ clock: tick(clock, this.deviceId), at: Date.now() }));
      // 同步可以在删除标记落盘期间送达。仅移除我们核对过的版本。
      purge.set(p, disk!);
      for (const [path, expected] of purge) {
        const now = await this.readText(path);
        if (now === expected) await this.adapter.remove(path);
        else if (now !== null) {
          const arrived = parseFile(now, id);
          if (arrived) await this.keepRecoveryCopy(arrived.session);
          else this.warn("删除期间收到新的草稿，已保留其独立文件。");
        }
      }
      if (await this.adapter.exists(p + ".bak")) await this.adapter.remove(p + ".bak");
      this.forget(id);
      await this.saveIndex(undefined, id);
    }).catch(e => { this.deleted.delete(id); throw e; });
  }
  private async recover(path: string, id: string, writer: string): Promise<void> {
    const snap = parseFile(await this.readText(path), id);
    if (!snap) { this.warn(`快照 ${id} 无法解析，已保留。`); return; }
    const removed = await this.readText(this.marker(id));
    if (removed) {
      const marker = JSON.parse(removed) as { clock: Clock };
      if (compareClocks(snap.clock, parseClock(marker.clock)) === "before") return;
      if (writer === this.deviceId && compareClocks(snap.clock, marker.clock) !== "equal") {
        await this.keepRecoveryCopy(snap.session); await this.adapter.remove(path);
      }
      return;
    }
    const disk = await this.readText(this.path(id));
    const main = parseFile(disk, id);
    if (snap.legacy) {
      const contained = main && isPrefix(snap.session.history, main.session.history)
        && (equivalent(main.session, snap.session) || (main.session.history.length > snap.session.history.length
          && (!snap.session.composer || main.session.composer === snap.session.composer
            || main.session.history.slice(snap.session.history.length).some(m => m.role === "user" && m.content === snap.session.composer.trim()))));
      if (!contained) await this.keepRecoveryCopy(snap.session);
      await this.adapter.remove(path); return;
    }
    const order = !main || main.legacy ? "concurrent" : compareClocks(snap.clock, main.clock);
    if (main && order === "before" && isPrefix(snap.session.history, main.session.history)) {
      await this.adapter.remove(path); return;
    }
    if (main && order === "equal" && equivalent(main.session, snap.session)) {
      if (Date.now() - snap.session.updatedAt > KEEP_MS) await this.adapter.remove(path);
      return;
    }
    if (writer !== this.deviceId) return;
    if (order === "equal") this.warn("同一版本出现不同内容，已核对本机快照并保留冲突。");
    const next = main ? combine(snap, snap.session, main) : disk === null ? null : snap.session;
    if (main && next && equivalent(next, main.session) && order !== "after") {
      await this.adapter.remove(path); return;
    }
    if (!next) {
      await this.keepRecoveryCopy(snap.session); await this.adapter.remove(path); return;
    }
    // 先接回独立草稿。直接递增快照版本可能恰好追平草稿，令它在下次打开时被跳过。
    const restored = await this.withDrafts(id, { session: next, disk, legacy: false,
      clock: mergeClocks(snap.clock, main?.clock ?? {}) });
    const clock = tick(restored.clock, this.deviceId);
    if (!main) this.warn(`会话「${next.title}」已从备份恢复，保留上一次有效备份。`);
    await this.writeSession(restored.session, clock, disk);
    await this.saveIndex(this.info(restored.session)); this.versions.delete(id);
  }
  private async keepRecoveryCopy(s: ChatSession): Promise<void> {
    const fork = { ...s, id: randomId("chat"), title: s.title + " · 恢复副本" };
    await this.writeSession(fork, tick({}, this.deviceId), null);
    await this.saveIndex(this.info(fork)); this.versions.delete(fork.id);
    this.warn(`未合并的记录已保存为「${fork.title}」。`);
  }
  private async readIndex(): Promise<Row[]> {
    for (const suffix of ["", ".bak"]) {
      try {
        const raw: unknown = JSON.parse(await this.readText(this.dir + "/index.json" + suffix) ?? "null");
        if (!Array.isArray(raw)) continue;
        const rows: Row[] = [];
        for (const value of raw as unknown[]) {
          if (!value || typeof value !== "object") continue;
          const r = value as Row;
          if (!validSessionId(r.id) || typeof r.title !== "string" || !Number.isFinite(r.updatedAt) || !Number.isFinite(r.createdAt)) continue;
          rows.push({ id: r.id, title: r.title, createdAt: r.createdAt, updatedAt: r.updatedAt,
            paths: Array.isArray(r.paths) && r.paths.every(p => typeof p === "string") ? r.paths : undefined,
            stamp: r.stamp, snapshot: r.snapshot, writer: r.writer });
        }
        if (rows.length === raw.length) return rows;
      } catch { /* 损坏的目录可由会话文件重建。 */ }
    }
    return [];
  }
  private async saveIndex(changed?: Row, removed?: string): Promise<void> {
    const path = this.dir + "/index.json";
    const records = await this.readIndex();
    const merged = new Map(records.map(r => [r.id, r]));
    for (const row of this.infos.values()) if (!merged.has(row.id)) merged.set(row.id, row);
    if (changed) {
      const row = { ...changed, stamp: await this.stamp(this.path(changed.id)),
        snapshot: await this.stamp(this.snapshot(changed.id)), writer: this.deviceId };
      merged.set(row.id, row); this.infos.set(row.id, row);
    }
    if (removed) merged.delete(removed);
    if (records.length) await this.adapter.write(path + ".bak", JSON.stringify(records));
    await this.adapter.write(path, JSON.stringify([...merged.values()]));
    if (changed) this.dirtyIndex.delete(changed.id);
  }
  flush(): Promise<void> { return this.pending; }
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op);
    this.pending = run.then(() => undefined);
    this.queue = this.pending.catch(() => undefined);
    return run;
  }
}
