/**
 * Chat 后台流式运行时
 *
 * v3.6.4 起：把「有没有一条流在跑」放到模块级单例里，页面只订阅它。
 * v5.6.0 扩成真正的 run 运行时，补上切页后丢失的三样东西：
 *   1. 内容快照 —— 页面卸载后 loop 继续把消息写进模块级 live 变量；回页第一帧
 *      就能拿到「正在生成」的那段，而不是等流结束才一次性刷出来。
 *   2. 危险操作确认 —— 确认 resolver 原本活在 ChatPage 的 ref 里，切页卸载后
 *      回页再点「确认」查的是新组件的空表，后台 loop 永久挂起（表现为
 *      「工具调用卡着不动，最后蹦一句已到上限」）。
 *   3. 正在写入的消息 id —— 回页后据此恢复「思考过程」的展开态。
 *
 * v6.3.1：单条流 → **按会话的多条流**。
 * 主人的原话是「一个对话正在跑，别的对话不能同时跑」。原来的病根就在
 * `let active: ActiveChatStream | null` 这一个变量：新 run 一启动就把前一个
 * 顶掉（还会被 abort），于是全局只有一条流，别的会话只能等。
 * 现在运行时按 sessionId 存多条，内容快照也按会话存 —— 各跑各的、互不覆盖。
 *
 * 刻意仍不接管 loop 本身（不做全局 store）：ChatPage 的 agent loop 状态太多，
 * 搬出去风险远大于收益；这里只解决「可观测 / 可控制 / 可恢复」三件事。
 */
import type { ChatMessage } from './chatTypes';

export interface ActiveChatStream {
  /** 正在生成回复的会话 id */
  sessionId: string;
  /** 开始时间（毫秒） */
  startedAt: number;
  /** 让用户能在这里按停（和输入区的停止按钮同一个 abort） */
  abort: () => void;
  /** 当前正在流式写入的消息 id（回页恢复「思考中」展开态用） */
  activeMessageId?: () => string | null;
  /** 正在等用户点「确认 / 取消」的确认卡片 id */
  pendingConfirmId?: () => string | null;
  /** 危险操作确认：解析器活在 loop 闭包里，页面重挂载后照样能点 */
  confirm?: (confirmId: string, approved: boolean) => void;
}

export interface ChatRunContent {
  sessionId: string;
  messages: ChatMessage[];
}

/** 监听器：变了哪条流就报哪条（sessionId 为空表示「全部清空」） */
type Listener = (stream: ActiveChatStream | null, sessionId: string) => void;
type ContentListener = (content: ChatRunContent) => void;

/** 按会话存的多条并发流 */
const actives = new Map<string, ActiveChatStream>();
/** 最近一次启动/结束的会话，用于「没有指定会话时该看哪条」 */
let lastSessionId = '';
const listeners = new Set<Listener>();

/** 各会话最近一次 run 的消息快照（模块级，页面卸载后仍然有效） */
const liveBySession = new Map<string, ChatMessage[]>();
const contentListeners = new Set<ContentListener>();

/**
 * 取某条流。
 * @param sessionId 指定会话；不传则返回最近启动的那条（兼容老调用点）
 */
export function getActiveChatStream(sessionId?: string): ActiveChatStream | null {
  if (sessionId) return actives.get(sessionId) ?? null;
  if (lastSessionId) return actives.get(lastSessionId) ?? null;
  return null;
}

/** 当前所有在跑的流（侧栏打点用） */
export function getActiveChatSessions(): ActiveChatStream[] {
  return [...actives.values()];
}

/**
 * 登记 / 注销一条流。
 * @param next 新的流；`null` 表示这条跑完了
 * @param sessionId 注销时的目标会话（`null` 且不传则清空全部，仅限极端兜底）
 */
export function setActiveChatStream(next: ActiveChatStream | null, sessionId?: string): void {
  if (next) {
    actives.set(next.sessionId, next);
    lastSessionId = next.sessionId;
    listeners.forEach(listener => {
      try { listener(next, next.sessionId); } catch { /* 单个订阅者出错不影响别人 */ }
    });
    return;
  }

  const target = sessionId || lastSessionId;
  if (!target) {
    // 谁也没指定：清空（老语义兜底，正常路径不会走到）
    actives.clear();
    liveBySession.clear();
    lastSessionId = '';
    listeners.forEach(listener => {
      try { listener(null, ''); } catch { /* 忽略 */ }
    });
    return;
  }

  actives.delete(target);
  liveBySession.delete(target);
  if (lastSessionId === target) lastSessionId = actives.size > 0 ? [...actives.keys()][0] : '';
  listeners.forEach(listener => {
    try { listener(null, target); } catch { /* 忽略 */ }
  });
}

/** 订阅流状态变化；返回取消订阅函数 */
export function subscribeChatStream(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 发布某个会话 run 的当前消息快照。
 *
 * 由 agent loop 在每次 UI 合帧 / 每轮边界调用。调用时机本身已被合帧器
 * 节流到 ~100ms，所以订阅方不必再包一层防抖。
 */
export function publishChatRunMessages(sessionId: string, messages: ChatMessage[]): void {
  liveBySession.set(sessionId, messages);
  if (contentListeners.size === 0) return;
  contentListeners.forEach(listener => {
    try { listener({ sessionId, messages }); } catch { /* 忽略 */ }
  });
}

/** 取某个会话的 run 快照（没在跑 / 不是这个会话就返回 null） */
export function getChatRunMessages(sessionId: string): ChatMessage[] | null {
  return liveBySession.get(sessionId) ?? null;
}

/** 订阅 run 的内容增量；返回取消订阅函数 */
export function subscribeChatRunMessages(listener: ContentListener): () => void {
  contentListeners.add(listener);
  return () => { contentListeners.delete(listener); };
}
