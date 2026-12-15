/**
 * 路由配置
 */
import { lazy, Suspense } from 'react';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import { Loading } from '@/components/Loading';
import { TabShell } from '@/components/TabShell';

// 懒加载页面
const SearchPage = lazy(() => import('@/features/search/SearchPage').then(m => ({ default: m.SearchPage })));
const TagManagePage = lazy(() => import('@/features/tags/TagManagePage').then(m => ({ default: m.TagManagePage })));
const LinkPage = lazy(() => import('@/features/links/LinkPage').then(m => ({ default: m.LinkPage })));
const ExportPage = lazy(() => import('@/features/settings/ExportPage').then(m => ({ default: m.ExportPage })));
const DataManagerPage = lazy(() => import('@/features/datamanager/DataManagerPage').then(m => ({ default: m.DataManagerPage })));
const EntryEditPage = lazy(() => import('@/features/entry/EntryEditPage').then(m => ({ default: m.EntryEditPage })));
const EntryViewPage = lazy(() => import('@/features/entry/EntryViewPage').then(m => ({ default: m.EntryViewPage })));
const ChatPage = lazy(() => import('@/features/chat/ChatPage').then(m => ({ default: m.ChatPage })));
const ChatFilePage = lazy(() => import('@/features/chat/ChatFilePage').then(m => ({ default: m.ChatFilePage })));
const FileManagerPage = lazy(() => import('@/features/files/FileManagerPage').then(m => ({ default: m.FileManagerPage })));
const FileViewPage = lazy(() => import('@/features/files/FileViewPage').then(m => ({ default: m.FileViewPage })));
const TodoEditPage = lazy(() => import('@/features/todo/TodoEditPage').then(m => ({ default: m.TodoEditPage })));
const TodoTemplatePage = lazy(() => import('@/features/todo/TodoTemplatePage').then(m => ({ default: m.TodoTemplatePage })));
const TodoRecycleBinPage = lazy(() => import('@/features/todo/TodoRecycleBinPage').then(m => ({ default: m.TodoRecycleBinPage })));
const WheelPage = lazy(() => import('@/features/wheel/WheelPage').then(m => ({ default: m.WheelPage })));
const MemoPage = lazy(() => import('@/features/memo/MemoPage').then(m => ({ default: m.MemoPage })));
const WorryPage = lazy(() => import('@/features/worry/WorryPage').then(m => ({ default: m.WorryPage })));
const WorryFlowPage = lazy(() => import('@/features/worry/WorryFlowPage').then(m => ({ default: m.WorryFlowPage })));
const SleepyPage = lazy(() => import('@/features/sleepy/SleepyPage').then(m => ({ default: m.SleepyPage })));
const KwmPage = lazy(() => import('@/features/tools/KwmPage').then(m => ({ default: m.KwmPage })));

/**
 * 路由实例
 *
 * v6.1.0：导出给「在线状态」上报器订阅（services/statusReporter 需要 router 实例，
 * 而 useLocation 只能在 RouterProvider 内部用；TabShell 只覆盖 4 个 tab，不够全）。
 */
export const appRouter = createHashRouter([
  { path: '/', element: <TabShell /> },
  { path: '/random', element: <TabShell /> },
  {
    path: '/search',
    element: (
      <Suspense fallback={<Loading />}>
        <SearchPage />
      </Suspense>
    ),
  },
  { path: '/settings', element: <TabShell /> },
  {
    // v6.2.0：状态页本地镜像（入口在「设置 → 在线状态」）
    path: '/sleepy',
    element: (
      <Suspense fallback={<Loading />}>
        <SleepyPage />
      </Suspense>
    ),
  },
  {
    path: '/tags',
    element: (
      <Suspense fallback={<Loading />}>
        <TagManagePage />
      </Suspense>
    ),
  },
  {
    path: '/links/:entryId',
    element: (
      <Suspense fallback={<Loading />}>
        <LinkPage />
      </Suspense>
    ),
  },
  {
    path: '/export',
    element: (
      <Suspense fallback={<Loading />}>
        <ExportPage />
      </Suspense>
    ),
  },
  {
    path: '/data-manager',
    element: (
      <Suspense fallback={<Loading />}>
        <DataManagerPage />
      </Suspense>
    ),
  },
  {
    path: '/data-manager/:mode',
    element: (
      <Suspense fallback={<Loading />}>
        <DataManagerPage />
      </Suspense>
    ),
  },
  {
    path: '/entry/:id',
    element: (
      <Suspense fallback={<Loading />}>
        <EntryViewPage />
      </Suspense>
    ),
  },
  {
    path: '/entry/:id/edit',
    element: (
      <Suspense fallback={<Loading />}>
        <EntryEditPage />
      </Suspense>
    ),
  },
  {
    path: '/chat',
    element: (
      <Suspense fallback={<Loading />}>
        <ChatPage />
      </Suspense>
    ),
  },
  {
    path: '/chat/:sessionId',
    element: (
      <Suspense fallback={<Loading />}>
        <ChatPage />
      </Suspense>
    ),
  },
  {
    path: '/chat-file/:sessionId/:msgId/:index',
    element: (
      <Suspense fallback={<Loading />}>
        <ChatFilePage />
      </Suspense>
    ),
  },
  {
    path: '/files',
    element: (
      <Suspense fallback={<Loading />}>
        <FileManagerPage />
      </Suspense>
    ),
  },
  {
    path: '/files/:name',
    element: (
      <Suspense fallback={<Loading />}>
        <FileViewPage />
      </Suspense>
    ),
  },
  { path: '/todo', element: <TabShell /> },
  {
    path: '/todo/new',
    element: (
      <Suspense fallback={<Loading />}>
        <TodoEditPage />
      </Suspense>
    ),
  },
  {
    path: '/todo/:id/edit',
    element: (
      <Suspense fallback={<Loading />}>
        <TodoEditPage />
      </Suspense>
    ),
  },
  {
    path: '/todo/templates',
    element: (
      <Suspense fallback={<Loading />}>
        <TodoTemplatePage />
      </Suspense>
    ),
  },
  {
    path: '/todo/recycle-bin',
    element: (
      <Suspense fallback={<Loading />}>
        <TodoRecycleBinPage />
      </Suspense>
    ),
  },
  {
    path: '/wheel',
    element: (
      <Suspense fallback={<Loading />}>
        <WheelPage />
      </Suspense>
    ),
  },
  {
    path: '/wheel/:id',
    element: (
      <Suspense fallback={<Loading />}>
        <WheelPage />
      </Suspense>
    ),
  },
  {
    path: '/memo',
    element: (
      <Suspense fallback={<Loading />}>
        <MemoPage />
      </Suspense>
    ),
  },
  {
    path: '/worries',
    element: (
      <Suspense fallback={<Loading />}>
        <WorryPage />
      </Suspense>
    ),
  },
  {
    path: '/worries/flow',
    element: (
      <Suspense fallback={<Loading />}>
        <WorryFlowPage />
      </Suspense>
    ),
  },
  {
    // v7.2.0：KWM 转换器（设置 → 实用页面）
    path: '/tools/kwm',
    element: (
      <Suspense fallback={<Loading />}>
        <KwmPage />
      </Suspense>
    ),
  },
]);

export function AppRouter() {
  return <RouterProvider router={appRouter} />;
}
