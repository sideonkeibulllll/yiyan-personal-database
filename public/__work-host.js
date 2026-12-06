/**
 * 作品宿主脚本（v5.9.0）
 *
 * 由 WorkAssetServer 注入到每一个 html 页面的 </head> 之前。
 * 真 URL 之后，站内相对路径、<a href>、CSS url()、fetch 都交给浏览器自己处理，
 * 这个脚本只负责浏览器管不了的那部分：和宿主 App 通信。
 *
 * 约定：
 * - 所有消息都 post 到 parent，targetOrigin 用 '*'（iframe 是不透明源，没有具体 origin）
 * - 脚本可能被重复加载（用户刷新、页面互相跳转），所以第一行就做幂等
 * - 不要依赖任何构建工具：这是 public/ 下的静态文件，原样拷进 APK
 */
(function () {
  'use strict';

  if (window.__YIYAN_WORK_HOST__) return;
  window.__YIYAN_WORK_HOST__ = 1;

  function post(payload) {
    try {
      parent.postMessage(payload, '*');
    } catch (e) {
      /* 宿主不在（单独打开这个页面）就安静失败 */
    }
  }

  /** 当前页的相对路径：/__work__/<作品>/<rel> → <rel> */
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
        href: location.href,
      },
    });
  }

  // 先报一次「我开始加载了」，宿主可以据此显示进度
  announce(false);
  if (document.readyState === 'complete') {
    announce(true);
  } else {
    window.addEventListener('load', function () { announce(true); }, { once: true });
  }

  // 单页应用在作品里自己改 history 时，也要让宿主知道
  window.addEventListener('popstate', function () { announce(true); });
  window.addEventListener('hashchange', function () { announce(true); });
})();
