/**
 * 作品文件的局部编辑（v5.8.0：对齐 Edit 工具）
 *
 * 规则只有四条：
 * 1. `old_string` 必须在文件里**恰好出现 1 次**才替换；0 次或多次都算失败，
 *    并把「附近最像的几行」回传给模型，让它补上下文重试。
 * 2. `replace_all: true` 才允许多处替换（明确要求的批量改名）。
 * 3. `old_string === new_string` 视为成功但无变化（不报错）。
 * 4. 一次只改一处；多处修改由模型在同一轮发多个 edit_file 调用，
 *    执行层会并行不同文件、串行同文件。
 *
 * 纯函数、不碰文件系统：便于用 node 脚本直接单测。
 */

export type EditFailureReason = 'empty-old' | 'not-found' | 'ambiguous';

export interface EditFailure {
  reason: EditFailureReason;
  /** 给模型看的建议（含行号与附近内容提示） */
  message: string;
  /** 附近可能想匹配的位置（行号 + 整行内容，已截断） */
  nearby: Array<{ line: number; text: string }>;
  /** 实际命中的次数（ambiguous 时有意义） */
  hits: number;
  /** 命中所在行号（ambiguous 时有意义） */
  lines: number[];
}

export type ApplyEditResult =
  | {
    ok: true;
    text: string;
    replacements: number;
    lines: number[];
    before: number;
    after: number;
    changed: boolean;
  }
  | { ok: false; failure: EditFailure };

/** 单次替换的 old/new 长度上限（防止模型把整份文件塞进来） */
export const EDIT_FIND_MAX_CHARS = 200_000;
export const EDIT_REPLACE_MAX_CHARS = 200_000;

function linePreview(text: string): string {
  const trimmed = text.replace(/\s+$/g, '');
  return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
}

/** 统计 oldString 在 text 里出现的次数与每次的起点 */
function findHits(text: string, oldString: string): number[] {
  const hits: number[] = [];
  let from = 0;
  while (from <= text.length) {
    const at = text.indexOf(oldString, from);
    if (at < 0) break;
    hits.push(at);
    from = at + Math.max(1, oldString.length);
  }
  return hits;
}

/** 字符下标 → 1-based 行号（按 \n 计数） */
function lineOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 取某行（1-based）的内容，越界返回空串 */
function lineAt(lines: string[], line: number): string {
  return lines[line - 1] ?? '';
}

/**
 * 找「附近最像的行」：拿 oldString 里最长的、去掉首尾空白后仍有 8 字以上的那一行，
 * 去文件里找包含它的行（最多 3 条）。
 * 比较前把连续空白折叠成一个空格——「缩进/空格数量不一致」是模型改错的首要原因。
 */
function nearbyLines(text: string, oldString: string, max = 3): Array<{ line: number; text: string }> {
  const lines = text.split('\n');
  const norm = (value: string) => value.replace(/[\s\u3000]+/g, ' ').trim();
  const candidates = oldString
    .split('\n')
    .map(line => norm(line))
    .filter(line => line.length >= 8)
    .sort((a, b) => b.length - a.length);
  const needle = candidates[0];
  if (!needle) return [];
  const rawProbes: Array<{ kind: 'flat' | 'nospace'; value: string }> = [
    { kind: 'flat', value: needle.slice(0, 60) },
    { kind: 'flat', value: needle.slice(0, 24) },
    { kind: 'nospace', value: needle.split(' ').join('').slice(0, 24) },
  ];
  const probes = rawProbes.filter(probe => probe.value.length >= 6);
  if (probes.length === 0) return [];
  const out: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const flat = norm(lines[i]!);
    const nospace = flat.split(' ').join('');
    const matched = probes.some(probe => (
      probe.kind === 'flat' ? flat.includes(probe.value) : nospace.includes(probe.value)
    ));
    if (matched) {
      out.push({ line: i + 1, text: linePreview(lines[i]!) });
      if (out.length >= max) break;
    }
  }
  return out;
}

/** 命中行的上下文（前一行 / 本行 / 后一行），给 ambiguous 用 */
function contextAt(text: string, index: number): Array<{ line: number; text: string }> {
  const lines = text.split('\n');
  const line = lineOfIndex(text, index);
  const out: Array<{ line: number; text: string }> = [];
  for (let n = Math.max(1, line - 1); n <= Math.min(lines.length, line + 1); n++) {
    out.push({ line: n, text: linePreview(lineAt(lines, n)) });
  }
  return out;
}

/**
 * 精确替换一处文本（纯函数）。
 * `ok:false` 时源文本一定没被改动过。
 */
export function applyEdit(
  source: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): ApplyEditResult {
  const oldText = typeof oldString === 'string' ? oldString : '';
  const nextText = typeof newString === 'string' ? newString : '';

  if (oldText.length === 0) {
    return {
      ok: false,
      failure: {
        reason: 'empty-old',
        message: 'old_string 不能为空（空字符串会命中每个位置）',
        nearby: [],
        hits: 0,
        lines: [],
      },
    };
  }
  if (oldText.length > EDIT_FIND_MAX_CHARS || nextText.length > EDIT_REPLACE_MAX_CHARS) {
    return {
      ok: false,
      failure: {
        reason: 'empty-old',
        message: `old_string / new_string 超过 ${EDIT_FIND_MAX_CHARS} 字符，请缩小改动范围`,
        nearby: [],
        hits: 0,
        lines: [],
      },
    };
  }
  if (oldText === nextText) {
    return {
      ok: true,
      text: source,
      replacements: 0,
      lines: [],
      before: source.length,
      after: source.length,
      changed: false,
    };
  }

  const hits = findHits(source, oldText);
  const lines = hits.map(at => lineOfIndex(source, at));

  if (hits.length === 0) {
    const nearby = nearbyLines(source, oldText);
    const hint = nearby.length > 0
      ? `文件里没有这段原文。最相近的是第 ${nearby.map(n => n.line).join('、')} 行，请照着文件里的真实内容（含缩进）重写 old_string。`
      : '文件里没有这段原文。建议先用 search_in_work 或 read_file 确认实际内容（注意缩进与标点）。';
    return {
      ok: false,
      failure: { reason: 'not-found', message: hint, nearby, hits: 0, lines: [] },
    };
  }

  if (hits.length > 1 && !replaceAll) {
    const contexts = hits.slice(0, 3).flatMap(at => contextAt(source, at));
    return {
      ok: false,
      failure: {
        reason: 'ambiguous',
        message: `这段原文出现了 ${hits.length} 次（第 ${lines.join('、')} 行），无法确定改哪一处。请带上前后各 1~2 行让它唯一；确实要全改就传 replace_all: true。`,
        nearby: contexts,
        hits: hits.length,
        lines,
      },
    };
  }

  const text = replaceAll
    ? source.split(oldText).join(nextText)
    : source.slice(0, hits[0]!) + nextText + source.slice(hits[0]! + oldText.length);

  return {
    ok: true,
    text,
    replacements: hits.length,
    lines: lines.slice(0, 20),
    before: source.length,
    after: text.length,
    changed: true,
  };
}

/** 把失败结果压成一句给模型看的话（工具回执里用） */
export function describeEditFailure(failure: EditFailure): string {
  const lines = [failure.message];
  if (failure.nearby.length > 0) {
    lines.push('附近内容：');
    for (const item of failure.nearby) lines.push(`  ${item.line}| ${item.text}`);
  }
  return lines.join('\n');
}
