/**
 * 作品内 AI 桥（注入到沙箱 iframe 的脚本）
 *
 * 作品只认识 `window.yiyanAI` 这几个函数，请求通过 postMessage 交给宿主。
 * 这里**不判断授权**——未授权也让请求飞出去，由宿主弹一次授权卡；
 * 否则作品检测到「不可用」就永远不会触发授权，用户也找不到开关。
 */
export interface WorkAiBridgeConfig {
  /** 今天还剩几次（仅用于展示，真正判断在宿主） */
  remaining: number;
  /** 作品是否被允许联网 */
  allowSearch: boolean;
}

export function buildWorkAiBridgeScript(config: WorkAiBridgeConfig): string {
  const remaining = Number.isFinite(config.remaining) ? Math.max(0, Math.floor(config.remaining)) : 0;
  const allowSearch = config.allowSearch === true;
  return `<script>
(function () {
  if (window.yiyanAI) return;
  var CFG = { remaining: ${remaining}, allowSearch: ${allowSearch ? 'true' : 'false'} };
  var seq = 0;
  var pending = {};

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d) return;
    // v6.4.0：作品发通知的回执（与 AI 回执分开走，别让一个通道堵另一个）
    if (d.__yiyanNotifyResult) {
      var nr = d.__yiyanNotifyResult;
      var nit = pending[nr.id];
      if (!nit) return;
      delete pending[nr.id];
      clearTimeout(nit.timer);
      if (nr.ok) { nit.resolve(true); return; }
      var nerr = new Error(nr.error || '通知发送失败');
      nerr.code = nr.code || 'failed';
      nit.reject(nerr);
      return;
    }
    if (!d.__yiyanAIResult) return;
    var r = d.__yiyanAIResult;
    var item = pending[r.id];
    if (!item) return;
    delete pending[r.id];
    clearTimeout(item.timer);
    if (typeof r.remaining === 'number' && r.remaining >= 0) CFG.remaining = r.remaining;
    if (r.ok) {
      item.resolve(item.kind === 'json' ? r.data : r.text);
      return;
    }
    var err = new Error(r.error || 'AI 调用失败');
    err.code = r.code || 'failed';
    item.reject(err);
  });

  function call(kind, prompt, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      var id = 'a' + (++seq);
      pending[id] = {
        resolve: resolve,
        reject: reject,
        kind: kind,
        timer: setTimeout(function () {
          delete pending[id];
          var e = new Error('AI 响应超时');
          e.code = 'timeout';
          reject(e);
        }, 45000)
      };
      try {
        parent.postMessage({
          __yiyanAI: {
            id: id,
            kind: kind,
            prompt: String(prompt == null ? '' : prompt),
            system: opts.system ? String(opts.system) : '',
            thinking: opts.thinking === true,
            search: opts.search === true
          }
        }, '*');
      } catch (err) {
        clearTimeout(pending[id].timer);
        delete pending[id];
        reject(err);
      }
    });
  }

  window.yiyanAI = {
    version: 1,
    available: function () { return true; },
    quota: function () { return CFG.remaining; },
    canSearch: function () { return CFG.allowSearch === true; },
    ask: function (prompt, opts) { return call('ask', prompt, opts); },
    json: function (prompt, opts) { return call('json', prompt, opts); }
  };

  /**
   * v6.4.0：让作品直接往通知栏写一条。
   *   await yiyanNotify('标题', '正文')
   *   await yiyanNotify({ title: '标题', body: '正文' })
   * 不需要授权卡、不需要联网 —— 通知权限本身由系统把关。
   */
  window.yiyanNotify = function (titleOrOpts, maybeBody) {
    var opts = (titleOrOpts && typeof titleOrOpts === 'object')
      ? titleOrOpts
      : { title: titleOrOpts, body: maybeBody };
    return new Promise(function (resolve, reject) {
      var id = 'n' + (++seq);
      pending[id] = {
        resolve: resolve,
        reject: reject,
        kind: 'notify',
        timer: setTimeout(function () {
          delete pending[id];
          var e = new Error('通知发送超时');
          e.code = 'timeout';
          reject(e);
        }, 10000)
      };
      try {
        parent.postMessage({
          __yiyanNotify: {
            id: id,
            title: String(opts.title == null ? '' : opts.title),
            body: String(opts.body == null ? '' : opts.body)
          }
        }, '*');
      } catch (err) {
        clearTimeout(pending[id].timer);
        delete pending[id];
        reject(err);
      }
    });
  };
})();
</script>`;
}

/* === v5.6.1：作品笔记三件套（guide / README / memory） ==================
 * 旧做法是 AI 每写一次 html，就把 758 字用法手册整段塞进工具回执（aiGuide）。
 * 一次多文件构建会重复贴 3~8 遍，之后还永久留在历史里、每轮重发。
 * 现在改成「一次注入」：作品首次创建时把手册写成作品内的 guide.md，
 * 回执只留一个指针 —— AI 真需要细则时用 read_files 读一次即可。
 * ======================================================================= */

/** guide.md：作品内的开发指南（AI 手册），版本标记便于以后识别升级 */
export { WORK_GUIDE_FILE } from './workNotes';
export const WORK_GUIDE_VERSION = 1;

/**
 * 回执里给的指针。不能只写「见 guide.md」——不给内容提要，AI 就不会去读。
 * 约 30 字，替代了原来 758 字的整本手册。
 */
export const WORK_GUIDE_POINTER = 'guide.md（作品开发细则：资源路径 / yiyanAI 与 yiyanNotify 用法 / 记录约定）';

/** README.md 的初始内容：只有标题，作用是「占位 + 让人知道这文件干什么用」 */
export function workReadmeStub(name: string): string {
  return `# ${name}\n\n<!-- 给人看的说明：这是什么、怎么用、目录结构。开发笔记请写 memory.md -->\n`;
}

/** memory.md 的初始内容 */
export const WORK_MEMORY_STUB = [
  '# 记忆',
  '',
  '<!-- 给未来的 AI 看：做到哪、试过什么不行、坑在哪。写法见 guide.md -->',
  '',
].join('\n');

/** guide.md 正文（作品长出结构时写入；之后由用户/AI 自行维护） */
export const WORK_GUIDE_MD = [
  `<!-- yiyan-guide v${WORK_GUIDE_VERSION} -->`,
  '# 作品开发指南',
  '',
  '这是本作品文件夹的说明书。**只在要动手改这个作品时读它**，通读一遍就够，不用每次重读。',
  '改它之前先想一下：这条规则是所有作品通用的，还是只有这个作品才这样？',
  '',
  '## 一、三个笔记文件的分工',
  '',
  '| 文件 | 谁看 | 放什么 |',
  '| --- | --- | --- |',
  '| guide.md | AI（本文件） | 通用开发规则。除非要升级规则，别改它。 |',
  '| README.md | 主人 / 未来的 AI | 给人看的说明：这是什么、怎么用、目录结构。 |',
  '| memory.md | 未来的 AI | 工程笔记：做到哪、试过什么不行、坑在哪。 |',
  '',
  '**Memory 才是让未来的自己好受的地方**：下次接手时先读 memory.md，能省一半摸索。',
  '',
  '## 二、资源路径铁律（最容易翻车的一条）',
  '',
  '1. 只用 list_files 里**真实存在**的相对路径，逐字一致。Android 区分大小写，Cover.jpg ≠ cover.jpg。',
  '2. 不要写 `/assets/a.png` 这种绝对路径，也不要想当然猜目录：图在 pages/ 下就写 `pages/p01.jpg`。',
  '3. JS 里拼路径（`pages/p${n}.jpg`）是可以的——预览有运行时垫片会去读文件；',
  '   但拼出来的结果必须和真实文件名完全一致，否则照样裂。',
  '4. 拿不准就先跑 check_work_assets：它会把「引用了但找不到」的路径一次列全。',
  '',
  '## 三、作品内可以调用 AI：window.yiyanAI',
  '',
  '- await yiyanAI.ask(prompt, { system?, thinking?, search? }) → 纯文本',
  '- await yiyanAI.json(prompt, opts) → 直接拿到对象（内部已解析 JSON）',
  '- yiyanAI.quota() → 今天还剩几次；yiyanAI.canSearch() → 有没有联网权限',
  '',
  '写业务时注意（不然配额几下就烧完）：',
  '',
  '1. 一次拿够：要 10 道题就一次请求 10 道，不要循环调 10 次。',
  '2. 结果留住：AI 返回的内容立刻存 localStorage，刷新/切页先读缓存，别重新问。',
  '3. 格式明确：用 json() 并写清字段名，比反复追问省事得多。',
  '4. 失败兜底：可能因未授权/额度用完/超时失败，try/catch 后给用户一句人话。',
  '5. 默认别开 thinking，也别默认开 search —— 慢、贵，且联网要用户单独授权。',
  '',
  '## 四、往通知栏写一条：window.yiyanNotify',
  '',
  '- await yiyanNotify("标题", "正文")',
  '- await yiyanNotify({ title: "标题", body: "正文" })',
  '- 成功 resolve(true)；被节流时 reject，err.code 为 throttled（同一作品 1.5 秒内只放一条）',
  '',
  '它**不需要联网、不需要授权卡**，系统通知权限由主应用去申请。',
  '使用分寸：只在用户明确点了「提醒我 / 到点叫我」时调，别在页面加载时自动弹——',
  '通知是打扰，被打扰一次主人就会把这个作品关掉。',
  '',
'## 五、改文件的姿势',
  '',
  '- 改已有文件用 edit_file 做局部替换，**别用 write_file 整份重写**（长文件重打必漏行）。',
  '- edit_file 一次只改一处；要改多个文件就在同一轮发多个 edit_file，系统会并行不同文件、串行同一个文件。',
  '- 一次要动多个文件就用 write_files / read_files 批量版，别一个文件一轮。',
  '- 封面不要为了封面去改 html：draw_image 或 copy_file 之后调 set_cover 写 mod.json 就行。',
  '',
  '## 六、memory.md 怎么写',
  '',
  '新内容**追加在最上面**，一条不超过 5 行，写结论和原因，别贴大段代码（代码在文件里）：',
  '',
  '```',
  '## YYYY-MM-DD · 一句话标题',
  '- 目标：这轮想做什么',
  '- 改了：index.html / app.css（只列关键文件）',
  '- 决定：为什么这么选，试过什么不行',
  '- 坑：踩到了什么，怎么绕开的',
  '- 下次：从哪继续',
  '```',
  '',
  '## 七、README.md 怎么写',
  '',
  '- 这是什么 / 给谁用 / 怎么打开（双击入口，或从「文件与作品」进）',
  '- 目录结构：只列主干，别把每个文件都写上',
  '- 依赖：要不要联网、要不要 AI 授权、要不要特定浏览器',
  '- 已知限制 / 待办（可选）',
  '',
  '## 七、边界',
  '',
  '- 作品默认是本地离线的：别假设有服务器、后端或数据库。唯一的例外是用户明确要求的音乐云端渲染（render_music 的 engine: "cloud"）。',
  '- 不要把密钥、token、个人隐私写进作品文件。',
].join('\n');
