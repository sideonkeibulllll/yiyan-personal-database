/**
 * 作品宿主脚本（v5.9.0）
 *
 * 由 WorkAssetServer 注入到每个 html 的 </head> 之前，作为同步阻塞脚本先于作品自己的
 * 代码执行。真 URL 之后，站内相对路径、<a href>、CSS url()、fetch、音视频 seek 都归浏览器管，
 * 这个脚本只负责浏览器管不了的三件事：
 *
 *   1. 存储垫片 —— iframe 是 sandbox 不带 allow-same-origin 的不透明源，
 *      localStorage 一碰就抛 SecurityError。这里换成内存对象，
 *      初值由 native 在文件开头塞进 window.__YIYAN_APPDATA__，变更回传给宿主持久化。
 *   2. AI 桥 —— 作品只认识 window.yiyanAI，请求经 postMessage 交给宿主。
 *   3. 当前页上报 —— 宿主据此更新信息条、返回栈。
 *
 * 约定：
 * - 所有消息都 post 到 parent，targetOrigin 用 '*'（不透明源没有具体 origin）
 * - 脚本会被重复加载（刷新、页面互跳），所以第一行就做幂等
 * - 不要依赖构建工具：这是 public/ 下的静态文件，原样拷进 APK
 */
(function () {
  'use strict';

  if (window.__YIYAN_WORK_HOST__) return;
  window.__YIYAN_WORK_HOST__ = 1;

  function post(payload) {
    try {
      parent.postMessage(payload, '*');
    } catch (e) {
      /* 单独打开这个页面（不是被 App 嵌入）就安静失败 */
    }
  }

  /* ==================== 1. 存储垫片 ==================== */

  var SEED = window.__YIYAN_APPDATA__ || {};

  function FakeStorage(initial) {
    this.__d = initial || {};
  }

  FakeStorage.prototype.getItem = function (key) {
    var k = String(key);
    return Object.prototype.hasOwnProperty.call(this.__d, k) ? this.__d[k] : null;
  };

  FakeStorage.prototype.setItem = function (key, value) {
    this.__d[String(key)] = String(value);
    this.__notify();
  };

  FakeStorage.prototype.removeItem = function (key) {
    delete this.__d[String(key)];
    this.__notify();
  };

  FakeStorage.prototype.clear = function () {
    this.__d = {};
    this.__notify();
  };

  FakeStorage.prototype.key = function (index) {
    var keys = Object.keys(this.__d);
    return index >= 0 && index < keys.length ? keys[index] : null;
  };

  FakeStorage.prototype.__notify = function () {
    post({ __yiyanAppData: this.__d });
  };

  Object.defineProperty(FakeStorage.prototype, 'length', {
    get: function () { return Object.keys(this.__d).length; },
  });

  // 只有真的用不了（不透明源）才替换，能用原生就用原生。
  // 这样万一哪天 iframe 允许了 same-origin，作品仍然走真正的 localStorage。
  var needsShim = true;
  try {
    window.localStorage.setItem('__yiyan_probe__', '1');
    window.localStorage.removeItem('__yiyan_probe__');
    needsShim = false;
  } catch (e) {
    needsShim = true;
  }

  if (needsShim) {
    try {
      Object.defineProperty(window, 'localStorage', {
        value: new FakeStorage(SEED),
        configurable: true,
      });
      Object.defineProperty(window, 'sessionStorage', {
        value: new FakeStorage({}),
        configurable: true,
      });
    } catch (e) {
      /* 某些内核不让替换就算了，作品自己 try/catch */
    }
  }

  /* ==================== 2. 当前页上报 ==================== */

  /** /__work__/<作品>/<rel> → <rel> */
  function currentRel() {
    var path = location.pathname || '';
    var index = path.indexOf('/__work__/');
    if (index < 0) return '';
    var rest = path.slice(index + '/__work__/'.length);
    var slash = rest.indexOf('/');
    if (slash < 0) return '';
    var rel = rest.slice(slash + 1);
    try {
      return decodeURIComponent(rel);
    } catch (e) {
      return rel;
    }
  }

  function announce(ready) {
    post({
      __yiyanPage: {
        path: currentRel(),
        title: document.title || '',
        ready: !!ready,
        canBack: window.history.length > 1,
      },
    });
  }

  announce(false);
  if (document.readyState === 'complete') {
    announce(true);
  } else {
    window.addEventListener('load', function () { announce(true); }, { once: true });
  }
  window.addEventListener('popstate', function () { announce(true); });
  window.addEventListener('hashchange', function () { announce(true); });

  /* ==================== 3. AI 桥 ==================== */

  var AI_CFG = { remaining: 0, allowSearch: false };
  var seq = 0;
  var pending = {};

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
          var err = new Error('AI 响应超时');
          err.code = 'timeout';
          reject(err);
        }, 45000),
      };
      try {
        post({
          __yiyanAI: {
            id: id,
            kind: kind,
            prompt: String(prompt == null ? '' : prompt),
            system: opts.system ? String(opts.system) : '',
            thinking: opts.thinking === true,
            search: opts.search === true,
          },
        });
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
    quota: function () { return AI_CFG.remaining; },
    canSearch: function () { return AI_CFG.allowSearch === true; },
    ask: function (prompt, opts) { return call('ask', prompt, opts); },
    json: function (prompt, opts) { return call('json', prompt, opts); },
  };

  /* ==================== 4. 宿主 → 页面 ==================== */

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d) return;

    // 返回：让 iframe 自己退一页（跨源直接摸 contentWindow.history 不可靠）
    if (d.__yiyanBack) {
      try { window.history.back(); } catch (e) { /* ignore */ }
      return;
    }

    // 宿主带过来锚点（深链 ?page=x#sec）：自己滚过去，浏览器不会替我们做
    if (typeof d.__yiyanScrollTo === 'string' && d.__yiyanScrollTo) {
      var id = d.__yiyanScrollTo.charAt(0) === '#' ? d.__yiyanScrollTo.slice(1) : d.__yiyanScrollTo;
      var node = null;
      try { node = document.getElementById(id) || document.querySelector('[name="' + id + '"]'); } catch (e) { node = null; }
      if (node && node.scrollIntoView) node.scrollIntoView();
      return;
    }

    // 宿主动态下发额度（打开作品时 iframe 已经加载完，配置只能后补）
    if (d.__yiyanAiCfg) {
      if (typeof d.__yiyanAiCfg.remaining === 'number') AI_CFG.remaining = d.__yiyanAiCfg.remaining;
      AI_CFG.allowSearch = d.__yiyanAiCfg.allowSearch === true;
      return;
    }

    // AI 结果
    if (d.__yiyanAIResult) {
      var r = d.__yiyanAIResult;
      var item = pending[r.id];
      if (!item) return;
      delete pending[r.id];
      clearTimeout(item.timer);
      if (typeof r.remaining === 'number' && r.remaining >= 0) AI_CFG.remaining = r.remaining;
      if (r.ok) {
        item.resolve(item.kind === 'json' ? r.data : r.text);
        return;
      }
      var err = new Error(r.error || 'AI 调用失败');
      err.code = r.code || 'failed';
      item.reject(err);
    }
  });
})();
