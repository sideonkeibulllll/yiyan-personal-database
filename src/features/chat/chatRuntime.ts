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

type Listener = (stream: ActiveChatStream | null) => void;
type ContentListener = (content: ChatRunContent) => void;

let active: ActiveChatStream | null = null;
const listeners = new Set<Listener>();

/** 最近一次 run 的消息快照（模块级，页面卸载后仍然有效） */
let live: { sessionId: string; messages: ChatMessage[] } | null = null;
const contentListeners = new Set<ContentListener>();

export function getActiveChatStream(): ActiveChatStream | null {
  return active;
}

export function setActiveChatStream(next: ActiveChatStream | null): void {
  active = next;
  if (!next) live = null;
  listeners.forEach(listener => {
    try { listener(active); } catch { /* 单个订阅者出错不影响别人 */ }
  });
}

/** 订阅流状态变化；返回取消订阅函数 */
export function subscribeChatStream(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 发布 run 的当前消息快照。
 *
 * 由 agent loop 在每次 UI 合帧 / 每轮边界调用。调用时机本身已被合帧器
 * 节流到 ~100ms，所以订阅方不必再包一层防抖。
 */
export function publishChatRunMessages(sessionId: string, messages: ChatMessage[]): void {
  live = { sessionId, messages };
  if (contentListeners.size === 0) return;
  contentListeners.forEach(listener => {
    try { listener({ sessionId, messages }); } catch { /* 忽略 */ }
  });
}

/** 取某个会话的 run 快照（不是这个会话就返回 null） */
export function getChatRunMessages(sessionId: string): ChatMessage[] | null {
  if (!live || live.sessionId !== sessionId) return null;
  return live.messages;
}

/** 订阅 run 的内容增量；返回取消订阅函数 */
export function subscribeChatRunMessages(listener: ContentListener): () => void {
  contentListeners.add(listener);
  return () => { contentListeners.delete(listener); };
}
