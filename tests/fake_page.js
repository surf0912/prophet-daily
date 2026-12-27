'use strict';
// 在 Node 裡載入真正的前端腳本，配一個極簡的假網頁。只用標準庫。
// 只模擬 app.js 會碰到的那一小塊 DOM：元素記得自己的 innerHTML／textContent／style／class，
// 不解析 HTML、不排版。要看畫面的東西不在這裡測。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

class Element {
  constructor(id) {
    this.id = id || ''; this.innerHTML = ''; this.textContent = ''; this.value = ''; this.src = '';
    this.checked = false; this.disabled = false; this.hidden = false; this.children = []; this.files = [];
    this.dataset = {}; this.attrs = {}; this.on = {};
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    const names = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => names.add(x)), remove: (...c) => c.forEach((x) => names.delete(x)),
      contains: (c) => names.has(c),
      toggle: (c, on) => { const v = on === undefined ? !names.has(c) : !!on; v ? names.add(c) : names.delete(c); return v; },
    };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  removeEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  insertBefore(c) { this.children.push(c); return c; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest(sel) { const m = /^\[([\w-]+)\]$/.exec(sel); return m && m[1] in this.attrs ? this : null; }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  focus() {} blur() {} click() {} remove() {} select() {} scrollTo() {} scrollIntoView() {}
}

// respond(path, opts, n) 決定每個請求的回應：回傳 {status, body}、丟例外（斷線）、或 'hang'（永遠不回）。
function loadApp(respond = () => ({ body: null })) {
  const store = new Map();
  const elements = new Map();
  const page = { requests: [], errors: [], elements, store, timers: [] };
  const el = (id) => { if (!elements.has(id)) elements.set(id, new Element(id)); return elements.get(id); };
  const listeners = {};
  const document = Object.assign(new Element('document'), {
    getElementById: el, createElement: () => new Element(), createElementNS: () => new Element(),
    createTextNode: () => new Element(), documentElement: new Element('html'), body: new Element('body'),
    head: new Element('head'), visibilityState: 'visible', readyState: 'loading', cookie: '',
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  });
  const sandbox = {
    document, Element, console: { ...console, error: (...a) => page.errors.push(a), warn() {}, log() {} },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), clear: () => store.clear() },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/', pathname: '/', search: '', hash: '', protocol: 'http:', reload() { page.reloaded = true; }, replace() {} },
    history: { replaceState() {}, pushState() {}, state: null },
    navigator: { userAgent: 'node', language: 'zh-TW', platform: 'node' },
    screen: { width: 390, height: 844 }, innerWidth: 390, innerHeight: 844, devicePixelRatio: 2,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, scrollTo() {}, addEventListener() {}, removeEventListener() {},
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    Image: class { set src(v) { this._src = v; page.images = [...(page.images || []), this]; } get src() { return this._src; } },
    URL, URLSearchParams, FormData, Blob, File, AbortController, TextEncoder, TextDecoder, crypto, atob, btoa, Intl,
    // 計時器立刻到期（只記下等了多久），重試與退避才不用真的等一分鐘
    setTimeout: (fn, ms) => { page.timers.push(ms || 0); const t = { dead: false }; if (!page.holdTimers || page.holdTimers(ms)) setImmediate(() => { if (!t.dead) fn(); }); return t; },
    clearTimeout: (t) => { if (t) t.dead = true; }, setInterval: () => 0, clearInterval() {},
    fetch: async (url, opts = {}) => {
      const p = url.replace(/^https?:\/\/[^/]+/, '');
      page.requests.push({ path: p, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
      const r = await respond(p, opts, page.requests.length);
      if (r === 'hang') return new Promise((_, no) => opts.signal && opts.signal.addEventListener('abort', () => no(new Error('aborted'))));
      const status = r.status || 200;
      return { status, ok: status < 400, json: async () => { if (r.body === undefined) throw new Error('not json'); return r.body; } };
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of ['zhconv.js', 'app.js', 'safe-events.js']) vm.runInContext(read(f), ctx, { filename: f });
  page.run = (code) => vm.runInContext(code, ctx);
  page.el = el;
  page.click = (code, extra = {}) => {
    const target = Object.assign(new Element(), extra);
    target.setAttribute(extra.attr || 'data-onclick', code);
    const event = { type: extra.type || 'click', target, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    (listeners[event.type] || []).forEach((fn) => fn(event));
    return event;
  };
  return page;
}
const settle = async (n = 30) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

module.exports = { loadApp, settle, read, ROOT };
