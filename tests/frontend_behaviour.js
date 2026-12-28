'use strict';
// 前端修過的 bug，逐一釘住：在 Node 裡跑真正的 app.js／safe-events.js（見 fake_page.js）。
// 由 tests/test_frontend_behaviour.py 執行，CI 因此會跑到。也可直接 node tests/frontend_behaviour.js。
// 註解裡的八碼是當初的修正 commit。
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, settle, read } = require('./fake_page.js');

// 可重現的亂數（性質測試用）
function rng(seed) { let s = seed; return () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }; }
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const jwt = (secondsLeft) => 'h.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsLeft })).toString('base64url') + '.s';

// 開好的 App：routes 是 {路徑前綴: 回應}；沒列到的一律回空陣列。最長的前綴優先。
async function open(routes = {}, me = {}) {
  const page = loadApp((path, opts, n) => {
    const hit = Object.keys(routes).filter((k) => path.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (hit === undefined) return { body: [] };
    const r = routes[hit];
    return typeof r === 'function' ? r(path, opts, n) : { body: r };
  });
  await settle();
  page.toasts = [];
  page.run('toast = (m) => { globalThis.__toasts.push(String(m)); }; globalThis.__toasts = [];');
  Object.defineProperty(page, 'toasts', { get: () => page.run('__toasts') });
  if (me) page.run(`currentUser = ${JSON.stringify({ id: 'me', username: 'me', role: 'writer', ...me })}`);
  page.requests.length = 0; page.timers.length = 0; page.errors.length = 0;
  return page;
}
const paths = (p) => p.requests.map((r) => `${r.method} ${r.path}`);
const down = () => { throw new TypeError('Failed to fetch'); };
const at = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86400000).toISOString();

// ── 連線與登入 ─────────────────────────────────────────────

test('冷啟動斷線會重試：斷 0 到 4 次都救得回來，第 5 次才放棄（c8f6f41）', async () => {
  for (let k = 0; k <= 5; k += 1) {
    let n = 0;
    const p = await open({ '/x': () => (n++ < k ? down() : { body: 'ok' }) });
    if (k < 5) assert.equal(await p.run("api('/x')"), 'ok', `斷 ${k} 次`);
    else await assert.rejects(p.run("api('/x')"));
    assert.equal(n, Math.min(k + 1, 5));
  }
});

test('掛住不回的連線也等得過冷啟動：總預算至少 60 秒（ae3fe95）', async () => {
  const p = await open({ '/x': () => 'hang' });
  await assert.rejects(p.run("api('/x', { background: true })"));
  const budget = p.timers.reduce((a, b) => a + b, 0);
  assert.ok(budget >= 60000 && budget <= 180000, `總預算 ${budget}ms`);
  assert.ok(p.timers[0] <= 5000, '第一次嘗試要很快放棄，否則啟動會卡住');
});

test('有內容的請求（上傳大圖）不設逾時', async () => {
  let signal = 'unset';
  const p = await open({ '/up': (_, o) => { signal = o.signal; return { body: 1 }; } });
  await p.run("api('/up', { method: 'POST', body: '{}' })");
  assert.equal(signal, undefined);
});

test('背景輪詢永遠不亮「喚醒中」，前景慢了才亮，結束一定收掉（45c24b7）', async () => {
  for (const bg of [true, false]) {
    let n = 0, shown = false;
    const p = await open({ '/x': () => (n++ < 2 ? down() : { body: 1 }) });
    const list = p.el('waking-overlay').classList, orig = list.toggle;
    list.toggle = (c, on) => { shown ||= !!on; return orig(c, on); };
    await p.run(`api('/x', { background: ${bg} })`);
    assert.equal(shown, !bg);
    assert.equal(list.contains('show'), false);
  }
});

test('密碼打錯會看到後端的訊息，不是被默默登出（3299b17）', async () => {
  const p = await open({ '/auth/signin': () => ({ status: 401, body: { detail: '用戶名或密碼錯誤' } }) });
  p.run("token = 't'");
  await assert.rejects(p.run("api('/auth/signin', { method: 'POST', body: '{}' })"), /用戶名或密碼錯誤/);
  assert.equal(p.run('token'), 't');
});

test('背景請求的 401 不登出，前景的才會（55a10f6）', async () => {
  for (const bg of [true, false]) {
    const p = await open({ '/x': () => ({ status: 401, body: {} }), '/auth/refresh': () => ({ status: 401, body: {} }) });
    p.run("token = 't'; localStorage.setItem('pd_refresh', 'r')");
    assert.equal(await p.run(`api('/x', { background: ${bg} })`), null);
    assert.equal(p.run('token'), bg ? 't' : null);
  }
});

test('通行證剩不到兩分鐘就先換新，還早就不動（7d5691b）', async () => {
  const r = rng(1);
  for (let i = 0; i < 40; i += 1) {
    let left = Math.floor(r() * 3600) - 600;
    if (Math.abs(left - 120) < 3) left += 10;   // 邊界上差個一秒不算數
    const fresh = jwt(3600);
    const p = await open({ '/x': { ok: 1 }, '/auth/refresh': { access_token: fresh, refresh_token: 'r2' } });
    p.run(`token = '${jwt(left)}'; localStorage.setItem('pd_refresh', 'r')`);
    await p.run("api('/x')");
    assert.equal(paths(p)[0], left < 120 ? 'POST /auth/refresh' : 'GET /x', `剩 ${left} 秒`);
    if (left < 120) assert.equal(p.requests[1].headers.Authorization, 'Bearer ' + fresh);
  }
});

test('同時發出十個請求也只換一次通行證', async () => {
  const p = await open({ '/x': { ok: 1 }, '/auth/refresh': { access_token: jwt(3600), refresh_token: 'r2' } });
  p.run(`token = '${jwt(10)}'; localStorage.setItem('pd_refresh', 'r')`);
  await p.run("Promise.all(Array.from({ length: 10 }, () => api('/x')))");
  assert.equal(paths(p).filter((x) => x.includes('refresh')).length, 1);
});

test('別的分頁先換過通行證：改用它剛存的那張，不登出（55a10f6）', async () => {
  const p = await open({
    '/x': { ok: 1 },
    '/auth/refresh': (_, o) => {
      if (JSON.parse(o.body).refresh_token === 'old') { p.store.set('pd_refresh', 'new'); return { status: 401, body: {} }; }
      return { body: { access_token: jwt(3600), refresh_token: 'newer' } };
    },
  });
  p.run(`token = '${jwt(10)}'; localStorage.setItem('pd_refresh', 'old')`);
  await p.run("api('/x')");
  assert.equal(p.store.get('pd_refresh'), 'newer');
  assert.ok(p.run('token'));
});

test('錯誤訊息一定讀得懂：字串、陣列、物件、空的、不是 JSON（7de40d1）', async () => {
  const cases = [['名額已滿', /^名額已滿$/], [[{ msg: '太長' }, { msg: '太短' }], /^太長；太短$/], [[{}], /輸入格式有誤/],
    [{ msg: '不行' }, /^不行$/], [{ code: 7 }, /7/], [undefined, /HTTP 5\d\d/], ['', /HTTP 5\d\d/]];
  for (const status of [500, 502, 503]) for (const [detail, want] of cases) {
    const p = await open({ '/x': () => ({ status, body: { detail } }) });
    await assert.rejects(p.run("api('/x')"), (e) => want.test(e.message) && !/\[object/.test(e.message));
  }
  const p = await open({ '/x': () => ({ status: 503 }) });
  await assert.rejects(p.run("api('/x')"), /HTTP 503/);
});

test('開機時伺服器還沒醒：再試一次，不把人登出（c8f6f41）', async () => {
  let calls = 0;
  const p = await open({ '/auth/me': () => { calls += 1; return calls <= 5 ? down() : { status: 401, body: {} }; }, '/auth/refresh': down }, null);
  p.run("token = 't'");
  await p.run('initApp()');
  assert.equal(p.run('token'), 't');
  await settle();
  assert.ok(calls > 5, '沒有自己再試一次');
});

test('註冊與登入的錯誤同時出現在提示列，並把游標帶到那一欄（750b9ef）', async () => {
  const p = await open();
  let focused = false; p.el('inv-name').focus = () => { focused = true; };
  p.run("shakeMsg('入學全名不能有空格', 'inv-name')");
  assert.deepEqual([...p.toasts], ['入學全名不能有空格']);
  assert.ok(focused);
});

// ── 宣告式按鈕 ─────────────────────────────────────────────

test('畫面上每一顆按鈕按下去都真的有動作（7d11576、035f757、e06461d 同類）', async () => {
  const p = await open();
  const source = read('index.html') + read('app.js');
  const allowed = [...read('safe-events.js').split(']);')[0].matchAll(/'([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]);
  p.run(`globalThis.__calls = []; for (const f of ${JSON.stringify(allowed)}) globalThis[f] = (...a) => { __calls.push([f, a]); };`);
  const seen = new Set();
  for (const [, type, raw] of source.matchAll(/data-on(click|change|input|pointerdown|touchstart)="([^"]*)"/g)) {
    const code = raw.replace(/\$\{[^}]*\}/g, '1');   // 樣板的插值以 1 代入
    if (code === '1' || seen.has(type + code)) continue;
    seen.add(type + code);
    p.errors.length = 0; p.run('__calls.length = 0');
    p.click(code, { type, attr: 'data-on' + type, value: 'v', checked: true });
    assert.deepEqual(p.errors.map((e) => String(e[1] && e[1].message)), [], `這顆會被擋下來：${raw}`);
    const names = [...code.matchAll(/(?:^|;)\s*([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]);
    assert.deepEqual([...p.run('__calls.map((c) => c[0])')], names, raw);
  }
  assert.ok(seen.size > 150, `只找到 ${seen.size} 顆`);
});

test('白名單裡的每個名字都真的有這支函式', async () => {
  const p = await open();
  const allowed = [...read('safe-events.js').split(']);')[0].matchAll(/'([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]);
  assert.deepEqual(allowed.filter((f) => f !== 'use strict' && p.run(`typeof ${f}`) !== 'function'), []);
});

test('按鈕參數的解析：文字、數字、否定勾選；白名單外一律擋下', async () => {
  const p = await open();
  p.run('globalThis.__got = []; globalThis.copyText = (...a) => { __got.push(a); }; globalThis.evil = () => { __got.push("evil"); };');
  const r = rng(2), alphabet = ["'", '"', '\\', ',', ';', '(', ')', 'a', '貓', ' '];
  for (let i = 0; i < 400; i += 1) {
    const text = Array.from({ length: Math.floor(r() * 8) }, () => pick(r, alphabet)).join('');
    p.run('__got.length = 0');
    p.click(`copyText('${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}', ${i})`);
    // 雙引號前的反斜線是唯一會被改寫的組合，前端跳脫時不會產生
    if (/\\"/.test(text)) continue;
    assert.deepEqual(JSON.parse(p.run('JSON.stringify(__got)')), [[text, i]], JSON.stringify(text));
  }
  for (const on of [true, false]) {
    p.run('__got.length = 0'); p.click('copyText(this.checked, !this.checked)', { checked: on });
    assert.deepEqual(JSON.parse(p.run('JSON.stringify(__got)')), [[on, !on]]);
  }
  for (const bad of ['evil()', 'copyText(evil)', 'copyText(document.cookie)', 'copyText(!token)', 'window.evil()', 'eval("evil()")', 'evil', 'copyText(evil())']) {
    p.run('__got.length = 0'); p.errors.length = 0; p.click(bad);
    assert.equal(p.run('__got.length'), 0, bad); assert.equal(p.errors.length, 1, bad);
  }
});

test('「陳列在留影走廊」開關：勾選送出不隱藏，取消送出隱藏（7d11576）', async () => {
  for (const shown of [true, false]) {
    const p = await open({}, { role: 'admin' });
    p.run("editWork = { id: 'n1', kind: 'image' }");
    p.click('setOffWall(!this.checked)', { type: 'change', attr: 'data-onchange', checked: shown });
    await settle();
    const req = p.requests.find((x) => x.method !== 'GET');
    assert.ok(req && req.path.includes('n1'), '什麼都沒送出');
    assert.equal(JSON.parse(req.body).off_wall, !shown);
  }
});

// ── 文字處理 ───────────────────────────────────────────────

test('跳脫後的文字放不出標籤，也跳不出屬性', async () => {
  const p = await open(), r = rng(3), chars = ['<', '>', '&', '"', "'", '`', 'a', '/', '=', ' ', '魔'];
  for (let i = 0; i < 500; i += 1) {
    const s = Array.from({ length: Math.floor(r() * 12) }, () => pick(r, chars)).join('');
    const out = p.run(`escapeHtml(${JSON.stringify(s)})`);
    assert.doesNotMatch(out, /[<>"']/);
    const back = out.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
    assert.equal(back, s);
  }
  assert.equal(p.run('escapeHtml(null) + escapeHtml(undefined) + escapeHtml(0)'), '0');
});

test('同一張照片不管版本戳與副檔名都是同一把鑰匙；不同照片不會撞', async () => {
  const p = await open(), r = rng(4);
  for (let i = 0; i < 200; i += 1) {
    const base = `https://x/${pick(r, ['a', 'b', '貓'])}/${Math.floor(r() * 1e6)}`;
    const k = (u) => p.run(`photoKey(${JSON.stringify(u)})`);
    const keys = ['.jpg', '.JPEG', '.webp', '.png', '.jpg?v=3', '.webp#x'].map((e) => k(base + e));
    assert.equal(new Set(keys).size, 1);
    assert.notEqual(k(base + '.jpg'), k(base + '9.jpg'));
  }
});

test('頭像只接受裁切器產出的那種圖片資料', async () => {
  const p = await open();
  const f = (v) => p.run(`safeAvatarDataUrl(${JSON.stringify(v)})`);
  assert.ok(f('data:image/png;base64,AAAA'));
  for (const bad of ['https://x/a.png', 'data:image/svg+xml;base64,AAAA', "data:image/png;base64,AA');x:url('", 'data:text/html;base64,AAAA', '', null, 5]) assert.equal(f(bad), '');
});

test('繁簡轉換：保護詞不動、可以重複轉、英數標點原樣', async () => {
  const p = await open();
  const sc = (s) => p.run(`tcToSc(${JSON.stringify(s)})`), tc = (s) => p.run(`scToTc(${JSON.stringify(s)})`);
  assert.equal(sc('乾坤大挪移，乾杯'), '乾坤大挪移，干杯');
  assert.equal(tc('头发里的公里'), '頭髮裡的公里');
  const words = ['魔藥', '頭髮', '圖書館', 'Hello, 123', '\n\n　', '學院', '乾隆'];
  const r = rng(5);
  for (let i = 0; i < 100; i += 1) {
    const s = Array.from({ length: 6 }, () => pick(r, words)).join('');
    assert.equal(sc(sc(s)), sc(s)); assert.equal(sc(s).length, s.length);
  }
  assert.equal(tc('abc 123 <b>'), 'abc 123 <b>');
});

test('「今天／昨天」看日曆日，不是滿 24 小時（881873f）', async () => {
  const p = await open(), r = rng(6);
  for (let i = 0; i < 200; i += 1) {
    const days = Math.floor(r() * 400), now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, Math.floor(r() * 24), Math.floor(r() * 60));
    assert.equal(p.run(`_daysSince(${JSON.stringify(d.toISOString())})`), days);
  }
  assert.equal(p.run('_daysSince(null)'), null); assert.equal(p.run("_daysSince('亂寫')"), null);
});

// ── 首頁封面 ───────────────────────────────────────────────

const heroImage = (p) => p.el('greeting-hero').style.backgroundImage || '';
test('封面圖載入失敗就換下一張，不留空白（048ba50）；橫幅畫作不塞直式版面（9df4433）', async () => {
  const p = await open();
  p.images = []; p.run('renderGreeting()');
  assert.ok(p.images.length);
  let tries = 0;
  while (p.images.length && tries < 40) {   // 全部失敗：每一張都試過，而且不重複
    tries += 1; const im = p.images[p.images.length - 1]; const before = p.images.length; im.onerror();
    if (p.images.length === before) break;
  }
  const srcs = p.images.map((x) => x.src);
  assert.equal(new Set(srcs).size, srcs.length); assert.ok(srcs.length >= 3, `只試了 ${srcs.length} 張`);

  p.images = []; p.run('renderGreeting()');
  const wide = p.images[0]; wide.naturalWidth = 2000; wide.naturalHeight = 1000; wide.onload();
  assert.equal(p.images.length, 2, '橫幅圖被塞進直式版面');
  assert.ok(!heroImage(p).includes(wide.src));
  const tall = p.images[1]; tall.naturalWidth = 1000; tall.naturalHeight = 2000; tall.onload();
  assert.ok(heroImage(p).includes(tall.src));
});

test('桌機只用桌機尺寸的封面（a51cd3b）', async () => {
  const p = await open();
  p.run('matchMedia = () => ({ matches: true })');
  const desktop = new Set(p.run('CHARS.flatMap((c) => coverSetOf(c, true))'));
  for (let i = 0; i < 30; i += 1) { p.images = []; p.run('renderGreeting()'); assert.ok(desktop.has(p.images[0].src), p.images[0].src); }
});

test('沒標角色的上架畫作也會輪到；被使用者隱藏的不會（b3f9dbc）', async () => {
  const p = await open();
  // 三個時段各放一張，測試才不看現在幾點；亂數固定取池子最後一張（畫作排在官方封面後面）
  p.run("_homeGalleryCovers = ['am', 'pm', 'night'].map((slot) => ({ image_url: `https://x/art_${slot}.webp?v=1`, slot, characters: [] })); Math.random = () => 0.999999;");
  const seen = () => { p.images = []; p.run('renderGreeting()'); return p.images[0].src; };
  assert.match(seen(), /art_/);
  p.run("currentUser.home_chars = _homeGalleryCovers.map((g) => photoKey(g.image_url)).join(',')");
  assert.doesNotMatch(seen(), /art_/);
});

test('隱藏一張封面只動那一張，手機與桌機不互相牽連（7e9a44a）', async () => {
  for (const mode of ['m', 'd']) {
    let sent; const p = await open({ '/auth/me/home-chars': (_, o) => { sent = JSON.parse(o.body).chars; return { body: { home_chars: '' } }; } });
    const want = p.run(`photoKey(coverSetOf(CHARS[0], ${mode === 'd'})[2])`);
    await p.run(`toggleCoverPhoto(CHARS[0].name, 2, document.createElement('b'), '${mode}')`);
    assert.deepEqual(sent, [want]);
  }
});

test('官方封面資料是空的也看得出正在輪播：按開關是下架（b3f9dbc）', async () => {
  const p = await open({}, { role: 'admin' });
  const url = p.run("CHARS.flatMap((c) => coverSetOf(c, false)).find((u) => coverSlotForUrl(u))");
  assert.ok(url);
  p.run(`_galleryItems = [{ id: 'g1', image_url: ${JSON.stringify(url)}, image_slot: null }]; toggleCoverPool('g1')`);
  await settle();
  assert.equal(JSON.parse(p.requests[0].body).slot, 'none');
});

// ── 閱讀器 ────────────────────────────────────────────────

function reader(p) {   // 給閱讀器內容區一個會記住子元素的 querySelector
  const kids = {}; const rc = p.el('reader-content');
  rc.querySelector = (sel) => (sel === '.rc-body' ? (kids[sel] ||= p.run('document.createElement("div")')) : null);
  return () => rc.querySelector('.rc-body');
}
test('小說內文照作者打的原樣：空行、縮排、標籤都是純文字（feb916e）', async () => {
  const text = '第一段\n\n\n　　縮排　 <b>不是標籤</b>\n';
  const p = await open({ '/chapters/c1': { content: text } }); const body = reader(p);
  p.run("currentNovelId = 'n1'; currentNovelKind = 'novel'; currentChapters = [{ id: 'c1', chapter_num: 1 }]");
  await p.run('loadChapter(0)');
  assert.equal(body().textContent, text); assert.equal(body().style.whiteSpace, 'pre-wrap'); assert.equal(body().innerHTML, '');
});

test('羊皮紙的讚數與內文同時抓；讚數抓不到，內文照樣出來', async () => {
  const p = await open({ '/chapters/c1': { content: '樓主：貼文' }, '/novels/n1/likes': down }); const body = reader(p);
  p.run("currentNovelId = 'n1'; currentNovelKind = 'forum'; currentChapters = [{ id: 'c1', chapter_num: 1 }]");
  const done = p.run('loadChapter(0)');
  assert.deepEqual(paths(p).sort(), ['GET /chapters/c1', 'GET /novels/n1/likes']);   // 還沒等到任何回應就兩個都送出了
  await done;
  assert.match(body().innerHTML, /貼文/); assert.equal(p.run('JSON.stringify(forumLikes)'), '{"counts":{},"mine":[]}');
});

test('從「繼續閱讀」進去也有浮水印與防複製，上下篇也會出現（afb6abc、46aaa8d）', async () => {
  const p = await open({ '/chapters/novel/n1': [{ id: 'c1', chapter_num: 1 }], '/chapters/c1': { content: 'x' } }); reader(p);
  p.run("globalThis.__log = []; applyMqjGuard = (on) => { __log.push('guard:' + on); }; updateSeriesNav = () => { __log.push('nav'); };");
  p.store.set('pd_last_read', JSON.stringify({ novelId: 'n1', category: '迷情劑', chapterIdx: 0, chapterId: 'c1' }));
  await p.run('resumeReading()'); await settle();
  assert.deepEqual([...p.run('__log')], ['guard:true', 'nav']);
});

test('舊文首圖沒存署名時，用牆上畫作的作者補上（67ced8f）；圖已切走就不改（b3f9dbc）', async () => {
  const p = await open();
  p.run("currentNovelId = 'n1'; novels = [{ id: 'n1', author: '文手' }]; _galleryItems = [{ id: 'g1', title: '月夜', author: '畫師', image_url: 'https://x/a.webp' }]; globalThis.im = document.createElement('img'); globalThis.by = document.createElement('div');");
  p.run("im.src = 'https://x/other.webp'"); await p.run("_linkHeaderArtwork(im, by, 'https://x/a.webp', null)");
  assert.equal(p.run('by.textContent'), '');
  p.run("im.src = 'https://x/a.webp'"); await p.run("_linkHeaderArtwork(im, by, 'https://x/a.webp', null)");
  assert.match(p.run('by.textContent'), /文／文手　圖／畫師/); assert.match(p.run('by.innerHTML'), /月夜/);
});

// ── 編輯與作品管理 ─────────────────────────────────────────

test('內文沒載入成功就不准存檔；載入成功才寫入（7e9a44a）', async () => {
  for (const mode of ['ok', 'down', 'empty']) {
    const p = await open({
      '/chapters/novel/n1': () => (mode === 'empty' ? { body: [] } : { body: [{ id: 'c1', chapter_num: 1 }] }),
      '/chapters/c1': () => (mode === 'down' ? { status: 500, body: {} } : { body: { content: '原文' } }),
    });
    p.run("window._adminNovels = [{ id: 'n1', title: '書', kind: 'novel' }]");
    await p.run("openEditWork('n1')");
    p.requests.length = 0; p.el('editwork-content').value = '作者重打的一整篇';
    await p.run('saveEditWork()');
    const writes = p.requests.filter((r) => r.method !== 'GET').map((r) => r.path);
    if (mode === 'ok') assert.ok(writes.some((x) => x.startsWith('/chapters/c1')), '該寫的沒寫');
    else { assert.deepEqual(writes, [], mode); assert.match(p.toasts.at(-1), /不會儲存/); }
  }
});

test('編輯視窗的發佈日是台灣的那一天（健檢 #3）', async () => {
  const r = rng(7), p = await open();
  for (let i = 0; i < 60; i += 1) {
    const iso = new Date(Date.UTC(2026, Math.floor(r() * 12), 1 + Math.floor(r() * 28), Math.floor(r() * 24), Math.floor(r() * 60))).toISOString();
    p.run(`window._adminNovels = [{ id: 'g', title: 't', kind: 'image', created_at: '${iso}' }]`);
    await p.run("openEditWork('g')");
    const taipei = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date(iso));
    assert.equal(p.el('editwork-date').value, taipei, iso);
  }
});

test('改完畫作，留影走廊立刻跟著變（6f37640）', async () => {
  const p = await open();
  p.run("_galleryItems = [{ id: 'g1', title: '舊', author: '舊' }]; editWork = { id: 'g1', kind: 'image', imageFrame: 'ebony' }");
  p.el('editwork-title').value = '新名'; p.el('editwork-author').value = '新署名';
  await p.run('saveEditWork()');
  assert.deepEqual(JSON.parse(p.run('JSON.stringify([_galleryItems[0].title, _galleryItems[0].author])')), ['新名', '新署名']);
});

test('畫作與羊皮紙不會被上一次的故事類型污染（6ecad62）', async () => {
  for (const kind of ['novel', 'image', 'forum']) {
    const p = await open(); let body;
    p.run(`window._adminNovels = [{ id: 'n1', kind: '${kind}' }]; openEditClass('n1')`);
    p.el('editclass-category').value = '迷情劑';   // 上一篇小說留下的殘值
    p.run('loadAdminNovelList = () => {}; loadNovels = () => {}'); await p.run('saveEditClass()');
    body = JSON.parse(p.requests.find((r) => r.method === 'PATCH').body);
    assert.equal(body.category, kind === 'novel' ? '迷情劑' : undefined);
    assert.equal(p.el('editclass-cat-group').style.display, kind === 'novel' ? '' : 'none');
  }
});

test('作品管理：任何組合的作品都畫得出來，一篇不漏（f59ce51）', async () => {
  const r = rng(8), p = await open({}, { role: 'super_admin' });
  for (let round = 0; round < 60; round += 1) {
    const list = Array.from({ length: Math.floor(r() * 8) }, (_, i) => ({
      id: `w${i}`, title: pick(r, ['甲', null]), kind: pick(r, ['novel', 'forum', 'image', undefined]), series: pick(r, [null, null, 'S', 'T']),
      series_shared: pick(r, [true, false, null]), status: pick(r, ['approved', 'pending', 'rejected', null]), created_by: pick(r, ['me', 'x', null]),
      author: pick(r, ['a', null]), characters: pick(r, [null, [], ['zy']]), owners: pick(r, [null, ['me']]), image_url: pick(r, [null, 'https://x/a.webp']),
      created_at: pick(r, [null, at(1), at(-3)]), locked: pick(r, [true, null]), category: pick(r, [null, '迷情劑']),
    }));
    p.run(`window._adminNovels = ${JSON.stringify(list)}; _expandedSeries.clear(); renderAdminNovels();`);
    const html = p.el('admin-novel-list').innerHTML;
    if (!list.length) { assert.match(html, /尚無作品/); continue; }
    list.filter((w) => !w.series).forEach((w) => assert.ok(html.includes(w.id), `漏了 ${JSON.stringify(w)}`));
    if (list.some((w) => w.series)) assert.match(html, /toggleSeries|系列/);
  }
});

test('代看成員作品走 owner= 端點，排程與退回的稿才看得到（9ea501d）', async () => {
  const p = await open({}, { role: 'admin' });
  p.run("adminNovelScope = { id: 'u 1', name: '某人' }"); await p.run('loadAdminNovelList()');
  assert.ok(paths(p).includes('GET /novels/?owner=u%201'), String(paths(p)));
});

// ── 讀取失敗不能長得像「沒有資料」 ─────────────────────────

test('審核頁：哪一區讀取失敗就說哪一區，另一區照常（14b970b）', async () => {
  const user = { id: 'u1', username: 'amy', mqj_access: 'pending' }, work = { id: 'n1', title: '待審稿', kind: 'novel' };
  for (const [nov, usr] of [[1, 1], [0, 1], [1, 0], [0, 0]]) {
    const p = await open({
      '/novels/pending': () => (nov ? { body: [work] } : { status: 500, body: { detail: '壞了' } }),
      '/permissions/users': () => (usr ? { body: [user] } : { status: 500, body: { detail: '壞了' } }),
    }, { role: 'admin' });
    await p.run('loadReviewList()');
    const html = p.el('admin-review-list').innerHTML;
    assert.equal((html.match(/讀取失敗/g) || []).length, 2 - nov - usr);
    assert.equal(html.includes('待審稿'), !!nov); assert.equal(html.includes('amy'), !!usr);
    assert.doesNotMatch(html, /目前沒有待審核/);
  }
});

test('連按通過：晚到的舊清單不能蓋掉新的（14b970b）', async () => {
  const waiting = [];
  const p = await open({ '/novels/pending': () => new Promise((ok) => waiting.push(ok)) }, { role: 'admin' });
  const a = p.run('loadReviewList()'), b = p.run('loadReviewList()'); await settle();
  waiting[1]({ body: [{ id: 'n2', title: '新清單' }] }); await b;
  waiting[0]({ body: [{ id: 'n1', title: '舊清單' }] }); await a;
  const html = p.el('admin-review-list').innerHTML;
  assert.match(html, /新清單/); assert.doesNotMatch(html, /舊清單/);
});

test('授權信箱讀取失敗會說明，而且下次會重抓（fabf1ff）', async () => {
  let ok = false;
  const p = await open({ '/authorizations/mine': () => (ok ? { body: { sent: [], received: [] } } : { status: 500, body: { detail: '壞了' } }) });
  await p.run("renderAuthMailbox('box')");
  assert.match(p.el('box').innerHTML, /讀取失敗：壞了/); assert.doesNotMatch(p.el('box').innerHTML, /目前沒有信件/);
  ok = true; p.requests.length = 0;
  assert.equal((await p.run('loadMyAuths()')).error, undefined); assert.equal(p.requests.length, 1);
});

test('寄給自己的練習信只出現一次（b3f9dbc）', async () => {
  const self = { id: 's1', requester: 'me', recipient: 'me', direction: 'use_image', status: 'approved' };
  const p = await open({ '/authorizations/mine': { sent: [self, { ...self, id: 's2', recipient: 'x' }], received: [self] } });
  await p.run("renderAuthMailbox('box')");
  assert.equal((p.el('box').innerHTML.match(/'s1'/g) || []).length, 1); assert.ok(p.el('box').innerHTML.includes("'s2'"));
});

test('常見問題讀取失敗或找不到時不開空白編輯窗（296ff5f）', async () => {
  for (const [route, opens] of [[() => ({ status: 500, body: {} }), 0], [{ }, 0], [[{ id: 'f1', question: 'Q', answer: 'A' }], 1]]) {
    const p = await open({ '/feedback/faqs': typeof route === 'function' ? route : () => ({ body: Array.isArray(route) ? route : [] }) }, { role: 'admin' });
    p.run('globalThis.__open = []; _openFaqEditor = (...a) => { __open.push(a); };'); await p.run("editFaq('f1')");
    assert.equal(p.run('__open.length'), opens); if (!opens) assert.equal(p.toasts.length, 1);
  }
});

test('書架上的羊皮紙載入失敗，點重試真的會重載（7e9a44a）', async () => {
  for (const fav of [false, true]) {
    let ok = false, calls = 0;
    const p = await open({ [fav ? '/novels/my-liked' : '/novels/?kind=forum']: () => { calls += 1; return ok ? { body: [] } : { status: 500, body: {} }; } });
    p.run(`globalThis.g = document.createElement('div'); renderShelfForum(g, ${fav})`); await settle();
    assert.match(p.run('g.innerHTML'), /點此重試/);
    ok = true; p.run(`renderShelfForum(g, ${fav})`); await settle();
    assert.equal(calls, 2);
  }
});

// ── 迷情劑申請 ─────────────────────────────────────────────

test('先立案再送證明：證明上傳失敗，申請仍在（ca7c37e）', async () => {
  for (const [state, proofOk] of [['none', true], ['none', false], ['pending', true], ['pending', false]]) {
    const p = await open({ '/permissions/me/request-mqj': { mqj_access: 'pending' }, '/permissions/me/mqj-proof': () => (proofOk ? { body: {} } : { status: 500, body: { detail: '太大' } }) }, { mqj_access: state });
    p.run("_mqjProofData = 'data:image/png;base64,AAAA'; renderShelf = () => {}"); await p.run('requestMqj()');
    assert.deepEqual(paths(p), [...(state === 'pending' ? [] : ['POST /permissions/me/request-mqj']), 'POST /permissions/me/mqj-proof']);
    assert.equal(p.run('currentUser.mqj_access'), 'pending');
    assert.equal(!!p.run('currentUser.mqj_proof_at'), proofOk); assert.equal(!!p.run('_mqjProofData'), !proofOk);
    assert.match(p.toasts.at(-1), proofOk ? /已收到/ : /申請已送出.*太大/);
  }
  const p = await open({}, { mqj_access: 'rejected' }); await p.run('requestMqj()');
  assert.deepEqual(paths(p), [], '沒帶證明也送出去了');
});

test('權限更新時，證明狀態一起更新（1ec580b）', async () => {
  const p = await open({ '/auth/me': { mqj_access: 'rejected', mqj_proof_at: null } }, { mqj_access: 'pending', mqj_proof_at: at(1) });
  p.run('renderShelf = () => {}'); await p.run('refreshMqjStatus()');
  assert.equal(p.run('currentUser.mqj_proof_at'), null);
});

// ── 授權信 ────────────────────────────────────────────────

test('能不能再寄一封：婉拒、待回覆、已同意不行；收回與放棄可以（0ff2d0c）', async () => {
  for (const direction of ['use_image', 'derive_art']) for (const status of ['pending', 'approved', 'declined', 'revoked', 'cancelled']) for (const same of [true, false]) {
    const target = same ? 't' : 'other';
    const p = await open({ '/authorizations/mine': { sent: [{ id: 'a', direction, status, artwork_id: target, work_id: target }], received: [] }, '/authorizations/eligible-works': [{ id: 'w', title: '文', status: 'approved' }] });
    await p.run(`openAuthRequest('${direction}', 't', '題', '人')`);
    const blocked = same && !['revoked', 'cancelled'].includes(status);
    assert.equal(p.el('auth-request-modal').classList.contains('open'), !blocked, `${direction} ${status} ${same}`);
    assert.equal(p.toasts.length, blocked ? 1 : 0);
  }
});

test('獻圖：同一篇可收多張，只濾掉已有信的那幾張（d32665e）', async () => {
  const arts = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ id, title: id, status: 'approved' })).concat([{ id: 'a6', status: 'pending' }, { id: 'a7', status: 'approved', locked: true }]);
  const p = await open({ '/novels/?mine=true&kind=image': arts, '/authorizations/mine': {
    sent: [{ direction: 'offer_image', work_id: 't', artwork_id: 'a1', status: 'approved' }, { direction: 'offer_image', work_id: 't', artwork_id: 'a2', status: 'revoked' }, { direction: 'offer_image', work_id: 'z', artwork_id: 'a3', status: 'approved' }],
    received: [{ direction: 'use_image', work_id: 't', artwork_id: 'a4', status: 'pending' }, { direction: 'use_image', work_id: 't', artwork_id: 'a5', status: 'declined' }] } });
  await p.run("openAuthRequest('offer_image', 't', '題', '人')");
  assert.deepEqual([...p.el('auth-req-work').innerHTML.matchAll(/value="(\w+)"/g)].map((m) => m[1]), ['a2', 'a3', 'a5']);
});

test('「源自」下拉：一篇只列一次，優先還沒掛畫的那封（d32665e）', async () => {
  const s = (id, work_id, artwork_id, status = 'approved') => ({ id, work_id, artwork_id, status, direction: 'derive_art', work_title: work_id });
  const p = await open({ '/authorizations/mine': { sent: [s('1', 'w1', 'x'), s('2', 'w1', null), s('3', 'w2', 'y'), s('4', 'w3', null, 'pending')], received: [] } });
  await p.run('renderImageSourceRow()');
  assert.deepEqual([...p.el('new-image-source').innerHTML.matchAll(/value="(\d+)"/g)].map((m) => m[1]), ['2', '3']);
});

test('補掛來歷不蓋掉既有的「授權予」（7de40d1）', async () => {
  const p = await open({ '/authorizations/a1/attach': { work_id: 'w1', work_title: '文' } });
  p.run("confirm = () => true; renderGdAuth = () => {}; _galleryDetailItem = { id: 'g', auth_links: [{ kind: 'granted', work_id: 'w1' }] }");
  await p.run("attachDeriveArt('a1')");
  assert.equal(p.run('_galleryDetailItem.auth_links.map((l) => l.kind).join()'), 'granted');
  p.run("_galleryDetailItem = { id: 'g', auth_links: [{ kind: 'granted', work_id: 'w9' }] }"); await p.run("attachDeriveArt('a1')");
  assert.equal(p.run('_galleryDetailItem.auth_links.map((l) => l.kind).join()'), 'granted,source');
});

// ── 貓頭鷹通知 ─────────────────────────────────────────────

async function owl(auths = {}, extra = {}, me = {}) {
  const p = await open({ '/authorizations/mine': { sent: [], received: [], ...auths }, ...extra }, me);
  await p.run('renderFavUpdates()');
  p.items = JSON.parse(p.run('JSON.stringify(_owlItems)')).filter((i) => i.kind !== 'letter');
  return p;
}
const letter = (o) => ({ id: 'a', requester: 'x', recipient: 'me', requester_name: '小石', artwork_title: '月夜', work_title: '長信', created_at: at(1), ...o });

test('授權被收回的通知標題說「收回」（2f6a1a9）；自己寄給自己的不通知（b3f9dbc）', async () => {
  const sent = (o) => letter({ requester: 'me', recipient: 'x', decided_at: at(0), direction: 'use_image', ...o });
  const p = await owl({ sent: [sent({ id: '1', status: 'revoked' }), sent({ id: '2', status: 'approved' }), sent({ id: '3', status: 'approved', recipient: 'me' })] });
  const by = Object.fromEntries(p.items.map((i) => [i.id, i]));
  assert.match(by['1'].title, /收回/); assert.match(by['2'].title, /回音/); assert.equal(by['3'], undefined);
  assert.match(by['2'].sub, /獲授權畫作/);   // 談成不等於掛上，要指路（c386ce3）
});

test('同意別人獻的圖之後，提醒去把圖掛上（c386ce3）', async () => {
  const p = await owl({ received: [letter({ direction: 'offer_image', status: 'approved', decided_at: at(0) })] });
  assert.equal(p.items.length, 1); assert.match(p.items[0].title, /可以掛上你的文章/);
});

test('收到的信與自己的信，通知說的是同一件事', async () => {
  for (const [direction, want] of [['use_image', /^.* 想借《.*》作文首圖$/], ['offer_image', /^.* 想為《.*》獻上一幅畫$/], ['derive_art', /^.* 想為《.*》作畫$/]]) {
    const p = await owl({ received: [letter({ direction, status: 'pending' })] });
    assert.match(p.items[0].sub, want);
  }
  for (const [status, want] of [['approved', /^已同意/], ['declined', /^已婉拒/], ['revoked', /^對方已收回授權/], ['cancelled', /^你已放棄這份授權/]]) {
    const p = await owl({ sent: [letter({ requester: 'me', recipient: 'x', direction: 'use_image', status, decided_at: at(0) })] });
    assert.match(p.items[0].sub, want);
  }
});

test('畫作刊出的通知打開畫廊，不是空白的閱讀器（f557fc5）', async () => {
  for (const kind of ['image', 'novel']) for (const onWall of [true, false]) {
    const p = await owl({}, { '/novels/gallery': onWall ? [{ id: 'n1' }] : [], '/novels/': [{ id: 'n1', kind, title: 't', status: 'approved', owners: ['me'], approved_at: at(0) }] });
    p.run('globalThis.__o = []; openNovel = () => { __o.push("reader"); }; openGalleryItem = () => { __o.push("gallery"); };');
    const i = JSON.parse(p.run('JSON.stringify(_owlItems.map((x) => x.kind))')).indexOf('pub');
    await p.run(`owlOpenIdx(${i})`);
    assert.deepEqual([...p.run('__o')], kind === 'novel' ? ['reader'] : onWall ? ['gallery'] : []);
    if (kind === 'image' && !onWall) assert.equal(p.toasts.length, 1);
  }
});

test('主編來信：看過任何一版導覽的人都會跳，只有全新讀者與作家先讓給導覽（f766fc7）', async () => {
  for (const role of ['reader', 'writer', 'admin', 'super_admin']) for (const tour of [true, false]) for (const seen of [true, false]) {
    const p = await open({}, { role });
    p.run(`globalThis.__n = 0; openEditorLetter = () => { __n += 1; }; editorLetterSeen = () => ${seen}; tourSeenAnyForRole = () => ${tour}; maybeShowEditorLetter();`);
    assert.equal(p.run('__n'), !seen && (tour || role.includes('admin')) ? 1 : 0, `${role} ${tour} ${seen}`);
  }
});

// ── 其他 ──────────────────────────────────────────────────

test('一般的「更新」不清快取也不註銷離線程式（367ea5a）；只有強制刷新才會', async () => {
  const p = await open();
  p.run("globalThis.__k = []; globalThis.caches = { keys: async () => ['c'], delete: async () => { __k.push('delete'); } }; const reg = { update: async () => { __k.push('update'); }, unregister: async () => { __k.push('unregister'); } }; navigator.serviceWorker = { getRegistration: async () => reg, getRegistrations: async () => [reg] };");
  await p.run('updateToLatest()');
  assert.deepEqual([...p.run('__k')], ['update']); assert.ok(p.reloaded);
});

test('關掉全螢幕看圖會清掉拖曳殘留（9df4433）', async () => {
  const p = await open();
  p.run('_zf.drag = true; closeGalleryFull()');
  assert.equal(p.run('_zf.drag'), false); assert.equal(p.el('gallery-full').style.display, 'none');
});

test('關掉魔法字體真的會換字體，重開後記得', async () => {
  const p = await open();
  const plain = () => p.run("document.documentElement.classList.contains('plain-font')");
  assert.equal(plain(), false);
  p.run('toggleFont()'); assert.equal(plain(), true); assert.equal(p.run("localStorage.getItem('pd_magic_font')"), 'off');
  p.run('toggleFont()'); assert.equal(plain(), false); assert.equal(p.run("localStorage.getItem('pd_magic_font')"), 'on');
});
