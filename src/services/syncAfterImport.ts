/**
 * 设备互通 · 导入后刷新前台数据（v7.7.0）
 *
 * 同步（服务端自动导入 / 客户端拉取）走的是和「恢复备份」同一条底层恢复路径：
 * 直接写库，不经过各个页面 store。这里在导入完成后把条目 / 标签 / 待办重新载入，
 * 让用户切回页面时立刻看到新数据，而不用重启应用。
 *
 * 任何一步失败都只打日志：导入已经成功落库，刷新失败不该让调用方以为同步失败。
 */
export async function refreshStoresAfterImport(): Promise<void> {
  try {
    const [{ useEntryStore }, { useTagStore }, { useTodoStore }] = await Promise.all([
      import('@/stores/entryStore'),
      import('@/stores/tagStore'),
      import('@/stores/todoStore'),
    ]);
    await Promise.all([
      useEntryStore.getState().loadEntries(),
      useTagStore.getState().loadTags(),
      useTodoStore.getState().loadAllTodos(),
    ]);
  } catch (err) {
    console.warn('[sync] 导入后刷新界面数据失败:', err);
  }
}
