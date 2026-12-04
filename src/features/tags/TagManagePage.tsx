/**
 * 标签管理页面
 *
 * v5 结构决策：
 * 之前是 2×N 的方块阵列，每个方块里塞两个按钮 —— 十个标签就有二十个按钮在喊。
 * 现在是一条清单：一行一个标签，左边名字，右边这个标签下有几条记录，
 * 行末一枚「⋯」负责改名和删除。看得见的动作从 20 个降到 10 个，且都不抢眼。
 *
 * 合并仍然保留，但它是一个"模式"：进入后每行左边出现一枚选择圈，
 * 先选要被并掉的，再选留下的，底部浮出一条确认条。
 */
import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { useTagStore } from '@/stores/tagStore';
import { useEntryStore } from '@/stores/entryStore';
import { PageHeader } from '@/components/ui/PageHeader';
import { EmptyState } from '@/components/ui/EmptyState';
import './TagManagePage.css';

/* SVG Icon Components */
const IconSearch = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
  </svg>
);

const IconTag = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" /><circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
  </svg>
);

const IconMore = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
    <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
  </svg>
);

const IconCheck = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="m4 12 5.5 5.5L20 6" />
  </svg>
);

type SheetTag = { id: string; name: string } | null;

export function TagManagePage() {
  const tags = useTagStore(state => state.tags);
  const renameTag = useTagStore(state => state.renameTag);
  const removeTag = useTagStore(state => state.removeTag);
  const entries = useEntryStore(state => state.entries);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [searchKeyword, setSearchKeyword] = useState('');
  const [sheetTag, setSheetTag] = useState<SheetTag>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  // 标签合并状态
  const [mergeMode, setMergeMode] = useState(false);
  const [sourceTagId, setSourceTagId] = useState<string | null>(null);
  const [targetTagId, setTargetTagId] = useState<string | null>(null);
  const [isMerging, setIsMerging] = useState(false);
  const editInputRef = useRef<HTMLInputElement>(null);

  // 每个标签下的记录数
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of entries) {
      for (const t of entry.tags ?? []) {
        map.set(t.id, (map.get(t.id) ?? 0) + 1);
      }
    }
    return map;
  }, [entries]);

  // 过滤标签
  const filteredTags = tags.filter(tag =>
    tag.name.toLowerCase().includes(searchKeyword.toLowerCase())
  );

  // 开始编辑
  const handleStartEdit = useCallback((tag: { id: string; name: string }) => {
    setEditingId(tag.id);
    setEditName(tag.name);
    setSheetTag(null);
    setTimeout(() => editInputRef.current?.focus(), 40);
  }, []);

  // 确认编辑
  const handleConfirmEdit = useCallback(async () => {
    if (!editingId || !editName.trim()) return;

    await renameTag(editingId, editName.trim());
    setEditingId(null);
    setEditName('');
  }, [editingId, editName, renameTag]);

  // 取消编辑
  const handleCancelEdit = useCallback(() => {
    setEditingId(null);
    setEditName('');
  }, []);

  // 确认删除
  const handleConfirmDelete = useCallback(async (tagId: string) => {
    await removeTag(tagId);
    setShowDeleteConfirm(null);
    // 条目的 tags 是 store 里的快照，删完标签后刷新一次，计数/筛选不会留旧标签
    await useEntryStore.getState().loadEntries();
  }, [removeTag]);

  // 合并标签：将 sourceTag 上的所有条目引用转移到 targetTag，然后删除 sourceTag
  const handleMergeTags = useCallback(async () => {
    if (!sourceTagId || !targetTagId || sourceTagId === targetTagId) return;
    setIsMerging(true);
    try {
      const { getDatabase } = await import('@/services/database');
      const db = await getDatabase();
      // 只取 id，批量写：原来逐条两次原生桥往返，热门标签合并要跑几千次
      const entryIds = await db.getEntryIdsByTagId(sourceTagId);
      if (entryIds.length > 0) {
        await db.addTagsToEntries(entryIds, targetTagId);
        await db.removeTagFromEntries(entryIds, sourceTagId);
      }
      // 删除源标签
      await removeTag(sourceTagId);
      // 条目 store 里的 tags 快照同步刷新
      await useEntryStore.getState().loadEntries();
      // 重置状态
      setMergeMode(false);
      setSourceTagId(null);
      setTargetTagId(null);
    } catch (e) {
      alert('合并失败: ' + (e as Error).message);
    } finally {
      setIsMerging(false);
    }
  }, [sourceTagId, targetTagId, removeTag]);

  const sourceName = tags.find(t => t.id === sourceTagId)?.name;
  const targetName = tags.find(t => t.id === targetTagId)?.name;

  return (
    <div className="tag-manage-page">
      <PageHeader
        title="标签"
        showBack
        right={
          <button
            className={`tag-head-action${mergeMode ? ' is-on' : ''}`}
            onClick={() => {
              setMergeMode(v => !v);
              setSourceTagId(null);
              setTargetTagId(null);
              setEditingId(null);
            }}
          >
            {mergeMode ? '退出合并' : '合并'}
          </button>
        }
      />

      <main className="page-content">
        {/* 搜索：一条没有边框的凹槽 */}
        <div className="tag-search">
          <span className="tag-search-icon"><IconSearch /></span>
          <input
            type="text"
            className="tag-search-input"
            placeholder="搜索标签"
            value={searchKeyword}
            onChange={e => setSearchKeyword(e.target.value)}
          />
        </div>

        {mergeMode && (
          <p className="merge-hint">
            {!sourceTagId
              ? '先选要被并掉的标签'
              : !targetTagId
                ? `把「${sourceName}」并进哪一个？`
                : `「${sourceName}」→「${targetName}」`}
          </p>
        )}

        {/* 标签清单 */}
        {filteredTags.length > 0 ? (
          <div className="tag-list ui-stagger">
            {filteredTags.map(tag => {
              const isSource = sourceTagId === tag.id;
              const isTarget = targetTagId === tag.id;
              const selected = isSource || isTarget;

              if (editingId === tag.id) {
                return (
                  <div key={tag.id} className="tag-row is-editing">
                    <input
                      ref={editInputRef}
                      type="text"
                      className="tag-edit-input"
                      value={editName}
                      onChange={e => setEditName(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') handleConfirmEdit();
                        if (e.key === 'Escape') handleCancelEdit();
                      }}
                    />
                    <button className="tag-edit-ok" onClick={handleConfirmEdit} aria-label="确认改名">
                      <IconCheck />
                    </button>
                    <button className="tag-edit-cancel" onClick={handleCancelEdit}>取消</button>
                  </div>
                );
              }

              return (
                <div
                  key={tag.id}
                  className={`tag-row${selected ? ' is-selected' : ''}`}
                  onClick={() => {
                    if (!mergeMode) { setSheetTag(tag); return; }
                    if (!sourceTagId) setSourceTagId(tag.id);
                    else if (!targetTagId && tag.id !== sourceTagId) setTargetTagId(tag.id);
                    else if (tag.id === sourceTagId) { setSourceTagId(null); setTargetTagId(null); }
                    else if (tag.id === targetTagId) { setTargetTagId(null); }
                  }}
                >
                  {mergeMode && (
                    <span className={`tag-pick${selected ? ' is-on' : ''}`}>
                      {selected && <IconCheck />}
                    </span>
                  )}
                  <span className="tag-row-name">{tag.name}</span>
                  <span className="tag-row-count">{counts.get(tag.id) ?? 0}</span>
                  {!mergeMode && (
                    <button
                      className="tag-row-more"
                      aria-label="更多"
                      onClick={e => { e.stopPropagation(); setSheetTag(tag); }}
                    >
                      <IconMore />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState
            icon={<IconTag />}
            title={searchKeyword ? '没有这个标签' : '还没有标签'}
            hint={searchKeyword ? '换个词，或者新建一个。' : '在记录里给内容打标签，它们会聚在这里。'}
          />
        )}
      </main>

      {/* 合并确认条：两种都选好了才浮出来 */}
      {mergeMode && sourceTagId && targetTagId && (
        <div className="merge-bar">
          <button className="merge-bar-go" onClick={handleMergeTags} disabled={isMerging}>
            {isMerging ? '合并中…' : `把「${sourceName}」并进「${targetName}」`}
          </button>
        </div>
      )}

      {/* 行操作面板 */}
      {sheetTag && (
        <div className="tag-sheet-scrim" onClick={() => setSheetTag(null)}>
          <div className="tag-sheet" onClick={e => e.stopPropagation()}>
            <div className="tag-sheet-title">{sheetTag.name}</div>
            <button className="tag-sheet-item" onClick={() => handleStartEdit(sheetTag)}>重命名</button>
            <button
              className="tag-sheet-item is-danger"
              onClick={() => { setShowDeleteConfirm(sheetTag.id); setSheetTag(null); }}
            >
              删除标签
            </button>
            <button className="tag-sheet-cancel" onClick={() => setSheetTag(null)}>取消</button>
          </div>
        </div>
      )}

      {/* 删除确认弹窗 */}
      {showDeleteConfirm && (
        <div className="confirm-overlay" onClick={() => setShowDeleteConfirm(null)}>
          <div className="confirm-dialog" onClick={e => e.stopPropagation()}>
            <h3 className="confirm-title">删除标签</h3>
            <p className="confirm-text">
              标签会被删掉，记录本身还在，只是不再挂这个标签。
            </p>
            <div className="confirm-actions">
              <button className="confirm-cancel" onClick={() => setShowDeleteConfirm(null)}>取消</button>
              <button className="confirm-delete" onClick={() => handleConfirmDelete(showDeleteConfirm)}>删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
