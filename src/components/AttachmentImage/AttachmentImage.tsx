/**
 * 附件图片（惰性换原图）
 *
 * 背景：详情页以前直接把 320px 的缩略图铺满整页 —— 缩到 430px 宽就是糊的，
 * 而铺满又会把一张长截图放大成半屏。v6.5.0 起详情页改「直接看原图」，
 * 但原图是 data URL，一张 1080×2400 的截图解码就占 ~10MB：
 * 一条记忆挂 8 张，全量解码能直接把低端机顶到 OOM。
 *
 * 所以这里做两件事：
 *  1. 缩略图先顶上去（立刻有内容，且原图换上来时宽高比一致，不会跳版）；
 *  2. 只有滚到视口附近（含 400px 预取边距）才通知宿主去读原图。
 *
 * 它自己不读文件 —— 原图统一存在宿主的一张 map 里，查看器直接复用同一份，
 * 避免「页面一份 + 查看器一份」把同一张图解码两遍。
 */
import { useEffect, useRef } from 'react';

interface AttachmentImageProps {
  /** 320 小图（data URL），先顶上 */
  thumbSrc?: string;
  /** 原图（data URL），读到就顶替缩略图 */
  fullSrc?: string;
  /** 原图相对路径，作为惰性加载的 key */
  filePath: string;
  /** 进入视口附近时调用（宿主负责读原图并塞进 fullSrc） */
  onNeed?: (filePath: string) => void;
  className?: string;
  alt?: string;
}

export function AttachmentImage({
  thumbSrc,
  fullSrc,
  filePath,
  onNeed,
  className,
  alt,
}: AttachmentImageProps) {
  const ref = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !onNeed) return;
    // 已经拿到原图就不用再观察了
    if (fullSrc) return;

    const io = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          io.disconnect();
          onNeed(filePath);
        }
      },
      { rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [filePath, fullSrc, onNeed]);

  return (
    <img
      ref={ref}
      className={className}
      src={fullSrc || thumbSrc || ''}
      alt={alt}
      draggable={false}
    />
  );
}
