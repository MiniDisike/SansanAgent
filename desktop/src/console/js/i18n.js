'use strict';

/*
 * 中英双语（默认英文，可切回中文）。
 *
 * 设计：源码与字典 key 一律保持简体中文，英文只在「渲染之后」覆盖到 DOM 上。
 *  - 好处：几千处调用点一行都不用改；后端吐到界面的中文（toast / 错误 / 日志）走同一条路；
 *  - 回到中文：直接把翻译前的原文还回去（WeakMap 存原文），不需要刷新页面；
 *  - 覆盖判定：只要文本里还有中文，就继续查字典；查不到的留在 pending() 里供测试断言「翻干净了」。
 *
 * 字典：window.SANSAN_I18N_EN（见 js/i18n-en.js），中文原文 -> 英文。
 */
(function () {
  const LS_KEY = 'sansan-ui-lang';
  // 元素上需要跟着翻的属性（提示、占位、无障碍标签）
  const ATTRS = ['title', 'placeholder', 'aria-label', 'data-tip', 'alt', 'label'];
  const HAN = /[一-龥「」『』（）【】《》]/;

  let lang = 'zh';
  try {
    const q = /[?&]lang=(en|zh)\b/.exec(String(location.search || ''));
    lang = (q && q[1]) || localStorage.getItem(LS_KEY) || 'zh';
  } catch (_) {
    lang = 'zh';
  }
  if (lang !== 'en' && lang !== 'zh') lang = 'zh';

  const DICT = window.SANSAN_I18N_EN || {};
  // 正则交替是「最左优先」，必须长 key 在前，否则长句会被短 key 截断
  let KEYS = [];
  let RX = null;
  function ensureRegex() {
    if (RX || !KEYS.length) return RX;
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      RX = new RegExp(KEYS.map(esc).join('|'), 'g');
    } catch (_) {
      RX = null;
    }
    return RX;
  }
  function rebuildKeys() {
    KEYS = Object.keys(DICT).sort((a, b) => b.length - a.length);
    RX = null;
  }
  rebuildKeys();

  // 翻译前原文：回切中文时原样还回去
  const ORIG_TEXT = new WeakMap();
  const ORIG_ATTR = new WeakMap();

  function tr(text) {
    if (lang === 'zh') return text;
    if (typeof text !== 'string' || !text || !HAN.test(text)) return text;
    const rx = ensureRegex();
    if (!rx) return text;
    rx.lastIndex = 0;
    try {
      // 注意：译文可能是空串（单位词兜底），必须用 hasOwnProperty 判断，不能用 || 回退
      return text.replace(rx, (m) => (Object.prototype.hasOwnProperty.call(DICT, m) ? DICT[m] : m));
    } catch (_) {
      return text;
    }
  }

  function translateText(node) {
    const v = node.nodeValue;
    if (!v || !HAN.test(v)) return false;
    const out = tr(v);
    if (out === v) return false;
    if (!ORIG_TEXT.has(node)) ORIG_TEXT.set(node, v);
    node.nodeValue = out;
    return true;
  }

  function translateEl(el) {
    let changed = false;
    for (const name of ATTRS) {
      if (!el.hasAttribute || !el.hasAttribute(name)) continue;
      const v = el.getAttribute(name);
      if (!v || !HAN.test(v)) continue;
      const out = tr(v);
      if (out === v) continue;
      let store = ORIG_ATTR.get(el);
      if (!store) {
        store = {};
        ORIG_ATTR.set(el, store);
      }
      if (!(name in store)) store[name] = v;
      el.setAttribute(name, out);
      changed = true;
    }
    return changed;
  }

  function eachNode(root, fn) {
    if (!root) return;
    const doc = root.ownerDocument || document;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n = walker.nextNode();
    while (n) {
      const next = walker.nextSibling();
      fn(n);
      n = next || walker.nextNode();
    }
  }

  /** 翻译 root 子树，返回改动条数 */
  function translateRoot(root) {
    if (lang === 'zh' || !root) return 0;
    let changed = 0;
    eachNode(root, (n) => {
      if (translateText(n)) changed += 1;
    });
    if (root.querySelectorAll) {
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i += 1) if (translateEl(all[i])) changed += 1;
      if (root.nodeType === 1 && translateEl(root)) changed += 1;
    }
    return changed;
  }

  /** 回切中文：把翻过的文本与属性还原 */
  function restoreRoot(root) {
    if (!root) return 0;
    let changed = 0;
    eachNode(root, (n) => {
      if (!ORIG_TEXT.has(n)) return;
      const orig = ORIG_TEXT.get(n);
      if (n.nodeValue !== orig) {
        n.nodeValue = orig;
        changed += 1;
      }
      ORIG_TEXT.delete(n);
    });
    if (root.querySelectorAll) {
      const all = root.querySelectorAll('*');
      const visit = (el) => {
        const store = ORIG_ATTR.get(el);
        if (!store) return;
        for (const name of Object.keys(store)) {
          if (el.getAttribute(name) !== store[name]) {
            el.setAttribute(name, store[name]);
            changed += 1;
          }
        }
        ORIG_ATTR.delete(el);
      };
      for (let i = 0; i < all.length; i += 1) visit(all[i]);
      if (root.nodeType === 1) visit(root);
    }
    return changed;
  }

  /** 还没翻干净的中文（测试用：英文模式下应为 0）；有意保留的专有名词除外 */
  const KEEP_RE = /Sansan雇员\d*|九月项目团/g;
  function pending(root) {
    const out = [];
    const scope = root || document.body;
    if (!scope) return out;
    eachNode(scope, (n) => {
      const v = n.nodeValue;
      if (!v) return;
      const rest = v.replace(KEEP_RE, '');
      if (/[一-龥]/.test(rest)) {
        const p = n.parentElement;
        const where = p ? `${p.tagName.toLowerCase()}${p.className ? '.' + String(p.className).split(/\s+/)[0] : ''}` : '?';
        out.push(rest.trim().slice(0, 80) + ' @' + where);
      }
    });
    if (scope.querySelectorAll) {
      for (const el of scope.querySelectorAll('*')) {
        for (const name of ATTRS) {
          if (el.hasAttribute && el.hasAttribute(name)) {
            const v = el.getAttribute(name);
            const rest = String(v || '').replace(KEEP_RE, '');
            if (v && /[一-龥]/.test(rest)) out.push('@' + name + ':' + rest.trim().slice(0, 60));
          }
        }
      }
    }
    return out;
  }

  /** 翻译样式表里的 content 文案（DOM 扫不到 CSS 生成的内容） */
  function translateSheets() {
    if (lang === 'zh') return;
    let sheets;
    try {
      sheets = document.styleSheets;
    } catch (_) {
      return;
    }
    for (let i = 0; i < sheets.length; i += 1) {
      let rules;
      try {
        rules = sheets[i].cssRules;
      } catch (_) {
        continue; // 跨源样式表读不到
      }
      if (!rules) continue;
      for (let j = 0; j < rules.length; j += 1) {
        const rule = rules[j];
        if (!rule.style) continue;
        const content = rule.style.getPropertyValue('content');
        if (!content || !HAN.test(content)) continue;
        // content 的值形如 "中文"（含引号），按内层文本查字典
        const inner = content.replace(/^['"]|['"]$/g, '');
        const out = tr(inner);
        if (out === inner) continue;
        rule.style.setProperty('content', '"' + out.replace(/"/g, '\\"') + '"');
      }
    }
  }

  let timer = null;
  function schedule() {
    if (lang === 'zh' || timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        translateRoot(document.body);
        translateSheets();
      } catch (_) {
        /* 单次翻译失败不影响界面 */
      }
    }, 50);
  }

  let observer = null;
  function start() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    translateRoot(document.body);
    translateSheets();
  }

  const api = {
    get lang() {
      return lang;
    },
    get size() {
      return KEYS.length;
    },
    t: tr,
    pending,
    translateRoot,
    restoreRoot,
    setLang(next) {
      const value = next === 'zh' ? 'zh' : 'en';
      if (value === lang) return lang;
      if (value === 'zh') restoreRoot(document.body);
      lang = value;
      try {
        localStorage.setItem(LS_KEY, lang);
      } catch (_) {
        /* 隐私模式下写不进去也不影响本次会话 */
      }
      if (lang === 'en') translateRoot(document.body);
      try {
        if (window.SansanConsole && typeof window.SansanConsole.emit === 'function') window.SansanConsole.emit('lang', lang);
      } catch (_) {
        /* 事件总线尚未就绪 */
      }
      return lang;
    },
    start,
  };

  window.SansanLang = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
