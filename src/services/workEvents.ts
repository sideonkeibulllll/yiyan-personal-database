/**
 * 作品文件写入事件
 *
 * 只做一件事：把「某个作品刚写了某个文件」广播出去。
 * 音乐渲染管线用它做触发，避免在 workLibrary 里反向依赖业务模块。
 */
type WorkFileListener = (work: string, path: string) => void;

const listeners = new Set<WorkFileListener>();

/** 订阅文件写入，返回取消函数 */
export function onWorkFileWritten(fn: WorkFileListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 由 workLibrary 的写路径调用 */
export function emitWorkFileWritten(work: string, path: string): void {
  for (const fn of Array.from(listeners)) {
    try {
      fn(work, path);
    } catch {
      /* 单个监听器异常不影响写入 */
    }
  }
}
