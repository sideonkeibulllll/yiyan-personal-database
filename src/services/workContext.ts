/**
 * 「当前作品」上下文（v5.8.0，v6.3.0 改成按对话隔离）
 *
 * 目标：AI 不用每个作品工具都写 `work`。
 * - 请求里带了 work → 当前作品更新成它（后一个覆盖前一个）；
 * - 请求里没带 work → 用「本对话的」当前作品补上；
 * - 两边都没有 → 返回明确错误，让 AI 先问用户或传 work。
 *
 * ## 为什么从「全局一个值」改成「每个对话一个」
 *
 * v5.8.0 把它存在一个全局 localStorage 键里，跨会话共享。于是新建对话时，
 * AI 会知道上一个对话在改哪个作品——主人原话：「这不行」。
 *
 * 现在的作用域是 **sessionId**：
 * - `bindWorkSession(id)` 由 ChatPage 在切会话 / 发消息前调用，之后所有
 *   `getCurrentWork() / setCurrentWork()` 都自动落到这个会话；
 * - 没有绑定会话的场景（作品库改名、删除、工具页）落在 `__global__`；
 * - 老版本的全局值只迁移进 `__global__`，**绝不撒给所有会话** ——
 *   那正是「新对话继承旧工作区」的病根。
 */
const KEY_V2 = 'yiyan_current_work_v2';
const LEGACY_KEY = 'yiyan_current_work_v1';
/** 没有绑定会话时的作用域（作品库页、外部工具调用） */
const GLOBAL_SCOPE = '__global__';

type WorkMap = Record<string, string>;

let cache: WorkMap | null = null;
/** 当前绑定到哪个会话（ChatPage 维护） */
let activeSessionId = '';

function loadMap(): WorkMap {
  if (cache) return cache;
  const map: WorkMap = {};
  try {
    const raw = localStorage.getItem(KEY_V2);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim()) map[key] = value.trim();
        }
      }
    }
  } catch {
    /* 坏数据当成空表，别让整页崩 */
  }
  if (Object.keys(map).length === 0) {
    try {
      const legacy = (localStorage.getItem(LEGACY_KEY) || '').trim();
      if (legacy) map[GLOBAL_SCOPE] = legacy;
    } catch {
      /* ignore */
    }
  }
  cache = map;
  return map;
}

function persist(): void {
  try {
    localStorage.setItem(KEY_V2, JSON.stringify(cache ?? {}));
  } catch {
    /* 存不进去本次仍生效 */
  }
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* ignore */
  }
}

function resolveScope(sessionId?: string): string {
  const explicit = (sessionId || '').trim();
  if (explicit) return explicit;
  return activeSessionId || GLOBAL_SCOPE;
}

/**
 * 绑定/解绑当前对话（v6.3.0）。
 *
 * 只影响「省略 sessionId 的调用」；显式传 sessionId 的调用永远以参数为准。
 */
export function bindWorkSession(sessionId: string | null | undefined): void {
  activeSessionId = (sessionId || '').trim();
}

/** 当前绑定到哪个会话（调试/展示用，可能为空） */
export function getBoundWorkSession(): string {
  return activeSessionId;
}

/** 取某个作用域（默认=当前绑定的会话）的当前作品；没有就是空串 */
export function getCurrentWork(sessionId?: string): string {
  const map = loadMap();
  return map[resolveScope(sessionId)] || '';
}

/** 设置某个作用域的当前作品（空值忽略，等同「不改」） */
export function setCurrentWork(name: string, sessionId?: string): void {
  const next = (name || '').trim();
  if (!next) return;
  const map = loadMap();
  const scope = resolveScope(sessionId);
  if (map[scope] === next) return;
  map[scope] = next;
  persist();
}

/** 清掉某个作用域的当前作品 */
export function clearCurrentWork(sessionId?: string): void {
  const map = loadMap();
  const scope = resolveScope(sessionId);
  if (!(scope in map)) return;
  delete map[scope];
  persist();
}

/** 侧栏展示用：某个对话当前挂着哪个作品 */
export function getWorkForSession(sessionId: string): string {
  const scope = (sessionId || '').trim();
  if (!scope) return '';
  return loadMap()[scope] || '';
}

/**
 * 作品改名：把**所有**作用域里指向旧名的都换掉。
 *
 * 以前只改全局那一个值，于是别的对话里存的名字会变成「已经不存在的作品」，
 * AI 下一次调用直接报「作品不存在」。
 */
export function renameWorkInContexts(from: string, to: string): void {
  const src = (from || '').trim();
  const dst = (to || '').trim();
  if (!src || !dst || src === dst) return;
  const map = loadMap();
  let changed = false;
  for (const [scope, name] of Object.entries(map)) {
    if (name === src) {
      map[scope] = dst;
      changed = true;
    }
  }
  if (changed) persist();
}

/** 作品删除：把**所有**作用域里指向它的都清掉 */
export function clearWorkInContexts(name: string): void {
  const target = (name || '').trim();
  if (!target) return;
  const map = loadMap();
  let changed = false;
  for (const [scope, current] of Object.entries(map)) {
    if (current === target) {
      delete map[scope];
      changed = true;
    }
  }
  if (changed) persist();
}
