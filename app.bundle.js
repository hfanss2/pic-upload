'use strict';

/* GitX Web bundle - generated from web-api.js + i18n.js + app.js */

'use strict';

/* ==========================================================================
   GitX 图床 · Web 端 API 适配层
   --------------------------------------------------------------------------
   原程序的 renderer 通过 window.api 与主进程通信（文件、配置、加密 Token）。
   网页版没有主进程，这里用浏览器能力实现同一套接口：

     · 配置 / Token / 图片列表缓存  ->  localStorage（浏览器本地缓存）
     · GitHub 仓库读写              ->  fetch(api.github.com)
     · 文件选择 / 剪贴板 / 下载      ->  浏览器原生 API

   导出配置会把 GitHub Token 明文一并写入 JSON（桌面版导出的是 DPAPI 密文，
   网页无法解密，所以这里按用户要求导出明文，文件本身请妥善保管）。
   ========================================================================== */
(function () {
  const GH = 'https://api.github.com';
  const KEY_CONFIG = 'gitx.web.config.v1';
  const KEY_CACHE = 'gitx.web.cache.v1';
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
  const PAGE_SIZES = [10, 20, 50];

  const DEFAULT_CONFIG = {
    owner: '', repo: '', branch: 'main', basePath: '',
    cdnTemplate: 'https://gcore.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}',
    copyFormat: 'url', pageSize: 10, renameUpload: true,
    language: 'zh', theme: 'light', lastSyncAt: null, closeBehavior: 'ask',
    token: ''
  };

  /* localStorage 在隐私模式 / 禁用存储时可能抛错，用内存兜底，界面不至于崩 */
  const memoryStore = Object.create(null);

  function lsGet(key) {
    try {
      const v = localStorage.getItem(key);
      return v === null && Object.prototype.hasOwnProperty.call(memoryStore, key)
        ? memoryStore[key] : v;
    } catch (_) {
      return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
    }
  }

  function lsSet(key, value) {
    try { localStorage.setItem(key, value); }
    catch (_) { memoryStore[key] = value; }
  }

  function lsRemove(key) {
    try { localStorage.removeItem(key); } catch (_) {}
    delete memoryStore[key];
  }

  function normalizePageSize(v) {
    const n = Number(v);
    return PAGE_SIZES.indexOf(n) !== -1 ? n : 10;
  }

  function readConfig() {
    let c = {};
    try { c = JSON.parse(lsGet(KEY_CONFIG) || '{}') || {}; } catch (_) { c = {}; }
    return c;
  }

  function writeConfig(c) {
    lsSet(KEY_CONFIG, JSON.stringify(c));
  }

  function publicConfig(c) {
    const s = Object.assign({}, DEFAULT_CONFIG, c || {});
    return {
      owner: String(s.owner || ''),
      repo: String(s.repo || ''),
      branch: String(s.branch || 'main'),
      basePath: String(s.basePath || ''),
      cdnTemplate: String(s.cdnTemplate || DEFAULT_CONFIG.cdnTemplate),
      copyFormat: String(s.copyFormat || 'url'),
      pageSize: normalizePageSize(s.pageSize),
      renameUpload: s.renameUpload !== false,
      language: s.language === 'en' ? 'en' : 'zh',
      theme: s.theme === 'dark' ? 'dark' : 'light',
      lastSyncAt: s.lastSyncAt || null,
      closeBehavior: s.closeBehavior || 'ask',
      hasToken: Boolean(s.token)
    };
  }

  function readCache() {
    let c = {};
    try { c = JSON.parse(lsGet(KEY_CACHE) || '{}') || {}; } catch (_) { c = {}; }
    return c;
  }

  function writeCache(c) {
    lsSet(KEY_CACHE, JSON.stringify({
      images: Array.isArray(c.images) ? c.images : [],
      syncedAt: c.syncedAt || null
    }));
  }

  /* ---------------- GitHub REST ---------------- */

  function encodePath(p) {
    return String(p).split('/').map(encodeURIComponent).join('/');
  }

  function repoBase(c) {
    return '/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.repo);
  }

  async function ghFetch(path, opts) {
    opts = opts || {};
    const cfg = readConfig();
    const headers = Object.assign({
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }, opts.headers || {});

    if (!opts.noAuth && cfg.token && !headers.Authorization) {
      headers.Authorization = 'Bearer ' + cfg.token;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeout || 25000);
    let res;
    try {
      res = await fetch(GH + path, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body || undefined,
        signal: controller.signal,
        cache: 'no-store'
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        throw new Error('请求超时，请确认当前网络可以访问 api.github.com');
      }
      throw new Error('无法连接 GitHub：' + ((err && err.message) || err));
    }
    clearTimeout(timer);

    if (!res.ok) {
      let msg = '';
      try {
        const j = await res.json();
        msg = (j && j.message) || '';
      } catch (_) {}
      if (res.status === 401 && !msg) msg = 'Token 无效或已过期';
      if (res.status === 404 && !msg) msg = '仓库不存在，或 Token 没有访问权限';
      throw new Error('GitHub 返回 ' + res.status + (msg ? '：' + msg : ''));
    }

    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  function buildUrl(path) {
    const c = readConfig();
    const tpl = String(c.cdnTemplate || DEFAULT_CONFIG.cdnTemplate);
    const p = String(path).split('/').map(encodeURIComponent).join('/');
    return tpl
      .replace(/\{owner\}/g, c.owner || '')
      .replace(/\{repo\}/g, c.repo || '')
      .replace(/\{branch\}/g, c.branch || 'main')
      .replace(/\{path\}/g, p);
  }

  /* ---------------- 文件 / 剪贴板辅助 ---------------- */

  function pickFiles(options) {
    options = options || {};
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = options.multiple !== false;
      input.accept = options.accept || 'image/*';
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      document.body.appendChild(input);

      let settled = false;
      const finish = (files) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.remove();
        resolve(files);
      };
      const timer = setTimeout(() => finish([]), 120000);

      input.addEventListener('change', () => finish(Array.from(input.files || [])));
      input.addEventListener('cancel', () => finish([]));
      try { input.click(); }
      catch (_) { finish([]); }
    });
  }

  let pendingClipImage = null;

  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it && String(it.type).indexOf('image/') === 0) {
        const f = it.getAsFile();
        if (f) { pendingClipImage = f; return; }
      }
    }
  });

  async function hasClipboardImage() {
    if (pendingClipImage) return true;
    try {
      if (!navigator.clipboard || !navigator.clipboard.read) return false;
      const items = await navigator.clipboard.read();
      return items.some((it) => (it.types || []).some((t) => String(t).indexOf('image/') === 0));
    } catch (_) {
      return false;
    }
  }

  async function readClipboardImage() {
    if (pendingClipImage) {
      const f = pendingClipImage;
      pendingClipImage = null;
      return f;
    }
    if (!navigator.clipboard || !navigator.clipboard.read) {
      throw new Error('当前浏览器不支持读取剪贴板图片，请用 Ctrl+V 粘贴');
    }
    const items = await navigator.clipboard.read();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const type = (it.types || []).find((t) => String(t).indexOf('image/') === 0);
      if (type) {
        const blob = await it.getType(type);
        const ext = String(type).split('/')[1].split(';')[0].replace('jpeg', 'jpg') || 'png';
        return new File([blob], 'clipboard-' + Date.now() + '.' + ext, { type: type });
      }
    }
    throw new Error('剪贴板中没有图片');
  }

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(String(text));
      return true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.remove();
      return true;
    }
  }

  function openExternal(url) {
    if (!url) return;
    try {
      const a = document.createElement('a');
      a.href = String(url);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (_) {
      window.open(String(url), '_blank', 'noopener,noreferrer');
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const s = String(reader.result || '');
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = () => reject(new Error('读取文件失败：' + (file && file.name || '')));
      reader.readAsDataURL(file);
    });
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
      const r = Math.random() * 16 | 0;
      const v = ch === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  function sanitizeName(name) {
    return String(name || 'image').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  }

  function joinPath(dir, name) {
    const d = String(dir || '').replace(/^\/+|\/+$/g, '');
    return d ? d + '/' + name : name;
  }

  /* ---------------- 图片时间排序 ----------------
     GitHub 的 git/trees 接口不返回文件的提交时间，只能从文件名里提取。
     GitX 常见命名（按可识别强弱）：
       image_1791106409182.jpg          → 13 位毫秒时间戳
       img_1791112436782_xxxxxx.jpg     → 13 位毫秒时间戳
       微信图片_20250322101854.jpg       → 14 位 yyyyMMddHHmmss
       1791106409.png                   → 10 位秒时间戳
       2025-03-22 10.18.54.png          → yyyy-MM-dd 日期
       001.png / 豆包 (1).png           → 无时间戳，记 0
     提取结果写入 ts 字段并持久化；排序时 ts 倒序，相同则按 path 倒序兜底，
     保证无时间戳的旧图也有稳定顺序，不会出现「无序」。 */
  function extractImageTime(img) {
    if (!img) return 0;
    if (typeof img.ts === 'number' && img.ts > 0) return img.ts;
    const s = String(img.name || img.path || '');

    // 最优先：本程序新命名 "<主体>_<毫秒时间戳>.<ext>"，末尾这段就是排序依据，
    // 先取它可避免 UUID 或原文件名里恰好出现的数字串被误当成时间。
    let m = s.match(/_([0-9]{13})\.[^.]+$/);
    if (m) {
      const n = Number(m[1]);
      if (n > 946684800000 && n < 4102444800000) return n;
    }

    // 13 位毫秒时间戳（前后不能紧贴其他数字，避免误吃长编号）
    m = s.match(/(?:^|[^0-9])(1[0-9]{12})(?![0-9])/);
    if (m) {
      const n = Number(m[1]);
      if (n > 946684800000 && n < 4102444800000) return n; // 2000 ~ 2100 年，合理区间
    }

    // 14 位 yyyyMMddHHmmss
    m = s.match(/(?:^|[^0-9])((?:19|20)[0-9]{12})(?![0-9])/);
    if (m) {
      const d = m[1];
      const t = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8),
                        +d.slice(8, 10), +d.slice(10, 12), +d.slice(12, 14)).getTime();
      if (!isNaN(t) && t > 946684800000 && t < 4102444800000) return t;
    }

    // 10 位秒时间戳
    m = s.match(/(?:^|[^0-9])(1[0-9]{9})(?![0-9])/);
    if (m) {
      const n = Number(m[1]) * 1000;
      if (n > 946684800000 && n < 4102444800000) return n;
    }

    // yyyy-MM-dd / yyyy_MM_dd 日期
    m = s.match(/(?:19|20)([0-9]{2})[-_]([0-9]{2})[-_]([0-9]{2})/);
    if (m) {
      const t = new Date(+('20' + m[1]), +m[2] - 1, +m[3]).getTime();
      if (!isNaN(t)) return t;
    }
    return 0;
  }

  function sortImagesDesc(list) {
    if (!Array.isArray(list)) return [];
    // 补齐 ts：旧缓存里的图没有这个字段，写回后后续排序直接复用，不必反复解析文件名
    list.forEach((x) => {
      if (x && !(typeof x.ts === 'number' && x.ts > 0)) x.ts = extractImageTime(x);
    });
    return list.slice().sort((a, b) => {
      const ta = a.ts || 0;
      const tb = b.ts || 0;
      if (tb !== ta) return tb - ta;
      return String(b.path || '').localeCompare(String(a.path || ''));
    });
  }

  /* ---------------- 进度回调 ---------------- */
  const progressListeners = new Set();
  function emitProgress(p) {
    progressListeners.forEach((cb) => { try { cb(p); } catch (_) {} });
  }

  async function uploadOne(file, dir) {
    const cfg = readConfig();
    const original = String(file.name || 'image.png');
    const dot = original.lastIndexOf('.');
    const ext = dot > 0 ? original.slice(dot + 1).toLowerCase() : 'png';
    const stem = dot > 0 ? original.slice(0, dot) : original;
    // 两种命名都在末尾追加毫秒时间戳，供缩略图按时间倒序；UUID 去掉中间的横线
    const stamp = Date.now();
    const core = cfg.renameUpload === false
      ? sanitizeName(stem)
      : uuid().replace(/-/g, '');
    const name = core + '_' + stamp + '.' + ext;
    const path = joinPath(dir, name);
    const content = await fileToBase64(file);
    const endpoint = repoBase(cfg) + '/contents/' + encodePath(path);
    const body = {
      message: 'Upload ' + name + ' via GitX Web',
      content: content,
      branch: cfg.branch || 'main'
    };

    let result;
    try {
      result = await ghFetch(endpoint, { method: 'PUT', body: JSON.stringify(body) });
    } catch (err) {
      /* 保留原文件名时可能撞到同名文件：补 sha 后再试一次 */
      if (String(err.message).indexOf('422') === -1) throw err;
      const existing = await ghFetch(endpoint);
      if (!existing || !existing.sha) throw err;
      body.sha = existing.sha;
      result = await ghFetch(endpoint, { method: 'PUT', body: JSON.stringify(body) });
    }

    return {
      name: name,
      path: path,
      dir: dir,
      url: buildUrl(path),
      size: file.size || 0,
      ext: '.' + ext,
      sha: (result && result.content && result.content.sha) || '',
      // 新上传的图：文件名带时间戳就用它，否则记为上传时刻，保证排在最前
      ts: extractImageTime({ name: name, path: path }) || Date.now()
    };
  }

  async function upload(files, targetDir) {
    if (!Array.isArray(files)) files = [files];
    const cfg = readConfig();
    const dir = String(targetDir || cfg.basePath || '').replace(/^\/+|\/+$/g, '');
    const results = [];
    const errors = [];

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f || typeof f === 'string') {
        errors.push({
          file: String(f || '未知文件'),
          message: '网页版不能读取本地路径，请通过「上传图片」重新选择文件'
        });
        emitProgress({ ok: false, file: String(f || '未知文件') });
        continue;
      }
      try {
        const r = await uploadOne(f, dir);
        results.push(r);
        emitProgress({ ok: true, file: r.name });
      } catch (err) {
        errors.push({ file: f.name || '图片', message: (err && err.message) || '上传失败' });
        emitProgress({ ok: false, file: f.name || '图片' });
      }
    }

    if (results.length) {
      const cache = readCache();
      const old = Array.isArray(cache.images) ? cache.images : [];
      writeCache({
        images: results.concat(old.filter((x) => !results.some((r) => r.path === x.path))),
        syncedAt: cache.syncedAt || null
      });
    }
    return { results: results, errors: errors };
  }

  /* ---------------- 配置导入 / 导出 ---------------- */

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function backupConfig() {
    const c = readConfig();
    const exported = Object.assign(publicConfig(c), { token: String(c.token || '') });
    const payload = {
      _format: 'gh-pic-studio/config',
      _version: 2,
      _exportedAt: new Date().toISOString(),
      _note: 'GitX Web 配置备份：token 为明文 GitHub 访问令牌，请妥善保管，不要分享给他人。',
      config: exported
    };
    download('gitx-web-config-' + stamp() + '.json', JSON.stringify(payload, null, 2));
    return { ok: true };
  }

  async function importConfig() {
    const files = await pickFiles({ multiple: false, accept: '.json,application/json' });
    if (!files.length) return { canceled: true };

    let parsed;
    try {
      parsed = JSON.parse(await files[0].text());
    } catch (_) {
      return { ok: false, error: '文件不是有效的 JSON' };
    }

    const incoming = (parsed && parsed.config) ? parsed.config : parsed;
    if (!incoming || typeof incoming !== 'object') {
      return { ok: false, error: '配置格式不正确' };
    }

    const owner = String(incoming.owner || '').trim();
    const repo = String(incoming.repo || '').trim();
    if (!owner || !repo) {
      return { ok: false, error: '配置缺少 owner / repo 字段' };
    }

    const old = readConfig();
    const next = Object.assign({}, old, {
      owner: owner,
      repo: repo,
      branch: String(incoming.branch || 'main'),
      basePath: String(incoming.basePath || ''),
      cdnTemplate: String(incoming.cdnTemplate || old.cdnTemplate || DEFAULT_CONFIG.cdnTemplate),
      copyFormat: String(incoming.copyFormat || 'url'),
      pageSize: normalizePageSize(incoming.pageSize),
      renameUpload: incoming.renameUpload !== false,
      language: incoming.language === 'en' ? 'en' : 'zh',
      theme: incoming.theme === 'dark' ? 'dark' : 'light',
      lastSyncAt: incoming.lastSyncAt || null,
      closeBehavior: incoming.closeBehavior || 'ask'
    });

    const tok = String(incoming.token || '').trim();
    let tokenOk = Boolean(old.token);
    if (tok) {
      if (/^enc:/i.test(tok)) {
        /* 桌面版 DPAPI 密文在浏览器里解不开，明确告知用户重新填 Token */
        tokenOk = false;
      } else {
        next.token = tok;
        tokenOk = true;
      }
    }

    writeConfig(next);
    return { ok: true, tokenOk: tokenOk };
  }

  /* ---------------- 全屏 / 菜单事件（Web 端空实现） ---------------- */

  const fsListeners = new Set();
  document.addEventListener('fullscreenchange', () => {
    const on = Boolean(document.fullscreenElement);
    fsListeners.forEach((cb) => { try { cb(on); } catch (_) {} });
  });

  function noop() { /* 桌面主进程菜单在网页端不存在 */ }

  /* ==========================================================================
     window.api —— 与桌面 renderer 完全同名的接口
     ========================================================================== */
  window.api = Object.freeze({
    getConfig: async () => publicConfig(readConfig()),

    saveConfig: async (payload) => {
      const old = readConfig();
      const next = Object.assign({}, old, {
        owner: String(payload.owner || ''),
        repo: String(payload.repo || ''),
        branch: String(payload.branch || 'main'),
        basePath: String(payload.basePath || ''),
        cdnTemplate: String(payload.cdnTemplate || DEFAULT_CONFIG.cdnTemplate),
        copyFormat: String(payload.copyFormat || 'url'),
        pageSize: normalizePageSize(payload.pageSize),
        renameUpload: payload.renameUpload !== false,
        language: payload.language === 'en' ? 'en' : 'zh',
        theme: payload.theme === 'dark' ? 'dark' : 'light'
      });
      if (payload.token) next.token = String(payload.token);
      writeConfig(next);
      return publicConfig(next);
    },

    setPrefs: async (prefs) => {
      const c = readConfig();
      if (prefs && prefs.language) c.language = prefs.language === 'en' ? 'en' : 'zh';
      if (prefs && prefs.theme) c.theme = prefs.theme === 'dark' ? 'dark' : 'light';
      writeConfig(c);
      return true;
    },

    verifyConfig: async (input) => {
      const c = readConfig();
      const token = String(input.token || '').trim() || String(c.token || '');
      const headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      const data = await ghFetch(
        '/repos/' + encodeURIComponent(input.owner) + '/' + encodeURIComponent(input.repo),
        { headers: headers, noAuth: true }
      );
      return {
        fullName: (data && data.full_name) || (input.owner + '/' + input.repo),
        isPrivate: Boolean(data && data.private),
        defaultBranch: (data && data.default_branch) || input.branch || 'main',
        sizeKB: (data && data.size) || 0
      };
    },

    checkNetwork: async () => {
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      let online = false;
      let rateLimited = false;
      try {
        const res = await fetch(GH + '/rate_limit', {
          headers: { 'Accept': 'application/vnd.github+json' },
          signal: controller.signal,
          cache: 'no-store'
        });
        online = true;
        rateLimited = res.status === 403 || res.status === 429;
      } catch (_) {
        online = false;
      }
      clearTimeout(timer);
      return { online: online, rateLimited: rateLimited, latency: Date.now() - t0 };
    },

    sync: async () => {
      const c = readConfig();
      if (!c.owner || !c.repo) throw new Error('尚未配置仓库');
      const data = await ghFetch(
        repoBase(c) + '/git/trees/' + encodeURIComponent(c.branch || 'main') + '?recursive=1'
      );
      const tree = (data && Array.isArray(data.tree)) ? data.tree : [];
      let images = tree
        .filter((x) => x && x.type === 'blob' && IMAGE_EXT.test(x.path || ''))
        .map((x) => {
          const p = String(x.path);
          const parts = p.split('/');
          const name = parts.pop();
          return {
            name: name,
            path: p,
            dir: parts.join('/'),
            url: buildUrl(p),
            size: x.size || 0,
            ext: '.' + (name.split('.').pop() || '').toLowerCase(),
            sha: x.sha || '',
            ts: extractImageTime({ name: name, path: p })
          };
        });
      images = sortImagesDesc(images);
      const syncedAt = new Date().toISOString();
      writeCache({ images: images, syncedAt: syncedAt });
      return { images: images, syncedAt: syncedAt, truncated: Boolean(data && data.truncated) };
    },

    getCache: async () => {
      const c = readCache();
      const images = sortImagesDesc(c.images);   // 旧缓存也即时按时间倒序，无需重新同步
      // 把补齐的 ts 持久化，避免每次读取都重新解析文件名
      if (images.some((x) => x && x.ts > 0)) {
        writeCache({ images: images, syncedAt: c.syncedAt || null });
      }
      return { images: images, syncedAt: c.syncedAt || null };
    },

    /* 供渲染层在所有数据入口（加载缓存 / 同步 / 上传 / 切换目录）统一排序 */
    sortImages: sortImagesDesc,

    clearCache: async () => {
      const old = readConfig();
      /* 按界面提示：语言 / 主题 / 每页条数等偏好保留，其余清空 */
      writeConfig(Object.assign({}, DEFAULT_CONFIG, {
        language: old.language || 'zh',
        theme: old.theme || 'light',
        pageSize: normalizePageSize(old.pageSize),
        copyFormat: old.copyFormat || 'url',
        cdnTemplate: old.cdnTemplate || DEFAULT_CONFIG.cdnTemplate,
        renameUpload: old.renameUpload !== false
      }));
      lsRemove(KEY_CACHE);
      return { ok: true };
    },

    backupConfig: backupConfig,
    importConfig: importConfig,

    upload: upload,

    deleteImage: async (path) => {
      const c = readConfig();
      const endpoint = repoBase(c) + '/contents/' + encodePath(path);
      const cache = readCache();
      const list = Array.isArray(cache.images) ? cache.images : [];
      let sha = '';
      const found = list.filter((x) => x.path === path)[0];
      if (found && found.sha) sha = found.sha;
      if (!sha) {
        const info = await ghFetch(endpoint);
        sha = info && info.sha;
      }
      if (!sha) throw new Error('找不到文件 ' + path + ' 的 SHA，无法删除');
      await ghFetch(endpoint, {
        method: 'DELETE',
        body: JSON.stringify({
          message: 'Delete ' + path + ' via GitX Web',
          sha: sha,
          branch: c.branch || 'main'
        })
      });
      writeCache({
        images: list.filter((x) => x.path !== path),
        syncedAt: cache.syncedAt || null
      });
      return { ok: true };
    },

    pickFiles: () => pickFiles({ multiple: true, accept: 'image/*' }),
    getPathForFile: (file) => file,
    hasClipboardImage: hasClipboardImage,
    readClipboardImage: readClipboardImage,
    writeClipboard: writeClipboard,
    openExternal: openExternal,

    appInfo: async () => {
      const cache = readCache();
      let bytes = 0;
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          bytes += (String(k).length + String(localStorage.getItem(k) || '').length) * 2;
        }
      } catch (_) {}
      return {
        version: '2.0 · Web',
        userData: '浏览器本地存储（localStorage）',
        configFile: KEY_CONFIG,
        logFile: '浏览器开发者工具 · Console',
        portable: false,
        web: true,
        storageBytes: bytes,
        imageCount: Array.isArray(cache.images) ? cache.images.length : 0,
        hasToken: Boolean(readConfig().token)
      };
    },

    openDir: noop,

    setFullScreen: async (on) => {
      try {
        if (on) {
          if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
        } else if (document.fullscreenElement) {
          await document.exitFullscreen();
        }
      } catch (_) {}
    },

    onUploadProgress: (cb) => { if (typeof cb === 'function') progressListeners.add(cb); },
    onFullScreenChange: (cb) => { if (typeof cb === 'function') fsListeners.add(cb); },
    onOpenSettings: noop,
    onMenuUpload: noop,
    onMenuSync: noop,
    onAskClose: noop,
    answerClose: noop
  });
})();

'use strict';

/* ==========================================================================
   界面文案表（中 / 英）
   所有渲染层可见字符串都从这里取。新增文案时两边都要加。
   ========================================================================== */

const I18N = {
  zh: {
    'app.title': 'GitX 图床',
    'app.brand': 'GitX 图床',

    'top.sync': '同步',
    'top.syncMobile': '同步仓库',
    'mobile.dirLabel': '目录',
    'top.syncTip': '从 GitHub 拉取最新列表 (F5)',
    'top.settings': '设置',
    'top.settingsTip': '设置 (Ctrl+,)',
    'top.upload': '上传图片',
    'top.uploadTip': '选择图片上传 (Ctrl+U)',
    'top.repoTip': '点击打开仓库',
    'top.repoTipEmpty': '点击配置仓库',
    'top.repoEmpty': '未配置仓库',

    'theme.light': '白天',
    'theme.dark': '夜晚',
    'theme.toggleTip': '切换白天 / 夜晚',
    'lang.toggleTip': '切换中文 / English',

    'search.placeholder': '搜索文件名或目录…',
    'filter.all': '全部',
    'filter.root': '根目录',
    'stat.count': '{n} 张',
    'stat.selected': '已选 {sel} / 共 {total} 张',
    'toolbar.paste': '刷新显示',
    'toolbar.pasteTip': '重新渲染当前页的缩略图片（重新加载图片）',

    'page.prev': '上一页',
    'page.next': '下一页',
    'page.info': '第 {page} / {pages} 页',
    'page.sizeLabel': '每页',
    'page.range': '显示 {from}–{to}，共 {total} 条',
    'page.jumpTip': '跳转到指定页',
    'page.confirmTitle': '确认调大每页数量？',
    'page.confirmBody': '每页 {n} 条会显著增加图片请求量。大流量 / 高并发 / 频繁访问可能导致 CDN 限流，严重时账号被封禁。\n\n确定要继续吗？点「取消」将还原为默认的 10 条。',
    'page.confirmOk': '确定',
    'page.confirmCancel': '取消',
    'page.bigWarn': '每页 {n} 条：流量较大，请注意访问频率',
    'page.size10': '10 条',
    'page.size20': '20 条',
    'page.size50': '50 条',

    'selbar.count': '已选 {n} 张',
    'selbar.none': '未选择',
    'selbar.hint': '勾选图片后可批量操作',
    'selbar.delete': '删除选中',
    'selbar.clear': '取消选择',
    'selbar.selectAll': '全选本页',
    'selbar.allSelected': '已全选本页',
    'toast.pageSizeChanged': '每页已设为 {n} 条',
    'toast.pageSizeReverted': '已取消切换，每页条数保持不变',
    'toast.cacheHit': '这一页已缓存，未重新加载',

    'welcome.h1': '先配置你的图床仓库',
    'welcome.p': '填写 GitHub 仓库地址和访问令牌，图片就会自动上传到仓库，并生成可直接引用的 CDN 链接。',
    'welcome.btn': '开始配置',
    'welcome.hintPre': '还没有 Token？',
    'welcome.hintLink': '点这里生成',
    'welcome.hintPost': '，需要该仓库的',
    'welcome.hintPerm': 'Contents: Read and write',
    'welcome.hintEnd': '权限。',

    'empty.noImages': '仓库里还没有图片',
    'empty.noMatch': '没有匹配的图片',
    'empty.syncFail': '拉取失败',
    'empty.netFail': '网络连接失败',
    'empty.tip': '拖拽图片到这里，或点击右上角「上传图片」',

    'status.ready': '就绪',
    'status.waitConfig': '等待配置仓库',
    'status.uploading': '上传中…',
    'status.uploadDone': '上传完成，成功 {ok} / {total}',
    'status.uploadFail': '上传失败',
    'status.deletedOne': '已删除 1 张图片',
    'status.deleting': '正在删除 {n} 张…',
    'status.deleteDone': '删除完成 {ok} / {total}',
    'status.syncing': '正在从 GitHub 拉取最新列表…',
    'status.syncDone': '同步完成 · {n} 张图片',
    'status.syncFail': '同步失败，当前显示本地缓存',
    'status.checkingNet': '正在检查网络…',
    'status.netOk': '网络正常（{ms}ms），正在同步…',
    'status.netOkToken': '网络正常（{ms}ms），正在用令牌同步…',
    'status.netOffline': '网络不可用，正在显示本地缓存',
    'status.netCheckFail': '网络检测失败，当前显示本地缓存',
    'status.cacheLoaded': '已加载本地缓存 {n} 张',
    'status.lastSync': '上次同步 {time}',
    'status.localCache': '本地缓存',
    'status.connOk': '连接成功 · {name}',
    'status.connFail': '连接测试失败',
    'status.targetDir': '上传目标：{dir}',
    'status.page': '第 {page}/{pages} 页 · 共 {total} 张',
    'status.pageAll': '共 {total} 张',

    'progress.uploading': '正在上传 {total} 个文件…',
    'progress.done': '已上传 {file}',
    'progress.fail': '失败 {file}',
    'progress.count': '{done} / {total}',

    'drop.title': '松开即可上传',

    'card.copy': '复制链接',
    'card.open': '在浏览器打开',
    'card.delete': '从仓库删除',
    'card.pick': '选择',
    'lb.close': '关闭预览（Esc）',
    'lb.prev': '上一张（←）',
    'lb.next': '下一张（→）',
    'lb.copy': '复制链接',
    'lb.open': '打开原图',
    'lb.delete': '删除这张图片',

    'toast.copied': '已复制到剪贴板',
    'toast.copiedUrl': '已复制纯链接',
    'toast.uploading': '正在上传中，请稍候',
    'toast.needConfig': '请先配置仓库',
    'toast.uploadOne': '上传成功，链接已复制',
    'toast.uploadMany': '已上传 {n} 个文件',
    'toast.uploadManyFirst': '已上传 {n} 个文件，首个链接已复制',
    'toast.uploadFail': '失败：{file} — {msg}',
    'toast.uploadFailMore': '失败：{file} — {msg} 等 {n} 个',
    'toast.uploadFailed': '上传失败',
    'toast.deleted': '已删除',
    'toast.deleteFail': '删除失败',
    'toast.deletedN': '已删除 {n} 张',
    'toast.deleteFailedN': '{n} 张删除失败：{msg}',
    'toast.clipEmpty': '剪贴板里没有图片',
    'toast.clipFail': '读取剪贴板失败',
    'toast.truncated': '仓库文件过多，列表可能不完整',
    'toast.syncDone': '同步完成，共 {n} 张图片',
    'toast.syncFail': '同步失败',
    'toast.saved': '设置已保存',
    'toast.savedNoReload': '设置已保存（未改动数据源，列表保持不变）',
    'toast.saveFail': '保存失败',
    'toast.configReadFail': '读取配置失败：{msg}',
    'toast.noPath': '无法读取文件路径',
    'toast.langSwitched': '已切换为中文',
    'toast.langSwitchedEn': 'Switched to English',
    'toast.themeLight': '已切换到白天模式',
    'toast.themeDark': '已切换到夜晚模式',

    'confirm.deleteOne': '确定从仓库删除这张图片吗？\n\n{name}\n{path}\n\n删除后所有引用它的文章都会失效，且无法撤销。',
    'confirm.deleteMany': '确定删除选中的 {n} 张图片吗？\n\n此操作会直接从 GitHub 仓库删除文件，无法撤销。',

    'ctx.copyMd': '复制 Markdown',
    'ctx.copyUrl': '复制纯链接',
    'ctx.copyHtml': '复制 HTML 标签',
    'ctx.copyUbb': '复制 UBB',
    'ctx.copyPlain': '复制链接',
    'ctx.openBrowser': '在浏览器打开',
    'ctx.openGithub': '查看 GitHub 源文件',
    'ctx.delete': '从仓库删除',

    'drawer.title': 'GitX 设置',
    'drawer.close': '关闭',

    'form.repo': '仓库地址',
    'form.repoPh': 'https://github.com/用户名/仓库名 或 用户名/仓库名',
    'form.repoHint': '支持直接粘贴完整网址，会自动解析出用户名和仓库名。',
    'form.branch': '分支',
    'form.basePath': '存放路径',
    'form.basePathPh': '留空则存到仓库根目录',
    'form.basePathHint': '上传时默认存到这里。若在工具条选中了某个目录，则以上选目录为准。',
    'form.token': '访问令牌 (Token)',
    'form.tokenPh': 'ghp_… 或 github_pat_…',
    'form.show': '显示',
    'form.hide': '隐藏',
    'form.tokenSaved': '已保存令牌（留空则沿用）',
    'form.tokenEmpty': '尚未保存令牌',
    'form.tokenHint': '· 仅保存在当前浏览器本地缓存，不会上传到本站服务器；导出配置会包含明文 Token。',
    'form.tokenLink': '去生成',
    'form.cdn': '链接模板',
    'form.cdnHint': '私有仓库无法用 CDN 加速，请改用 Raw 链接。',
    'form.cdnJsdelivr': 'jsDelivr 官方节点',
    'form.cdnRaw': 'GitHub Raw（可能被墙）',
    'form.cdnGithub': 'GitHub 网页直链',
    'form.cdnGcore': 'jsDelivr Gcore 节点（推荐）',
    'form.cdnCustom': '自定义：{url}',
    'form.format': '复制格式',
    'form.formatHint': '点击卡片上的复制按钮时使用的格式。',
    'form.formatMd': 'Markdown 语法：![](链接)',
    'form.formatUrl': '纯链接：https://…',
    'form.formatHtml': 'HTML 标签：<img src>',
    'form.formatUbb': 'UBB 论坛：[img]链接[/img]',
    'form.pageSize': '默认每页数量',
    'form.pageSizeHint': '主界面的分页默认用这个值。每页超过 10 条会增加图床流量，可能触发限流。',
    'form.pageSizeOpt': '{n} 条',
    'form.rename': '上传时重命名',
    'form.renameOn': 'UUID 文件名（默认，推荐）— 无横线、永不重名',
    'form.renameOff': '保留原文件名 — 沿用上传时的名字',
    'form.renameHint': '两种方式都会在文件名末尾自动追加毫秒时间戳（如 _1791106409182），用于按时间倒序排列。',
    'form.language': '界面语言',
    'form.langZh': '中文',
    'form.langEn': 'English',
    'form.theme': '主题',
    'form.themeLight': '白天（白色）',
    'form.themeDark': '夜晚（深色）',
    'form.test': '测试连接',
    'form.testing': '测试中…',
    'form.save': '保存',
    'form.saving': '保存中…',
    'form.cancel': '取消',

    'verify.needRepo': '请填写完整的仓库地址，例如 <b>用户名/仓库名</b>',
    'verify.needToken': '请填写访问令牌',
    'verify.connecting': '正在连接 GitHub…',
    'verify.ok': '连接成功 · <b>{name}</b><br>默认分支 {branch}，{privacy}，约 {size}',
    'verify.private': '私有仓库（无法用 CDN 加速）',
    'verify.public': '公开仓库',
    'verify.fail': '连接失败',
    'verify.badRepo': '仓库地址格式不对，请填写 <b>用户名/仓库名</b> 或完整网址',
    'verify.cdnSwitched': '已切换到非 CDN 链接，国内访问可能较慢。保存后重新同步生效。',

    'about.summary': '关于本软件',
    'about.mode': '运行模式',
    'about.modeValue': '网页版 · 数据只保存在当前浏览器',
    'about.version': '版本',
    'about.dataDir': '存储位置',
    'about.configFile': '配置键名',
    'about.imageCount': '已缓存图片',
    'about.storageSize': '占用空间',
    'about.tokenNote': 'Token 只保存在当前浏览器的本地缓存中，本站服务器不会保存。导出配置时会把 GitHub Token 明文一并写入文件，请不要把导出的文件分享给他人。清除浏览器数据或更换设备后需要重新配置。',
    'about.exportHint': '建议定期导出配置备份；导入时既能识别网页版备份，也能识别桌面版备份。',
    'about.downloadDesktop': '下载 Windows 桌面版',
    'about.downloadDesktopHint': '独立 exe 约 116 MB，下载后双击安装。数据与网页版互不共用。',
    'about.clearCache': '清空缓存',
    'about.clearCacheHint': '清空本地图片缓存、仓库地址与 Token，语言/主题/每页条数等偏好会保留。清空后需重新配置。',
    'about.backupConfig': '导出配置（含 Token）',
    'about.importConfig': '导入配置',
    'about.sign.line1': '仅供学习交流',
    'about.sign.line2': '数据仅存于此浏览器',
    'about.sign.by': 'by ',
    'about.sign.author': '幻凡ss',
    'about.sign.site': 'hfanss.com',

    'confirm.clearCacheTitle': '确定清空缓存吗？',
    'confirm.clearCacheBody': '将删除本地的图片列表缓存，并清空仓库地址与访问令牌。\n\n清空后需要重新填写仓库和令牌才能继续使用，此操作无法撤销。\n\n（界面语言、主题、每页条数等偏好会保留）',
    'confirm.importConfig': '导入配置会覆盖当前的仓库、分支、路径和令牌设置。\n\n确定继续吗？',
    'toast.cacheCleared': '缓存已清空，请重新配置后使用',
    'toast.backupOk': '配置已导出（含 GitHub Token），请妥善保存文件',
    'toast.backupCancel': '已取消导出',
    'toast.backupFail': '导出失败：{msg}',
    'toast.importOk': '配置已导入',
    'toast.importCancel': '已取消导入',
    'toast.importFail': '导入失败：{msg}',
    'toast.importTokenBad': '配置已导入，但未获取到可用的 Token（可能是桌面版加密令牌），请在设置里重新填写',
    'toast.importReload': '正在重新加载…',

    'img.loadFail': '图片加载失败',

    /* ===== 通用弹窗（需求 1） ===== */
    'dlg.ok': '确定',
    'dlg.cancel': '取消',
    'dlg.close': '关闭',

    // 删除单张
    'dlg.delOne.title': '从仓库删除这张图片？',
    'dlg.delOne.sub': '删除后所有引用它的文章都会失效',
    'dlg.delOne.body': '文件将从 GitHub 仓库中永久移除，此操作无法撤销。',
    'dlg.delOne.ok': '删除',

    // 批量删除
    'dlg.delMany.title': '删除选中的 {n} 张图片？',
    'dlg.delMany.sub': '这些文件将从仓库永久移除',
    'dlg.delMany.body': '引用这些图片的文章会全部失效，此操作无法撤销。',
    'dlg.delMany.ok': '全部删除',

    // 每页条数调大
    'dlg.pageSize.title': '确认调大到每页 {n} 条？',
    'dlg.pageSize.sub': '这会显著增加图片请求量',
    'dlg.pageSize.body': '大流量、高并发或频繁访问可能导致 CDN 限流，严重时账号会被封禁。\n\n如果只是偶尔需要看更多，建议配合搜索或目录筛选来缩小范围。',
    'dlg.pageSize.ok': '仍要调大',

    // 清空缓存
    'dlg.clearCache.title': '清空所有缓存？',
    'dlg.clearCache.sub': '清空后需要重新配置才能使用',
    'dlg.clearCache.body': '将删除当前浏览器里的图片列表缓存，并清空仓库地址与 Token。\n\n界面语言、主题、每页条数等偏好会保留，其余需要重新填写才能继续使用。\n\n请谨慎操作：清空浏览器数据同样会移除这些内容，建议先导出配置备份。',
    'dlg.clearCache.ok': '确认清空',
    'dlg.clearCache.remember': '我知道需要重新配置',

    // 导入配置
    'dlg.import.title': '导入配置文件？',
    'dlg.import.sub': '会覆盖当前的仓库、分支、路径和令牌',
    'dlg.import.body': '如果当前配置还有用，建议先「导出配置」再导入。网页版导出的配置包含明文 Token，请勿分享给他人。',
    'dlg.import.ok': '选择文件并导入',

    // 关闭窗口
    'dlg.closeWin.title': '关闭窗口',
    'dlg.closeWin.sub': '要退出程序，还是留在后台继续运行？',
    'dlg.closeWin.body': '留在后台时，可以从任务栏托盘图标重新打开。',
    'dlg.closeWin.tray': '缩小到任务栏',
    'dlg.closeWin.quit': '退出程序',
    'dlg.closeWin.remember': '记住我的选择，下次不再询问'
  },

  en: {
    'app.title': 'GitX Pic',
    'app.brand': 'GitX Pic',

    'top.sync': 'Sync',
    'top.syncMobile': 'Sync repo',
    'mobile.dirLabel': 'Folder',
    'top.syncTip': 'Fetch the latest list from GitHub (F5)',
    'top.settings': 'Settings',
    'top.settingsTip': 'Settings (Ctrl+,)',
    'top.upload': 'Upload',
    'top.uploadTip': 'Choose images to upload (Ctrl+U)',
    'top.repoTip': 'Click to open repository',
    'top.repoTipEmpty': 'Click to configure',
    'top.repoEmpty': 'No repository',

    'theme.light': 'Light',
    'theme.dark': 'Dark',
    'theme.toggleTip': 'Toggle light / dark',
    'lang.toggleTip': 'Switch 中文 / English',

    'search.placeholder': 'Search by file name or folder…',
    'filter.all': 'All',
    'filter.root': 'Root',
    'stat.count': '{n} images',
    'stat.selected': '{sel} selected / {total} total',
    'toolbar.paste': 'Refresh view',
    'toolbar.pasteTip': 'Re-render and reload the thumbnails on this page',

    'page.prev': 'Previous',
    'page.next': 'Next',
    'page.info': 'Page {page} / {pages}',
    'page.sizeLabel': 'Per page',
    'page.range': '{from}–{to} of {total}',
    'page.jumpTip': 'Jump to page',
    'page.confirmTitle': 'Increase the page size?',
    'page.confirmBody': 'Showing {n} per page significantly increases the number of image requests. Heavy traffic, concurrency or frequent access may trigger CDN rate limiting and, in serious cases, account suspension.\n\nContinue anyway? Choosing Cancel keeps the default of 10.',
    'page.confirmOk': 'Continue',
    'page.confirmCancel': 'Cancel',
    'page.bigWarn': '{n} per page: high traffic, mind the access frequency',
    'page.size10': '10',
    'page.size20': '20',
    'page.size50': '50',

    'selbar.count': '{n} selected',
    'selbar.none': 'None selected',
    'selbar.hint': 'Select images to act on them in bulk',
    'selbar.delete': 'Delete',
    'selbar.clear': 'Clear',
    'selbar.selectAll': 'Select all',
    'selbar.allSelected': 'All selected',
    'toast.pageSizeChanged': 'Page size set to {n}',
    'toast.pageSizeReverted': 'Change cancelled, page size unchanged',
    'toast.cacheHit': 'This page was cached, no reload',

    'welcome.h1': 'Set up your repository first',
    'welcome.p': 'Enter your GitHub repository and access token. Images will be uploaded to the repo automatically and a ready-to-use CDN link will be generated.',
    'welcome.btn': 'Start setup',
    'welcome.hintPre': 'No token yet?',
    'welcome.hintLink': 'Create one here',
    'welcome.hintPost': '. It needs',
    'welcome.hintPerm': 'Contents: Read and write',
    'welcome.hintEnd': 'permission on this repository.',

    'empty.noImages': 'No images in this repository yet',
    'empty.noMatch': 'No matching images',
    'empty.syncFail': 'Failed to fetch',
    'empty.netFail': 'Network unavailable',
    'empty.tip': 'Drop images here, or click "Upload" at the top right',

    'status.ready': 'Ready',
    'status.waitConfig': 'Waiting for configuration',
    'status.uploading': 'Uploading…',
    'status.uploadDone': 'Done — {ok} / {total} uploaded',
    'status.uploadFail': 'Upload failed',
    'status.deletedOne': 'Deleted 1 image',
    'status.deleting': 'Deleting {n} images…',
    'status.deleteDone': 'Deleted {ok} / {total}',
    'status.syncing': 'Fetching the latest list from GitHub…',
    'status.syncDone': 'Synced · {n} images',
    'status.syncFail': 'Sync failed, showing local cache',
    'status.checkingNet': 'Checking network…',
    'status.netOk': 'Online ({ms}ms), syncing…',
    'status.netOkToken': 'Online ({ms}ms), syncing with token…',
    'status.netOffline': 'Offline, showing local cache',
    'status.netCheckFail': 'Network check failed, showing local cache',
    'status.cacheLoaded': 'Loaded {n} images from cache',
    'status.lastSync': 'Last sync {time}',
    'status.localCache': 'Local cache',
    'status.connOk': 'Connected · {name}',
    'status.connFail': 'Connection test failed',
    'status.targetDir': 'Upload target: {dir}',
    'status.page': 'Page {page}/{pages} · {total} images',
    'status.pageAll': '{total} images',

    'progress.uploading': 'Uploading {total} file(s)…',
    'progress.done': 'Uploaded {file}',
    'progress.fail': 'Failed {file}',
    'progress.count': '{done} / {total}',

    'drop.title': 'Drop to upload',

    'card.copy': 'Copy link',
    'card.open': 'Open in browser',
    'card.delete': 'Delete from repository',
    'card.pick': 'Select',
    'lb.close': 'Close preview (Esc)',
    'lb.prev': 'Previous (←)',
    'lb.next': 'Next (→)',
    'lb.copy': 'Copy link',
    'lb.open': 'Open original',
    'lb.delete': 'Delete this image',

    'toast.copied': 'Copied to clipboard',
    'toast.copiedUrl': 'Plain link copied',
    'toast.uploading': 'Upload in progress, please wait',
    'toast.needConfig': 'Please configure the repository first',
    'toast.uploadOne': 'Uploaded, link copied',
    'toast.uploadMany': 'Uploaded {n} files',
    'toast.uploadManyFirst': 'Uploaded {n} files, first link copied',
    'toast.uploadFail': 'Failed: {file} — {msg}',
    'toast.uploadFailMore': 'Failed: {file} — {msg} and {n} more',
    'toast.uploadFailed': 'Upload failed',
    'toast.deleted': 'Deleted',
    'toast.deleteFail': 'Delete failed',
    'toast.deletedN': 'Deleted {n} images',
    'toast.deleteFailedN': '{n} failed to delete: {msg}',
    'toast.clipEmpty': 'No image in the clipboard',
    'toast.clipFail': 'Failed to read clipboard',
    'toast.truncated': 'Repository too large, the list may be incomplete',
    'toast.syncDone': 'Synced, {n} images',
    'toast.syncFail': 'Sync failed',
    'toast.saved': 'Settings saved',
    'toast.savedNoReload': 'Settings saved (source unchanged, list kept)',
    'toast.saveFail': 'Failed to save',
    'toast.configReadFail': 'Failed to read settings: {msg}',
    'toast.noPath': 'Cannot read the file path',
    'toast.langSwitched': '已切换为中文',
    'toast.langSwitchedEn': 'Switched to English',
    'toast.themeLight': 'Switched to light mode',
    'toast.themeDark': 'Switched to dark mode',

    'confirm.deleteOne': 'Delete this image from the repository?\n\n{name}\n{path}\n\nEvery article referencing it will break. This cannot be undone.',
    'confirm.deleteMany': 'Delete the {n} selected images?\n\nFiles will be removed from the GitHub repository. This cannot be undone.',

    'ctx.copyMd': 'Copy Markdown',
    'ctx.copyUrl': 'Copy plain link',
    'ctx.copyHtml': 'Copy HTML tag',
    'ctx.copyUbb': 'Copy UBB',
    'ctx.copyPlain': 'Copy link',
    'ctx.openBrowser': 'Open in browser',
    'ctx.openGithub': 'View source on GitHub',
    'ctx.delete': 'Delete from repository',

    'drawer.title': 'GitX Settings',
    'drawer.close': 'Close',

    'form.repo': 'Repository',
    'form.repoPh': 'https://github.com/owner/repo or owner/repo',
    'form.repoHint': 'You can paste the full URL — owner and repo are parsed automatically.',
    'form.branch': 'Branch',
    'form.basePath': 'Upload folder',
    'form.basePathPh': 'Leave empty for repository root',
    'form.basePathHint': 'Default folder for uploads. If a folder is selected in the toolbar, that one wins.',
    'form.token': 'Access token',
    'form.tokenPh': 'ghp_… or github_pat_…',
    'form.show': 'Show',
    'form.hide': 'Hide',
    'form.tokenSaved': 'Token saved (leave empty to keep it)',
    'form.tokenEmpty': 'No token saved yet',
    'form.tokenHint': '· Stored only in this browser\'s local cache, never uploaded to this site; exports include the plain-text token.',
    'form.tokenLink': 'Create one',
    'form.cdn': 'Link template',
    'form.cdnHint': 'Private repositories cannot use a CDN. Switch to a Raw link instead.',
    'form.cdnJsdelivr': 'jsDelivr official node',
    'form.cdnRaw': 'GitHub Raw (may be blocked)',
    'form.cdnGithub': 'GitHub web direct link',
    'form.cdnGcore': 'jsDelivr Gcore node (recommended)',
    'form.cdnCustom': 'Custom: {url}',
    'form.format': 'Copy format',
    'form.formatHint': 'The format used by the copy button on each card.',
    'form.formatMd': 'Markdown: ![](link)',
    'form.formatUrl': 'Plain link: https://…',
    'form.formatHtml': 'HTML tag: <img src>',
    'form.formatUbb': 'UBB forum: [img]link[/img]',
    'form.pageSize': 'Default page size',
    'form.pageSizeHint': 'The main view uses this as its default page size. More than 10 per page increases CDN traffic and may trigger rate limits.',
    'form.pageSizeOpt': '{n} per page',
    'form.rename': 'Rename on upload',
    'form.renameOn': 'UUID name (default, recommended) — no dashes, never collides',
    'form.renameOff': 'Keep original name — use the uploaded file name',
    'form.renameHint': 'Both options append a millisecond timestamp (e.g. _1791106409182) at the end for newest-first sorting.',
    'form.language': 'Language',
    'form.langZh': '中文',
    'form.langEn': 'English',
    'form.theme': 'Theme',
    'form.themeLight': 'Light (white)',
    'form.themeDark': 'Dark',
    'form.test': 'Test connection',
    'form.testing': 'Testing…',
    'form.save': 'Save',
    'form.saving': 'Saving…',
    'form.cancel': 'Cancel',

    'verify.needRepo': 'Please enter the full repository, e.g. <b>owner/repo</b>',
    'verify.needToken': 'Please enter the access token',
    'verify.connecting': 'Connecting to GitHub…',
    'verify.ok': 'Connected · <b>{name}</b><br>Default branch {branch}, {privacy}, about {size}',
    'verify.private': 'private (cannot use a CDN)',
    'verify.public': 'public',
    'verify.fail': 'Connection failed',
    'verify.badRepo': 'Invalid repository format. Use <b>owner/repo</b> or the full URL.',
    'verify.cdnSwitched': 'Switched to a non-CDN link, which may be slow in China. Re-sync after saving.',

    'about.summary': 'About this app',
    'about.mode': 'Mode',
    'about.modeValue': 'Web · data stays in this browser',
    'about.version': 'Version',
    'about.dataDir': 'Storage',
    'about.configFile': 'Config key',
    'about.imageCount': 'Cached images',
    'about.storageSize': 'Used space',
    'about.tokenNote': 'Your token is stored only in this browser\'s local cache; this site never saves it on a server. Exporting the config writes the GitHub token in plain text into the file, so keep that file private. Clearing browser data or switching devices means you will need to configure it again.',
    'about.exportHint': 'Export a backup regularly. Imports accept both web backups and desktop backups.',
    'about.downloadDesktop': 'Download Windows desktop app',
    'about.downloadDesktopHint': 'Standalone exe (~116 MB). Download and double-click to install. Its data is separate from the web version.',
    'about.clearCache': 'Clear cache',
    'about.clearCacheHint': 'Removes the cached image list, repository and token from this browser. Language, theme and page size are kept. You will need to reconfigure afterwards.',
    'about.backupConfig': 'Export config (incl. token)',
    'about.importConfig': 'Import config',
    'about.sign.line1': 'For learning and exchange only',
    'about.sign.line2': 'Data stays in this browser',
    'about.sign.by': 'by ',
    'about.sign.author': '幻凡ss',
    'about.sign.site': 'hfanss.com',

    'confirm.clearCacheTitle': 'Clear all cached data?',
    'confirm.clearCacheBody': 'The local image list cache will be deleted, and the repository address and access token will be cleared.\n\nYou will need to enter the repository and token again before the app can be used. This cannot be undone.\n\n(Interface language, theme and page size preferences are kept.)',
    'confirm.importConfig': 'Importing a config overwrites the current repository, branch, folder and token.\n\nContinue?',
    'toast.cacheCleared': 'Cache cleared. Configure the app again to continue.',
    'toast.backupOk': 'Config exported (with GitHub token) — keep the file safe',
    'toast.backupCancel': 'Export cancelled',
    'toast.backupFail': 'Export failed: {msg}',
    'toast.importOk': 'Config imported',
    'toast.importCancel': 'Import cancelled',
    'toast.importFail': 'Import failed: {msg}',
    'toast.importTokenBad': 'Config imported, but no usable token was found (encrypted desktop token?). Please re-enter it in settings.',
    'toast.importReload': 'Reloading…',

    'img.loadFail': 'Failed to load image',

    /* ===== Modal dialogs ===== */
    'dlg.ok': 'OK',
    'dlg.cancel': 'Cancel',
    'dlg.close': 'Close',

    'dlg.delOne.title': 'Delete this image from the repository?',
    'dlg.delOne.sub': 'Every article referencing it will break',
    'dlg.delOne.body': 'The file will be permanently removed from the GitHub repository. This cannot be undone.',
    'dlg.delOne.ok': 'Delete',

    'dlg.delMany.title': 'Delete the {n} selected images?',
    'dlg.delMany.sub': 'These files will be permanently removed',
    'dlg.delMany.body': 'Every article referencing them will break. This cannot be undone.',
    'dlg.delMany.ok': 'Delete all',

    'dlg.pageSize.title': 'Show {n} images per page?',
    'dlg.pageSize.sub': 'This significantly increases image requests',
    'dlg.pageSize.body': 'Heavy traffic, concurrency or frequent access may trigger CDN rate limiting and, in serious cases, account suspension.\n\nIf you only need to see more occasionally, use search or folder filters to narrow things down instead.',
    'dlg.pageSize.ok': 'Increase anyway',

    'dlg.clearCache.title': 'Clear all cached data?',
    'dlg.clearCache.sub': 'You will need to configure the app again',
    'dlg.clearCache.body': 'The image list cache in this browser will be deleted, along with the repository address and token.\n\nYour language, theme and page size preferences are kept. Everything else must be entered again.\n\nClearing browser data has the same effect, so export a config backup first if you still need it.',
    'dlg.clearCache.ok': 'Clear everything',
    'dlg.clearCache.remember': 'I understand I will need to reconfigure',

    'dlg.import.title': 'Import a configuration file?',
    'dlg.import.sub': 'This overwrites the current repository, branch, folder and token',
    'dlg.import.body': 'If your current configuration is still useful, export it first. Web exports contain the plain-text token — do not share the file.',
    'dlg.import.ok': 'Choose file and import',

    'dlg.closeWin.title': 'Close window',
    'dlg.closeWin.sub': 'Quit the app, or keep running in the background?',
    'dlg.closeWin.body': 'While running in the background, you can reopen it from the tray icon.',
    'dlg.closeWin.tray': 'Minimize to taskbar',
    'dlg.closeWin.quit': 'Quit app',
    'dlg.closeWin.remember': 'Remember my choice, do not ask again'
  }
};

/* 取文案并做占位符替换：t('stat.count', { n: 5 }) */
function t(key, params) {
  const lang = (window.__lang === 'en') ? 'en' : 'zh';
  const dict = I18N[lang] || I18N.zh;
  let s = dict[key] !== undefined ? dict[key] : (I18N.zh[key] !== undefined ? I18N.zh[key] : key);
  if (params) {
    for (const k of Object.keys(params)) {
      s = s.split('{' + k + '}').join(String(params[k]));
    }
  }
  return s;
}

/* 时间格式化也要跟着语言走 */
function fmtTimeI18n(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';

  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const isEn = window.__lang === 'en';

  if (d.toDateString() === now.toDateString()) {
    return isEn
      ? `today ${p(d.getHours())}:${p(d.getMinutes())}`
      : `今天 ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  const diffDay = Math.floor((now - d) / 86400000);
  if (diffDay === 1) {
    return isEn
      ? `yesterday ${p(d.getHours())}:${p(d.getMinutes())}`
      : `昨天 ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  if (diffDay < 7) {
    return isEn ? `${diffDay} days ago` : `${diffDay} 天前`;
  }
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

'use strict';

/* ==========================================================================
   GitX 图床 — 渲染层
   启动流程（用户核心诉求）：
     1. 立刻读本地缓存并渲染   → 打开就有内容，不等网络
     2. 并行检测 GitHub 连通性 → 在线才发起同步
     3. 同步成功 → 增量合并 → 重绘 + 回写缓存
   ========================================================================== */

// 语言状态必须在第一次调用 t() 之前就位
window.__lang = 'zh';

// ---------------------------------------------------------------------------
// 常量
//   注意：必须在 state 之前声明。const 有 TDZ，state 初始化时若引用
//   尚未初始化的 const 会抛 "Cannot access 'X' before initialization"，
//   整个脚本的顶层执行会中断，后续 applyI18n / bootstrap 全部失效。
// ---------------------------------------------------------------------------
const DEFAULT_PAGE_SIZE = 10;      // 分页默认值
const PAGE_SIZE_OPTIONS = [10, 20, 50];
const PAGE_SIZE_RISKY = 10;        // 超过这个值就给限流警告
const MAX_PAGE_CACHE = 24;         // 段落缓存最多保留多少页

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const state = {
  config: null,          // 脱敏后的配置
  images: [],            // 当前展示的全量数据
  view: [],              // 过滤后的数据
  chips: [],             // 目录筛选条目 [{ label, dir }]
  activeDir: '',         // 当前选中的目录（仓库内完整路径，'' = 全部）
  keyword: '',           // 搜索词
  selected: new Set(),   // 选中的 path
  uploading: false,
  syncing: false,
  online: null,          // null=未知 true/false
  pageSize: DEFAULT_PAGE_SIZE,
  page: 1,
  lastSyncAt: null,
  theme: 'light',
  appInfo: null           // 来自主进程的版本 / 目录信息（关于面板用）
};

/* 渲染缓存（需求 4）
   缓存的是【DOM 节点本身】而不是 HTML 字符串 —— 这很关键：
   字符串重建会让 <img> 变成新节点、src 重新赋值，浏览器就把图片再请求一遍。
   复用节点时 img.src 已经有值、也已完成解码，浏览器直接用内存缓存，不再走流量。

   key 里带 dataVersion：图片列表一变（同步 / 上传 / 删除）版本号 +1，
   旧缓存自动失效，不用手动清。 */
const pageCache = new Map();
let dataVersion = 0;

function bumpDataVersion() {
  dataVersion++;
  // 数据一变，旧版本的所有页缓存都成了垃圾（key 里含 dataVersion），直接清掉
  pageCache.clear();
}

// ---------------------------------------------------------------------------
// DOM 引用
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const el = {
  repoChip: $('repoChip'),
  repoText: $('repoText'),
  netDot: $('netDot'),
  netDotMobile: $('netDotMobile'),
  mobileRepoText: $('mobileRepoText'),

  langSwitch: $('langSwitch'),
  themeSwitchMobile: $('themeSwitchMobile'),
  btnTheme: $('btnTheme'),
  btnSync: $('btnSync'),
  btnSettings: $('btnSettings'),
  btnUpload: $('btnUpload'),

  // 移动端专用控件
  topbarMenu: $('topbarMenu'),
  btnMobileMenu: $('btnMobileMenu'),
  btnRefreshTop: $('btnRefreshTop'),
  mobileRepo: $('mobileRepo'),
  dirSelectMobile: $('dirSelectMobile'),

  searchInput: $('searchInput'),
  searchClear: $('searchClear'),
  dirFilter: $('dirFilter'),
  statText: $('statText'),
  btnPaste: $('btnPaste'),

  content: $('content'),
  grid: $('grid'),
  empty: $('empty'),
  emptyText: $('emptyText'),
  welcome: $('welcome'),
  skeleton: $('skeleton'),
  btnWelcomeSettings: $('btnWelcomeSettings'),

  statusLeft: $('statusLeft'),
  statusTarget: $('statusTarget'),
  statusSync: $('statusSync'),
  statusVer: $('statusVer'),

  // 选中操作条
  selBar: $('selBar'),
  selBarCount: $('selBarCount'),
  btnSelAll: $('btnSelAll'),
  btnSelClear: $('btnSelClear'),
  btnSelDelete: $('btnSelDelete'),

  // 分页条
  pager: $('pager'),
  pagerInfo: $('pagerInfo'),
  pagerInfoM: $('pagerInfoM'),
  pagerWarn: $('pagerWarn'),
  btnPrev: $('btnPrevPage'),
  btnNext: $('btnNextPage'),
  pageSizeSwitch: $('pageSizeSwitch'),
  pageSizeSelectMobile: $('pageSizeSelectMobile'),

  progressWrap: $('progressWrap'),
  progressLabel: $('progressLabel'),
  progressCount: $('progressCount'),
  progressFill: $('progressFill'),

  dropMask: $('dropMask'),

  drawer: $('drawer'),
  drawerMask: $('drawerMask'),
  drawerClose: $('drawerClose'),
  inpRepo: $('inpRepo'),
  inpBranch: $('inpBranch'),
  inpToken: $('inpToken'),
  btnToggleToken: $('btnToggleToken'),
  tokenState: $('tokenState'),
  selCdn: $('selCdn'),
  selFormat: $('selFormat'),
  selRename: $('selRename'),
  selLang: $('selLang'),
  selTheme: $('selTheme'),
  verifyBox: $('verifyBox'),
  verifyMark: $('verifyMark'),
  btnVerifyLabel: $('btnVerifyLabel'),
  aboutBox: $('aboutBox'),
  aboutSign: $('aboutSign'),
  aboutDetails: $('aboutDetails'),
  btnVerify: $('btnVerify'),
  btnCancel: $('btnCancel'),
  btnSaveConfig: $('btnSaveConfig'),
  linkToken: $('linkToken'),
  linkToken2: $('linkToken2'),

  ctxMenu: $('ctxMenu'),
  toastStack: $('toastStack'),
  uiDropdown: $('uiDropdown'),

  // 大图预览灯箱
  lightbox: $('lightbox'),
  lbStage: $('lbStage'),
  lbImg: $('lbImg'),
  lbFallback: $('lbFallback'),
  lbClose: $('lbClose'),
  lbPrev: $('lbPrev'),
  lbNext: $('lbNext'),
  lbCopy: $('lbCopy'),
  lbOpen: $('lbOpen'),
  lbDelete: $('lbDelete'),
  lbCounter: $('lbCounter'),

  // 关于里的维护按钮（需求 4）
  btnClearCache: $('btnClearCache'),
  btnBackupConfig: $('btnBackupConfig'),
  btnImportConfig: $('btnImportConfig'),

  // 通用弹窗（需求 1）
  modalMask: $('modalMask'),
  modal: $('modal'),
  modalIcon: $('modalIcon'),
  modalTitle: $('modalTitle'),
  modalSub: $('modalSub'),
  modalBody: $('modalBody'),
  modalCheckWrap: $('modalCheckWrap'),
  modalCheck: $('modalCheck'),
  modalCheckLabel: $('modalCheckLabel'),
  modalCancel: $('modalCancel'),
  modalOk: $('modalOk'),
  modalExtra: $('modalExtra')
};

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtSize(bytes) {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

function debounce(fn, wait) {
  let t = null;
  return function (...args) {
    clearTimeout(t);
    t = setTimeout(() => fn.apply(this, args), wait);
  };
}

/* Toast 提示 */
function toast(message, type = 'info', duration = 2400) {
  const node = document.createElement('div');
  node.className = 'toast' + (type === 'ok' ? ' ok' : type === 'err' ? ' err' : type === 'warn' ? ' warn' : '');
  node.textContent = message;
  el.toastStack.appendChild(node);

  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 160);
  }, duration);
}

/* ==========================================================================
   通用弹窗（需求 1）
   --------------------------------------------------------------------------
   为什么自绘：原生 window.confirm 在 Electron 里是 Chromium 画的，
   配色跟系统走、不跟应用的白天/夜晚主题走，而且它会**阻塞渲染进程** ——
   弹出来的时候整个窗口的动画、滚动全部冻住，很难看。自绘版没有这个问题。

   接口设计成 Promise，调用处就是 `if (await confirmDialog({...}))`，
   跟原来的写法几乎一样，改动面小。

   支持：
     tone      'info' | 'danger' | 'warn'   决定图标颜色和主按钮配色
     title     标题
     sub       副标题（灰色小字，可选）
     body      正文，允许用 \n 换行
     okText / cancelText   按钮文案
     check     { label, default } 勾选框（可选）
   返回：点确定 → { ok:true, checked:boolean }；取消 / Esc / 点遮罩 → { ok:false }
   ========================================================================== */

const MODAL_ICONS = {
  /* 这些是内联 SVG，不依赖任何图标库。stroke 用 currentColor，
     所以颜色完全由 .modal-icon 的 color 决定，换主题自动跟着走。 */
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>',
  danger: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.4L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.4a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  question: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4"/><path d="M12 17h.01"/></svg>'
};

let modalResolve = null;       // 当前等待中的 resolve
let modalPrevFocus = null;     // 打开前的焦点元素，关闭后还回去

function isModalOpen() {
  return Boolean(el.modalMask) && !el.modalMask.hidden;
}

function closeModal(result) {
  if (!isModalOpen()) return;
  const resolve = modalResolve;
  modalResolve = null;

  el.modalMask.classList.add('leaving');
  const done = () => {
    el.modalMask.hidden = true;
    el.modalMask.classList.remove('leaving');
    el.modal.classList.remove('danger', 'warn');
    // 焦点还回原处，键盘用户不会「丢失位置」
    if (modalPrevFocus && document.contains(modalPrevFocus)) {
      try { modalPrevFocus.focus(); } catch (_) {}
    }
    modalPrevFocus = null;
    if (resolve) resolve(result);
  };

  // 动画结束后再真正隐藏；但如果禁用动画（prefers-reduced-motion）也要能收尾。
  // 80ms 对应缩短后的淡出动画，减少「点确定 → 真正执行」之间的等待。
  const ms = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 80;
  if (ms === 0) done();
  else setTimeout(done, ms);
}

/* 打开弹窗。返回 Promise<{ok, checked}> */
function openModal(opts = {}) {
  const {
    tone = 'info',
    title = '',
    sub = '',
    body = '',
    okText = null,
    cancelText = null,
    check = null,
    /* hideCancel: 只有一个按钮（比如纯提示） */
    hideCancel = false,
    /* extra: 三个按钮的场景（关闭询问：收起/退出/取消）。
       点它 resolve 成 { ok:false, extra:true }，调用方自己判断。 */
    extra = null
  } = opts;

  // 同一时刻只允许一个弹窗：如果上一个还开着，先按取消收掉
  if (isModalOpen()) closeModal({ ok: false, checked: false });

  modalPrevFocus = document.activeElement;

  el.modal.classList.toggle('danger', tone === 'danger');
  el.modal.classList.toggle('warn', tone === 'warn');
  el.modalIcon.innerHTML = MODAL_ICONS[tone] || MODAL_ICONS.info;

  el.modalTitle.textContent = title;
  el.modalSub.textContent = sub;
  el.modalSub.hidden = !sub;

  // body 允许内联标记（调用方已经转义过文件名等危险字符）
  el.modalBody.innerHTML = body;
  el.modalBody.hidden = !body;

  if (check) {
    el.modalCheckWrap.hidden = false;
    el.modalCheckLabel.textContent = check.label || '';
    el.modalCheck.checked = Boolean(check.default);

    /* requireCheck: 必须勾上才能点确定。
       用于「清空缓存」这类不可撤销的破坏性操作 —— 按钮一开始就是灰的，
       用户必须读完勾选框文案、主动勾选，误触的概率大幅下降。
       为什么不用「倒计时几秒后才能点」：那种设计用户会条件反射地等，
       反而变成了机械操作，不如让他们读一句话并做出选择。 */
    if (check.require) {
      el.modalOk.disabled = !el.modalCheck.checked;
      el.modalCheck.onchange = () => {
        el.modalOk.disabled = !el.modalCheck.checked;
      };
    } else {
      el.modalOk.disabled = false;
      el.modalCheck.onchange = null;
    }
  } else {
    el.modalCheckWrap.hidden = true;
    el.modalCheck.checked = false;
    el.modalOk.disabled = false;
    el.modalCheck.onchange = null;
  }

  el.modalCancel.hidden = hideCancel;
  el.modalCancel.textContent = cancelText || t('dlg.cancel');
  el.modalOk.textContent = okText || t('dlg.ok');

  if (extra) {
    el.modalExtra.hidden = false;
    el.modalExtra.textContent = extra.label || '';
    el.modalExtra.disabled = false;
  } else {
    el.modalExtra.hidden = true;
  }

  el.modalMask.hidden = false;

  return new Promise((resolve) => {
    modalResolve = resolve;
    // 焦点给主按钮，但用 rAF 等它可见后再 focus，否则无效
    requestAnimationFrame(() => {
      try {
        el.modalOk.focus({ preventScroll: true });
      } catch (_) { /* 焦点失败不影响功能 */ }
    });
  });
}

/* 简化的确认框：返回 boolean */
async function confirmDialog(opts) {
  const r = await openModal(opts);
  return Boolean(r && r.ok);
}

/* --------------------------------------------------------------------------
   主进程发来的「关闭窗口」询问（需求 5）
   --------------------------------------------------------------------------
   三个出口：
     主按钮「退出程序」 → 'quit'
     第三按钮「缩小到任务栏」 → 'tray'
     取消 / Esc / 点遮罩 → 'cancel'（窗口保持原样）

   注意 cancelId 的语义：这里「取消」是真的什么都不做，跟原生框的行为一致。
   超时兜底在主进程那边（5s 没答复按 tray 处理），这里不需要再管。
   -------------------------------------------------------------------------- */
async function onAskClose(payload) {
  const seq = payload && payload.seq;

  const res = await openModal({
    tone: 'question',
    title: t('dlg.closeWin.title'),
    sub: t('dlg.closeWin.sub'),
    body: escapeHtml(t('dlg.closeWin.body')),
    okText: t('dlg.closeWin.quit'),
    cancelText: t('dlg.cancel'),
    extra: { label: t('dlg.closeWin.tray') },
    check: { label: t('dlg.closeWin.remember'), default: false }
  });

  let behavior = 'cancel';
  if (res.ok) behavior = 'quit';
  else if (res.extra) behavior = 'tray';

  try {
    await window.api.answerClose(seq, behavior, Boolean(res.checked));
  } catch (_) { /* 主进程已经超时兜底了，这里失败也无所谓 */ }
}

/* 弹窗的键盘与点击交互 —— 只绑定一次 */
function setupModal() {
  if (!el.modalMask) return;

  el.modalOk.addEventListener('click', () => {
    closeModal({ ok: true, checked: Boolean(el.modalCheck && el.modalCheck.checked) });
  });

  el.modalCancel.addEventListener('click', () => {
    closeModal({ ok: false, checked: Boolean(el.modalCheck && el.modalCheck.checked) });
  });

  /* 第三个按钮（关闭询问里的「收起」）。行为和「确定」一样：
     都算用户做了选择，但语义上不是主操作，所以样式是 ghost。 */
  el.modalExtra.addEventListener('click', () => {
    closeModal({ ok: false, extra: true, checked: Boolean(el.modalCheck && el.modalCheck.checked) });
  });

  /* 点遮罩关闭：但只认「按下和松开都在遮罩上」的情况。
     否则用户在弹窗里按下鼠标、拖到外面松开，会被误判成点遮罩关闭。 */
  let downOnMask = false;
  el.modalMask.addEventListener('mousedown', (e) => {
    downOnMask = e.target === el.modalMask;
  });
  el.modalMask.addEventListener('mouseup', (e) => {
    if (downOnMask && e.target === el.modalMask) closeModal({ ok: false, checked: false });
    downOnMask = false;
  });

  document.addEventListener('keydown', (e) => {
    if (!isModalOpen()) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal({ ok: false, checked: false });
      return;
    }

    if (e.key === 'Enter') {
      /* Enter 确认，但在 textarea 或多行输入里不抢 */
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'TEXTAREA') return;
      e.preventDefault();
      closeModal({ ok: true, checked: Boolean(el.modalCheck && el.modalCheck.checked) });
      return;
    }

    /* Tab 焦点锁在弹窗内 —— 否则键盘用户能 tab 到背后的界面上，
       对着一个被遮罩盖住的页面操作，很迷惑。 */
    if (e.key === 'Tab') {
      const focusables = Array.from(
        el.modal.querySelectorAll('button:not([hidden]):not(:disabled), input, [tabindex]:not([tabindex="-1"])')
      ).filter((n) => n.offsetParent !== null);
      if (focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }, true);
}


/* 底部状态提示
   记录 key + 参数，切换语言时能原样重译一遍，而不是留着一句旧语言 */
let lastStatus = { key: 'status.ready', params: null };

function setStatus(text) {
  lastStatus = { text: String(text == null ? '' : text) };
  el.statusLeft.textContent = lastStatus.text;
}

function setStatusKey(key, params) {
  lastStatus = { key, params: params || null };
  el.statusLeft.textContent = t(key, params);
}

function refreshStatus() {
  if (lastStatus.key) el.statusLeft.textContent = t(lastStatus.key, lastStatus.params);
  else el.statusLeft.textContent = lastStatus.text || '';
}

/* 网络指示灯 */
function setNetDot(status) {
  const cls = 'dot' + (status ? ' ' + status : '');
  el.netDot.className = cls;
  if (el.netDotMobile) el.netDotMobile.className = cls;
}

/* ==========================================================================
   语言 / 主题
   ========================================================================== */

/* 把页面上所有带标记的文案换成当前语言 */
function applyI18n() {
  document.documentElement.lang = window.__lang === 'en' ? 'en' : 'zh-CN';
  document.title = t('app.title');

  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    node.title = t(node.dataset.i18nTitle);
  });

  // 输入框 placeholder（不放 data 属性，避免被 textContent 覆盖）
  el.searchInput.placeholder = t('search.placeholder');
  el.inpRepo.placeholder = t('form.repoPh');
  el.inpToken.placeholder = t('form.tokenPh');

  // 语言分段控件的选中态
  el.langSwitch.querySelectorAll('.seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === window.__lang);
  });

  // 令牌状态文案（是动态拼的，需要重算）
  if (state.config) renderTokenState();
  renderRepoChip();
  renderStatusTarget();

  // 这些是运行时拼出来的文案，applyI18n 管不到，必须手动重绘
  if (el.pager && !el.pager.hidden) renderPager(true);
  if (el.selBar) renderSelBar();

  // 需求 3：文案换完立刻重新锁定按钮宽度。
  //   必须放在最后 —— 前面的 textContent 已经变了，此时量出来的
  //   getComputedStyle 才是当前语言下的真实字体环境。
  lockButtonWidths();
}

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', state.theme);
  if (el.themeSwitchMobile) {
    el.themeSwitchMobile.querySelectorAll('.seg').forEach((b) => {
      b.classList.toggle('active', b.dataset.theme === state.theme);
    });
  }
}

/* 切换语言：写盘 + 重绘全部动态内容 */
async function setLanguage(lang, { persist = true, silent = false } = {}) {
  window.__lang = lang === 'en' ? 'en' : 'zh';
  if (persist) {
    try { await window.api.setPrefs({ language: window.__lang }); } catch (_) {}
  }
  applyI18n();
  rebuildDirs();
  // 数据没变、筛选没变，只是文案变了：保留其他语言的节点缓存，
  // 重建时会把已加载的 src 搬过来，不会重新拉图
  applyFilter({ keepCache: true });
  renderSyncTime();
  refreshStatus();
  renderAbout();
  if (!silent) {
    toast(window.__lang === 'en' ? t('toast.langSwitchedEn') : t('toast.langSwitched'), 'ok', 1500);
  }
}

async function setTheme(theme, { persist = true, silent = false } = {}) {
  applyTheme(theme);
  if (persist) {
    try { await window.api.setPrefs({ theme: state.theme }); } catch (_) {}
  }
  if (!silent) {
    toast(state.theme === 'dark' ? t('toast.themeDark') : t('toast.themeLight'), 'ok', 1400);
  }
}

/* ==========================================================================
   渲染：图片网格
   ========================================================================== */

/* 图片目录相对 basePath 的部分，仅用于卡片上的小字展示。
   例如 basePath=blog、图片在 blog/2024/12/ 下 → 返回 "2024/12" */
function relDirOf(img) {
  const base = ((state.config && state.config.basePath) || '').replace(/^\/+|\/+$/g, '');
  let d = img.dir || '';
  if (!d) return '';
  if (base) {
    if (d === base) return '';
    if (d.startsWith(base + '/')) d = d.slice(base.length + 1);
  }
  return d;
}

function applyFilter({ keepCache = false } = {}) {
  /* 筛选结果变了，灯箱里的索引可能失效，直接关掉避免翻到别的图 */
  if (isLightboxOpen()) closeLightbox();

  const kw = state.keyword.trim().toLowerCase();

  // 按时间倒序：ts 由 web-api 从文件名提取并持久化，切换目录 / 搜索后仍保持同一顺序
  state.view = window.api.sortImages(state.images.filter((img) => {
    if (state.activeDir) {
      const d = img.dir || '';
      // 目录匹配：选中 "images" 时也包含 "images/2024" 下的图
      if (d !== state.activeDir && !d.startsWith(state.activeDir + '/')) return false;
    }
    if (kw) {
      const hay = (img.path + ' ' + (img.name || '')).toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  }));

  // 过滤结果变了 → 分页缓存全部作废。
  // 只有「纯换语言」这种不改变数据与筛选的场景才保留缓存（keepCache），
  // 否则切完语言翻回上一页又要重新拉一遍图。
  if (!keepCache) invalidatePageCache();

  // 页码越界就拉回最后一页
  const info = pageInfo();
  state.page = info.page;

  // 清掉已被过滤掉的选中项
  const visible = new Set(state.view.map((i) => i.path));
  for (const p of Array.from(state.selected)) {
    if (!visible.has(p)) state.selected.delete(p);
  }

  renderGrid();
  renderFilterChips();
  renderStatusTarget();
  updateStat();
}

/* 每页条数只允许 10 / 20 / 50，旧配置里的其他值（比如老的 60）统一收敛到默认 10 */
function normalizePageSize(v) {
  const n = Number(v);
  return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE;
}

/* 分页信息：总条数、总页数、当前页的起止下标 */
function pageInfo() {
  const total = state.view.length;
  const size = state.pageSize;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, state.page), pages);
  const start = (page - 1) * size;
  const end = Math.min(total, start + size);
  return { total, size, pages, page, start, end };
}

/* 缓存 key：数据版本 + 过滤条件 + 每页条数 + 语言 + 页码。
   语言也进 key —— 卡片上有「复制链接」之类的 tooltip，换语言得重建；
   但不同语言的缓存各自保留，来回切两次不用反复重建。 */
function pageCacheKey(page) {
  return [
    dataVersion,
    state.activeDir,
    state.keyword.trim().toLowerCase(),
    state.pageSize,
    window.__lang,
    page
  ].join('\u0000');
}

function invalidatePageCache() {
  pageCache.clear();
}

/* ==========================================================================
   网格自适应尺寸（需求 6）
   --------------------------------------------------------------------------
   需求：每行固定 5 张，并且**10 张（两行）必须始终完整显示**，
   不出现滚动条；窗口怎么变，宽高都跟着变。

   做法：
     列数恒定 5（CSS 已经锁死），所以单张宽度 = (内容区宽 - 4×gap) / 5，
     CSS 用 1fr 自动算掉了。真正需要算的是**高度**：
       可用高 = 内容区高 - 上下 padding
       两行总高 = 2 × 卡片高 + 1 × gap
       卡片高 = (可用高 - gap) / 2
     把卡片高写成 CSS 变量 --card-h，.card-thumb 用固定高度（不用 aspect-ratio），
     卡片高度就严格受控，不会被图片自身比例撑开。

   为什么要用 JS 算而不是纯 CSS：
       CSS 没有「两行平分剩余高度」的表达方式（grid 的 1fr 是分配**容器**
       的高度，但 .content 是滚动容器，高度由内容决定，循环依赖）。
       所以只能测量后写变量。

   什么时候重算：
     · 窗口 resize（用 ResizeObserver 盯 .content，比 window.resize 准，
       因为工具栏/分页条显示隐藏也会改变内容区高度）
     · 分页条显隐（它占 44px）
     · 页面条数变化（10 条是 2 行；20/50 条行数更多，此时允许滚动）
   ========================================================================== */

/* 卡片下方的文字区高度（.card-meta：目录 / 文件名 / 大小 同一行）。
   这个值写死是有意的 —— 它必须和 CSS 里的实际高度一致，
   否则算出来的 thumb 高会偏，10 张图就会差几像素放不下。
   改 .card-meta 的内边距/行高时必须同步改这里。 */
const CARD_META_H = 26;   // 单行：目录 + 文件名 + 大小，需与 CSS .card-meta 高度一致
const CARD_META_H_MOBILE = 34; // 移动端字号更大，单行需要更高

let resizeObserver = null;
let lastCardH = 0;
let lastMetaH = 0;
let gridRecheckTimer = null;

/* 计算并应用卡片高度。
   rows: 当前页实际占几行（1 行时不撑满，避免单张图变得巨大） */
function applyGridMetrics() {
  const box = el.content;
  const grid = el.grid;
  if (!box || !grid || grid.hidden) return;

  const cs = window.getComputedStyle(box);
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;

  // 内容区可用高度（不含 padding）
  const availH = box.clientHeight - padTop - padBottom;
  // 内容区可用宽度（不含 padding）
  const availW = box.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  if (availH <= 0 || availW <= 0) return;

  // gap 取自 CSS 的计算值，保证和 CSS 里的 clamp(8px,1.15vw,22px) 完全一致
  const gap = parseFloat(window.getComputedStyle(grid).rowGap) || 12;

  /* 期望显示的行数：
       10 条 → 2 行（必须完整放下，这是需求 6 的核心场景）
       20 条 → 4 行；50 条 → 10 行
     20/50 条时如果强行全部塞进一屏，卡片会小到看不清。
     所以只对 ≤10 条做「必须完整显示」的硬约束，
     超过 10 条时按 2 行的高度来排，多出来的正常滚动。 */
  const total = state.view.length;
  const perPage = state.pageSize;
  const pageCount = Math.min(perPage, total - (state.page - 1) * perPage);

  /* 移动端：列数由 CSS 的 auto-fit 决定（窄屏 1 列 / 稍宽屏 2 列），
     行数据实计算，卡片高度按宽度比例给，不再强行把 10 张塞进一屏。
     PC 端保持原来的 5 列 / 最多 2 行 / 一屏放下的逻辑。 */
  const mobile = window.matchMedia('(max-width: 768px)').matches;
  const tracks = window.getComputedStyle(grid).gridTemplateColumns.split(/\s+/).filter(Boolean);
  const cols = mobile ? Math.max(1, tracks.length || 1) : 5;
  const rowsWanted = mobile
    ? Math.max(1, Math.ceil(pageCount / cols))
    : Math.max(1, Math.min(2, Math.ceil(pageCount / 5)));

  /* 单张卡片总高 = (可用高 - (行数-1)×gap) / 行数
     但不要超过按宽度算出来的 4:3 比例上限 ——
     窗口很矮很宽时，若让卡片高到按宽度算会挤成竖条，很难看。
     反过来窗口很高很窄时，卡片会变得很矮，此时以高度为准。 */
  let cardH = (availH - (rowsWanted - 1) * gap) / rowsWanted;

  // 单张宽度（按实际列数等分；PC 端仍是 5 列）
  const cardW = (availW - (cols - 1) * gap) / cols;
  // 宽度决定的最大合理高度：给 3:2 的余地（太高的卡片会显得空）
  const maxByWidth = cardW * (mobile ? 1.15 : 1.5);
  // 最小高度：再小就点不到操作按钮了
  const minH = mobile ? 150 : 96;

  if (mobile) {
    const ideal = Math.max(190, cardH);
    cardH = Math.max(minH, Math.min(ideal, maxByWidth));
  } else {
    cardH = Math.max(minH, Math.min(cardH, maxByWidth, availH));
  }

  /* 用 floor 而不是 round，再减 1px 余量。
     原因：round 是四舍五入，2.5 → 3，10 张卡两行就多出将近 1px，
     再叠上 gap 的亚像素（clamp 算出来是 13.34 这种值），
     content.scrollHeight 会比 clientHeight 大 1px —— 于是弹出一条
     原本不该有的滚动条，需求 6 要求的「完整显示」就差这 1px 翻车。
     floor 保证永远不超过可用高度。 */
  cardH = Math.floor(cardH) - 1;
  cardH = Math.max(minH, cardH);

  const metaH = mobile ? CARD_META_H_MOBILE : CARD_META_H;
  // 列宽可能变了（窗口缩放），文件名要按新宽度重新裁剪
  fitCardNames();
  /* 死区：高度只差 1px 时不写 CSS 变量。
     移动端地址栏收放、软键盘弹出会让 content.clientHeight 抖几像素，
     每次都改 --card-h 会让 object-fit:contain 的竖版图跟着缩放，
     视觉上就是「图片在跳」。差值累计超过 2px 才会真正更新。 */
  if (lastCardH && metaH === lastMetaH && Math.abs(cardH - lastCardH) < 2) return;
  lastCardH = cardH;
  lastMetaH = metaH;

  const thumbH = Math.max(40, cardH - metaH);
  document.documentElement.style.setProperty('--card-h', cardH + 'px');
  document.documentElement.style.setProperty('--thumb-h', thumbH + 'px');

  /* 这里原本还有一句 grid.classList.toggle('grid-fit', ...)，已删除：
     它控制的 CSS 和 .grid 基础规则完全一样（都是 align-content: start），
     纯属冗余；而且在 ResizeObserver 回调里切 class 会连锁改变内容区尺寸，
     触发 "ResizeObserver loop completed with undelivered notifications"。
     删掉之后高度只靠 --card-h 一个来源，逻辑更单一。 */
}

/* 开始监听内容区尺寸变化 */
function setupGridResize() {
  applyGridMetrics();

  if (typeof ResizeObserver === 'function' && el.content) {
    if (resizeObserver) resizeObserver.disconnect();

    resizeObserver = new ResizeObserver(() => {
      /* 下拉展开期间不重算卡片高度：见 freezeGridMetrics 的说明。
         注意这里只拦 ResizeObserver 路径，renderGrid() 的显式重算
         （换页 / 换每页条数）照常执行，功能不受影响。 */
      if (ddMetricsFrozen) return;
      /* 直接算一次，再用两层补偿兜住「布局还没更新完」的情况。
         ------------------------------------------------------------------
         为什么要补偿：ResizeObserver 的回调时机是「尺寸变了的通知」，
         但在某些路径下（Electron 的 setContentSize、窗口隐藏/最小化、
         带缩放的多显示器）回调执行时 content.clientHeight 读到的还是
         上一次的布局值。实测出现过「1160x780 用了 1000x700 的高」这种
         整体滞后一档的现象 —— 卡片高度差一个档位，10 张图就有一行露在
         外面，正好违反需求 6 的「必须完整显示」。

         补偿手段：
           1) rAF 里再算一次 —— 正常窗口下这时布局已稳定；
           2) 再挂一个 90ms 的定时器 —— 兜住 rAF 被节流/停掉的离屏与
              后台窗口。applyGridMetrics 是幂等的（lastCardH 相同就直接
              返回），多算几次没有副作用，也不会反复写 DOM。 */
      applyGridMetrics();
      requestAnimationFrame(applyGridMetrics);

      if (gridRecheckTimer) clearTimeout(gridRecheckTimer);
      gridRecheckTimer = setTimeout(() => {
        gridRecheckTimer = null;
        applyGridMetrics();
      }, 90);
    });
    resizeObserver.observe(el.content);
  } else {
    window.addEventListener('resize', () => {
      if (!ddMetricsFrozen) applyGridMetrics();
    });
  }
}

function renderGrid() {
  if (!state.config || !state.config.owner) {
    /* 回到引导页时要把网格里的卡片和分页缓存一起丢掉。
       只 hidden 不清理的话，DOM 里的旧 <img> 一直挂着，清空缓存后仍能在
       devtools 里看到 20 张图；而且 pageCache 里的节点被搬回来时数据已经
       对不上了（数据版本都换了）。 */
    el.grid.replaceChildren();
    invalidatePageCache();
    showOnly('welcome');
    renderPager(false);
    return;
  }

  const info = pageInfo();
  state.page = info.page;

  if (info.total === 0) {
    el.grid.replaceChildren();
    invalidatePageCache();
    el.emptyText.textContent = state.images.length === 0
      ? t('empty.noImages')
      : t('empty.noMatch');
    showOnly('empty');
    renderPager(false);
    return;
  }

  showOnly('grid');

  const key = pageCacheKey(info.page);
  const cached = pageCache.get(key);
  const cachedImgCount = cached ? cached.cards.length : 0;
  const cachedLoaded = cached
    ? cached.cards.filter((c) => {
        const im = c.querySelector('img');
        return im && im.getAttribute('src');
      }).length
    : 0;

  // 命中缓存且这页的图都已经开始加载过 → 直接搬回来，一张都不重新请求
  if (cached && cachedLoaded === cachedImgCount) {
    el.grid.replaceChildren(...cached.cards);
    bindGridEvents();
    observeLazyImages();
    renderPager(true);
    renderSelBar();
    // 需求 6：换了页 / 换了条数，行数可能变了，要重算卡片尺寸
    applyGridMetrics();
    return;
  }

  // 未命中（或上次没加载完）→ 重新构建这一页
  const pageItems = state.view.slice(info.start, info.end);

  /* 重建时先从其他缓存里找「同一个 path 且已经赋过 src」的旧 img，
     把它的 src 直接搬过来。这样浏览器命中内存缓存，不会再发一次请求。
     换语言重建卡片时正好靠这一步避免重新走流量。 */
  const loadedSrc = new Map();
  for (const entry of pageCache.values()) {
    for (const c of entry.cards) {
      const im = c.querySelector('img');
      // 只复用真正加载成功的 src；失败的 src 搬过来会立刻显示破图
      if (im && im.getAttribute('src') && im.classList.contains('loaded')) {
        loadedSrc.set(c.dataset.path, im.getAttribute('src'));
      }
    }
  }

  const frag = document.createDocumentFragment();
  const cards = [];
  for (const img of pageItems) {
    const wrap = document.createElement('div');
    wrap.innerHTML = cardHtml(img).trim();
    const card = wrap.firstElementChild;
    const im = card.querySelector('img');
    const reuse = loadedSrc.get(img.path);
    if (im && reuse) {
      im.src = reuse;               // 直接命中浏览器图片缓存
      im.classList.add('loaded');
      im.dataset.warmed = '1';      // 标记已加载，observeLazyImages 不用再管它
      paintThumbColor(im);
      const fb = card.querySelector('.thumb-fallback');
      if (fb) fb.classList.remove('show');
    }
    cards.push(card);
    frag.appendChild(card);
  }

  el.grid.replaceChildren(frag);

  // 复用节点时图片可能早已加载完，探测色只存在 Map 里，这里补画到 DOM 上
  el.grid.querySelectorAll('.card-thumb').forEach((thumb) => {
    const im = thumb.querySelector('img');
    const c = im && thumbColors.get(im.dataset.src || im.currentSrc || im.src);
    if (c) {
      thumb.style.setProperty('--thumb-fill', c);
      thumb.classList.add('filled');
    }
  });

  // 存进缓存（节点被 replaceChildren 移走后仍可复用，下次整体搬回）
  if (pageCache.size >= MAX_PAGE_CACHE) {
    const oldest = pageCache.keys().next().value;
    pageCache.delete(oldest);
  }
  pageCache.set(key, { cards });

  bindGridEvents();
  observeLazyImages();
  renderPager(true);
  renderSelBar();
  // 需求 6：新构建的页也要按当前窗口重算尺寸
  applyGridMetrics();
}

/* 顶部「刷新显示」：丢掉页面节点缓存和待加载队列，强制重建当前页卡片，
   让每张缩略图重新走一遍加载流程（原来因 CDN 超时被藏起来的图会恢复）。 */
function refreshThumbnails() {
  if (!state.config || !state.config.owner) return;
  invalidatePageCache();
  loadQueue.length = 0;
  pendingImgs.clear();
  renderGrid();
  setStatusKey('status.ready');
}

/* ==========================================================================
   底栏：左 选中操作 / 中 分页导航 / 右 每页条数（需求 2）
   ========================================================================== */
function renderPager(visible) {
  if (!el.pager) return;
  el.pager.hidden = !visible;
  if (!visible) return;

  const info = pageInfo();

  /* 中间只放「第 x / y 页」。
     原来旁边还有一句「显示 1–10，共 60 条」，现在去掉 ——
     中间要严格居中，信息越多这组越宽，视觉重心越容易偏；
     而且总条数在工具条右侧（statText）已经显示了，重复。 */
  el.pagerInfo.textContent = t('page.info', { page: info.page, pages: info.pages });
  // 移动端只显示「当前页/总页数」，不带「第」「页」
  if (el.pagerInfoM) el.pagerInfoM.textContent = `${info.page}/${info.pages}`;

  el.btnPrev.disabled = info.page <= 1;
  el.btnNext.disabled = info.page >= info.pages;

  // 每页条数分段控件
  el.pageSizeSwitch.querySelectorAll('.seg').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.size) === state.pageSize);
  });
  // 移动端现在是按钮，不是 select：直接改显示文案即可
  if (el.pageSizeSelectMobile) el.pageSizeSelectMobile.textContent = String(state.pageSize);

  // 超过 10 条给个常驻提醒
  const risky = state.pageSize > PAGE_SIZE_RISKY;
  el.pagerWarn.hidden = !risky;
  if (risky) el.pagerWarn.textContent = t('page.bigWarn', { n: state.pageSize });
}

function gotoPage(page) {
  const info = pageInfo();
  const target = Math.min(Math.max(1, page), info.pages);
  if (target === state.page) return;
  state.page = target;
  renderGrid();
  // 翻页后回到顶部，否则用户看到的是上一页的底部残留
  el.content.scrollTop = 0;
}

/* 每页条数切换：>10 需要确认，取消则还原 */
async function requestPageSize(size, { ask = true } = {}) {
  const next = PAGE_SIZE_OPTIONS.includes(size) ? size : DEFAULT_PAGE_SIZE;
  if (next === state.pageSize) return;

  if (ask && next > PAGE_SIZE_RISKY) {
    const ok = await confirmDialog({
      tone: 'warn',
      title: t('dlg.pageSize.title', { n: next }),
      sub: t('dlg.pageSize.sub'),
      body: escapeHtml(t('dlg.pageSize.body')),
      okText: t('dlg.pageSize.ok'),
      cancelText: t('page.confirmCancel')
    });
    if (!ok) {
      // 只把控件显示还原到当前值：不 invalidate 缓存、不 renderGrid，
      // 因此不会重新拉取 GitHub 列表（少一次访问）。当前每页条数保持不变。
      renderPager(true);
      // 用户主动取消，静默还原即可，不再弹提示打扰
      return;
    }
  }

  applyPageSize(next);
  if (next > PAGE_SIZE_RISKY) {
    toast(t('toast.pageSizeChanged', { n: next }), 'ok', 2000);
  } else {
    toast(t('toast.pageSizeChanged', { n: next }), 'ok', 1600);
  }
}

/* 移动端每页条数：贴着按钮展开下拉，不用系统弹框也不用模态框。
   PC 端仍然是底栏里的三个分段按钮，走不到这里。 */
function choosePageSize() {
  const items = PAGE_SIZE_OPTIONS.map((n) => ({
    value: String(n),
    label: t('page.size' + n),
    selected: n === state.pageSize
  }));
  openDropdown(el.pageSizeSelectMobile, items, (value) => {
    requestPageSize(Number(value));
  });
}

function applyPageSize(size) {
  state.pageSize = size;
  state.page = 1;
  invalidatePageCache();
  renderGrid();
}

/* ==========================================================================
   需求 3：按钮宽度不随语言变化
   --------------------------------------------------------------------------
   问题：中文「设置」两个字很窄，英文 "Settings" 一串很宽。切到英文后
   顶栏一排按钮各自变宽，整排跟着抖，还会把后面的元素挤走。

   做法：按【英文文案】量出每个按钮的自然宽度，取两者较大值，固化成
   min-width（同时给 width，防止 flex 收缩）。这样无论当前是中文还是
   英文，宽度都是同一个值，界面完全不动。

   为什么不用 CSS 的 ch / em 粗略估算：中文和英文的字宽关系不是线性的
   （中文字符是全角方框，英文是变宽字母 + 大小写 + 空格），估算误差能到
   20px 以上，肉眼可见。所以直接建一个隐藏的测量节点，用真实字体量。

   性能：只在 applyI18n 末尾跑一次，节点数 ~20 个，量一遍 <1ms。
   ========================================================================== */
let measureNode = null;

function measureTextWidth(text, refEl) {
  if (!measureNode) {
    measureNode = document.createElement('span');
    measureNode.style.cssText =
      'position:absolute;left:-9999px;top:-9999px;visibility:hidden;' +
      'white-space:nowrap;pointer-events:none;';
    document.body.appendChild(measureNode);
  }
  const cs = window.getComputedStyle(refEl);
  measureNode.style.font = cs.font;
  measureNode.style.fontFamily = cs.fontFamily;
  measureNode.style.fontSize = cs.fontSize;
  measureNode.style.fontWeight = cs.fontWeight;
  measureNode.style.letterSpacing = cs.letterSpacing;
  measureNode.textContent = text;
  return measureNode.getBoundingClientRect().width;
}

/* 文件名过长时把省略号放在中间，保留开头和结尾更好辨认。 */
function ellipsizeMiddle(text, maxChars) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  if (maxChars <= 1) return '…';
  const head = Math.ceil((maxChars - 1) / 2);
  const tail = Math.floor((maxChars - 1) / 2);
  return s.slice(0, head) + '…' + s.slice(-tail);
}

/* 按实际像素宽度裁剪卡片文件名（中间省略）。文件名夹在目录和大小之间，
   由 flex 自动分配剩余宽度；CSS 的 text-overflow 只能省略尾部，
   这里用二分查找出当前可用宽度下能放下的最大字符数。 */
function fitCardNames() {
  if (!el.grid) return;
  el.grid.querySelectorAll('.card-sub .fname').forEach((node) => {
    const max = node.clientWidth;
    if (!max) return;

    // 记下完整文件名（首次或切页重建后）
    if (node.dataset.full === undefined) node.dataset.full = node.textContent;
    const full = node.dataset.full;

    /* 宽度没变且已经按这个宽度裁过 → 直接跳过。
       ResizeObserver 的一次尺寸变化会连算 3 次（同步 + rAF + 90ms 兜底），
       没有这个判断就会对每张卡片重复跑一遍二分查找（每张约 log2(N) 次
       getBoundingClientRect，强制同步布局）。缓存后只在真正变宽时才重测。 */
    if (Number(node.dataset.fitW || 0) === max) return;
    node.dataset.fitW = String(max);

    node.textContent = full;
    if (measureTextWidth(full, node) <= max) return;

    let lo = 1;
    let hi = full.length;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (measureTextWidth(ellipsizeMiddle(full, mid), node) <= max) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    node.textContent = ellipsizeMiddle(full, best);
  });
}

/* 所有会随语言变宽度的按钮：id → i18n key（取英文文案来定宽） */
const WIDTH_LOCKED_BUTTONS = [
  ['btnSync', 'top.sync'],
  ['btnSettings', 'top.settings'],
  ['btnUpload', 'top.upload'],
  ['btnPaste', 'toolbar.paste'],
  ['btnWelcomeSettings', 'welcome.btn'],
  ['btnToggleToken', null],        // 显示 / 隐藏，两态都要算
  ['btnPrevPage', 'page.prev'],
  ['btnNextPage', 'page.next'],
  ['btnSelAll', null],             // 全选本页 / 已全选本页
  ['btnSelClear', 'selbar.clear'],
  ['btnSelDelete', 'selbar.delete'],
  ['btnVerify', 'form.test'],
  ['btnCancel', 'form.cancel'],
  ['btnSaveConfig', 'form.save'],
  ['btnClearCache', 'about.clearCache'],
  ['btnBackupConfig', 'about.backupConfig'],
  ['btnImportConfig', 'about.importConfig']
];

/* 两态按钮的两个候选文案 */
const WIDTH_VARIANTS = {
  btnToggleToken: ['form.show', 'form.hide'],
  btnSelAll: ['selbar.selectAll', 'selbar.allSelected']
};

function lockButtonWidths() {
  const enDict = I18N.en;
  const zhDict = I18N.zh;

  for (const [id, key] of WIDTH_LOCKED_BUTTONS) {
    const btn = $(id);
    if (!btn) continue;

    let keys;
    if (key) keys = [key];
    else if (WIDTH_VARIANTS[id]) keys = WIDTH_VARIANTS[id];
    else continue;

    // 元素还在 hidden 容器里（抽屉没打开）时，字体环境量不准 —— 跳过，
    // 等 openDrawer 里那次 requestAnimationFrame 再补。
    if (!btn.offsetParent && btn.getClientRects().length === 0) continue;

    // 取「所有语言 × 所有状态」里最宽的那个文案
    let widest = 0;
    for (const k of keys) {
      const en = enDict[k];
      const zh = zhDict[k];
      if (en) widest = Math.max(widest, measureTextWidth(en, btn));
      if (zh) widest = Math.max(widest, measureTextWidth(zh, btn));
    }
    if (!widest) continue;

    // 加上左右 padding + 边框（getComputedStyle 里的 padding 是内容盒口径）
    const cs = window.getComputedStyle(btn);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const bL = parseFloat(cs.borderLeftWidth) || 0;
    const bR = parseFloat(cs.borderRightWidth) || 0;

    // 按钮里还有图标（svg）+ gap，要一并算进去
    let extra = 0;
    if (btn.querySelector('svg')) {
      const svg = btn.querySelector('svg');
      extra = (parseFloat(svg.getAttribute('width')) || svg.getBoundingClientRect().width || 0)
        + (parseFloat(cs.columnGap || cs.gap) || 6);
    }

    // 向上取整到 2px 网格，避免亚像素抖动
    const total = Math.ceil((widest + extra + padL + padR + bL + bR) / 2) * 2;
    btn.style.minWidth = total + 'px';
    btn.classList.add('width-locked');
  }
}

/* ==========================================================================
   选中操作（需求 2）
   合并进分页那一行后，它不再隐藏 —— 没勾选时整条置灰不可点，勾选后激活。
   这样底栏高度恒定，勾选前后网格不会跳动，用户也一眼能看到「这里能删除」。
   ========================================================================== */
function renderSelBar() {
  if (!el.selBar) return;
  const n = state.selected.size;
  const idle = n === 0;

  el.selBar.classList.toggle('is-idle', idle);
  el.selBar.title = idle ? t('selbar.hint') : '';

  if (idle) {
    el.selBarCount.textContent = t('selbar.none');
    el.btnSelAll.textContent = t('selbar.selectAll');
    el.btnSelAll.disabled = true;
    el.btnSelClear.disabled = true;
    el.btnSelDelete.disabled = true;
    updateStat();
    lockButtonWidths();
    return;
  }

  el.selBarCount.textContent = t('selbar.count', { n });

  // 本页是否已全选
  const info = pageInfo();
  const slice = state.view.slice(info.start, info.end);
  const allSelected = slice.length > 0 && slice.every((i) => state.selected.has(i.path));

  el.btnSelAll.textContent = allSelected ? t('selbar.allSelected') : t('selbar.selectAll');
  el.btnSelAll.disabled = allSelected;
  el.btnSelClear.disabled = false;
  el.btnSelDelete.disabled = false;
  updateStat();
  lockButtonWidths();
}

function selectAllOnPage() {
  const info = pageInfo();
  const slice = state.view.slice(info.start, info.end);
  for (const img of slice) state.selected.add(img.path);
  syncCardSelection();
  renderSelBar();
}

function clearSelection() {
  state.selected.clear();
  syncCardSelection();
  renderSelBar();
}

/* 把 state.selected 同步到当前 DOM 的卡片勾选态（不重新渲染，避免闪） */
function syncCardSelection() {
  el.grid.querySelectorAll('.card').forEach((card) => {
    card.classList.toggle('selected', state.selected.has(card.dataset.path));
  });
}

function cardHtml(img) {
  const ext = (img.ext || '').replace('.', '').toUpperCase();
  const isSel = state.selected.has(img.path);
  const relDir = relDirOf(img);
  return `
    <article class="card${isSel ? ' selected' : ''}" data-path="${escapeHtml(img.path)}">
      <div class="card-thumb">
        <img data-src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" decoding="async" />
        <div class="thumb-fallback">${escapeHtml(img.name)}</div>
        <span class="card-badge">${escapeHtml(ext)}</span>
        <div class="card-pick" title="${escapeHtml(t('card.pick'))}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4"
               stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
        </div>
        <div class="card-actions">
          <button class="card-act" data-act="copy" title="${escapeHtml(t('card.copy'))}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round">
              <rect x="9" y="9" width="12" height="12" rx="2"/>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
          <button class="card-act" data-act="open" title="${escapeHtml(t('card.open'))}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
              <path d="M15 3h6v6"/><path d="M10 14L21 3"/>
            </svg>
          </button>
          <button class="card-act act-del" data-act="delete" title="${escapeHtml(t('card.delete'))}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="card-meta">
        <div class="card-sub">
          <span class="dir">${escapeHtml(relDir || t('filter.root'))}</span>
          <span class="fname" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</span>
          <span class="size">${fmtSize(img.size)}</span>
        </div>
      </div>
    </article>`;
}

/* ==========================================================================
   图片懒加载（需求 7）
   --------------------------------------------------------------------------
   原来就在用 IntersectionObserver 做懒加载，但存在两个实际问题：

   1) 没有并发上限。用户把每页调到 50 条时，50 个 <img> 会在同一帧里
      集体进入视口 → 同时发起 50 个请求。jsDelivr 对单 IP 的突发并发
      是有感知的，容易触发限流。现在加一个简单的排队器，同时最多
      MAX_PARALLEL_LOADS 个在飞，其余排队，前一个 load/error 再放下一个。

   2) 已经有 src 的图（缓存预热过的）走的是另一条路径，没有被标记 loaded，
      会闪一下透明再出现。现在预热时就加 loaded，这里不再重复处理。

   另外补了 decoding="async"：解码放到合成线程，滚动时不会卡主线程。
   注意 img 的 src 直接是远端 CDN 地址，从不落地到本地磁盘。

   ★ 为什么不用原生 loading="lazy"
     早期版本两个都用了，结果互相打架：原生 lazy 会在图片不在视口内时
     推迟请求，而我们的 IntersectionObserver 一旦判定「进入视口」就把 src
     赋值、开始计时。图片被原生 lazy 拖着不发请求 → load 永不触发 →
     我们自己的 8s 兜底把它判定为失败并 display:none。表现就是「有些图
     永远是灰的，但地址明明没坏」。
     所以两者只能留一个：留下我们自己的观察器（它还能限并发），
     把原生 loading="lazy" 去掉。
   ========================================================================== */
let imgObserver = null;

// 同时最多几个图片请求在飞（懒加载队列）
/* 并行加载数：HTTP/2 下 8 路比 6 路更快铺满首屏，又不至于撑爆 CDN 限流 */
const MAX_PARALLEL_LOADS = 8;

const loadQueue = [];
let loading = 0;

function pumpLoadQueue() {
  while (loading < MAX_PARALLEL_LOADS && loadQueue.length > 0) {
    startLoad(loadQueue.shift());
  }
}

/* 入队。用 pending 集合挡住重复入队 —— IntersectionObserver 的回调和
   手动调用可能同时盯上同一张图（切页瞬间会连渲染两次），同一张图排两遍
   就是白白多一次请求，而这正是要省的流量。 */
const pendingImgs = new Set();

function enqueueLoad(img) {
  if (!img || img.getAttribute('src')) return;
  if (pendingImgs.has(img)) return;
  if (img.dataset.loading === '1') return;
  pendingImgs.add(img);
  loadQueue.push(img);
  pumpLoadQueue();
}

/* 缩略图（PC / 移动端一致）用 contain 显示整图，留白处用图片的近似色填充。
   探测图是独立创建的，crossOrigin 只加在它身上，不影响主图加载；
   跨域读不到像素时退化成按路径生成的柔和色，绝不让图裂掉。 */
const thumbColors = new Map();

function colorFromKey(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 26%, 91%)`;
}

function paintThumbColor(img) {
  if (!img) return;
  const thumb = img.closest && img.closest('.card-thumb');
  if (!thumb) return;
  const key = img.dataset.src || img.currentSrc || img.src || '';
  if (!key) return;

  const apply = (color) => {
    if (!color) return;
    thumbColors.set(key, color);
    if (document.contains(thumb)) {
      thumb.style.setProperty('--thumb-fill', color);
      thumb.classList.add('filled');
    }
  };

  const cached = thumbColors.get(key);
  if (cached) { apply(cached); return; }

  const probe = new Image();
  probe.crossOrigin = 'anonymous';
  // 取色只是锦上添花，低优先级发请求，不跟缩略图主图抢带宽
  if ('fetchPriority' in probe) probe.fetchPriority = 'low';
  probe.onload = () => {
    let color = '';
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(probe, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
      }
      if (n) color = `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
    } catch (_) { /* 跨域画布被污染，用兜底色 */ }
    apply(color || colorFromKey(key));
  };
  probe.onerror = () => apply(colorFromKey(key));
  probe.src = key;
}

function startLoad(img) {
  pendingImgs.delete(img);

  const src = img.dataset.src;
  if (!src || img.getAttribute('src')) return;
  if (img.dataset.loading === '1') return;
  img.dataset.loading = '1';

  loading++;
  let settled = false;
  let rawTried = false;
  let loadTimer = null;

  const clearTimer = () => {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
  };

  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimer();
    img.dataset.loading = '0';
    loading--;
    pumpLoadQueue();
  };

  const fbOf = () => img.parentElement && img.parentElement.querySelector('.thumb-fallback');

  const hideFallback = () => {
    img.style.display = '';
    const fb = fbOf();
    if (fb) fb.classList.remove('show');
  };

  const showFallback = () => {
    img.style.display = 'none';
    const fb = fbOf();
    if (fb) fb.classList.add('show');
  };

  const onLoad = () => {
    if (settled) return;
    hideFallback();
    img.classList.add('loaded');
    paintThumbColor(img);
    finish();
  };

  /* CDN 超时/失败不是终点：换 raw.githubusercontent.com 再试一次。
     旧实现 8 秒后直接把图 display:none，即使图片后来加载完也永远藏着 ——
     这正是「缩略图一张都不显示」的原因。现在超时只切换源，不判处失败。 */
  const switchToRaw = () => {
    if (settled || rawTried) return;
    const fallback = toRawFallback(src);
    if (!fallback || fallback === src) {
      showFallback();
      finish();
      return;
    }
    rawTried = true;
    img.dataset.retried = '1';
    clearTimer();
    // raw 大图可能更慢，给 15 秒；超时才真正留占位
    loadTimer = setTimeout(() => { showFallback(); finish(); }, 15000);
    img.src = fallback;
  };

  const onError = () => {
    if (settled) return;
    if (!rawTried) { switchToRaw(); return; }
    showFallback();
    finish();
  };

  img.onload = onLoad;
  img.onerror = onError;

  /* CDN 4 秒没结果就切 raw。gcore.jsdelivr 对几 MB 的图经常要 8 秒以上，
     一直等只会让网格长时间空白。 */
  loadTimer = setTimeout(() => { if (!settled && !rawTried) switchToRaw(); }, 4000);
  img.src = src;
}

function observeLazyImages() {
  if (imgObserver) imgObserver.disconnect();

  imgObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        imgObserver.unobserve(entry.target);
        enqueueLoad(entry.target);
      }
    },
    // rootMargin 240px：大概提前半屏开始加载，滚动到那里时图已经在解码了。
    // 再大就会被「一次预载几十张」，跟懒加载的本意相悖。
    { root: el.content, rootMargin: '240px' }
  );

  // 已预热（复用了旧节点 src）的图不需要再观察。
  // 同时直接入队一次：IntersectionObserver 在某些布局下回调时机不稳定，
  // 只靠它会出现「卡片可见但 src 一直没赋值、只看到文件名」的情况。
  el.grid.querySelectorAll('img[data-src]:not([src])').forEach((img) => {
    imgObserver.observe(img);
    enqueueLoad(img);
  });
}

/* 1.3.0 需求 5：原来这里有一整套「滚到边界橡皮筋回弹」的实现
   （wheel 累计越界量 + 阻尼 + CSS 过渡弹回），已整体移除。
   移除原因：1.2.1 是想模仿 iOS 手感，但桌面端滚轮是离散的，
   越界时内容整体位移会和 grid 的 position:sticky 卡片按钮打架，
   视觉上像页面在抖；用户明确要求取消。现在滚到边界就是原生行为。 */

function bindGridEvents() {
  if (el.grid.dataset.bound) return;
  el.grid.dataset.bound = '1';

  el.grid.addEventListener('click', async (e) => {
    /* 刚关闭灯箱时，这一次点击只是用来关预览的，不要再打开新预览或触发卡片按钮 */
    if (Date.now() - lbJustClosedAt < 350) return;
    const card = e.target.closest('.card');
    if (!card) return;
    const path = card.dataset.path;
    const img = state.images.find((i) => i.path === path);
    if (!img) return;

    const actBtn = e.target.closest('.card-act');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.act;
      if (act === 'copy') await copyLink(img);
      else if (act === 'open') await window.api.openExternal(img.url);
      else if (act === 'delete') await deleteOne(img);
      return;
    }

    // 点勾选圈 / Ctrl / Cmd = 多选；点图片本身 = 打开大图预览
    if (e.target.closest('.card-pick') || e.ctrlKey || e.metaKey) {
      if (state.selected.has(path)) state.selected.delete(path);
      else state.selected.add(path);
      card.classList.toggle('selected', state.selected.has(path));
      renderSelBar();
      return;
    }

    openLightbox(img);
  });

  el.grid.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    const img = state.images.find((i) => i.path === card.dataset.path);
    if (img) openContextMenu(e, img);
  });
}

function showOnly(which) {
  el.welcome.hidden = which !== 'welcome';
  el.empty.hidden = which !== 'empty';
  el.grid.hidden = which !== 'grid';
  el.skeleton.hidden = which !== 'skeleton';
}

function updateStat() {
  const selCount = state.selected.size;
  if (selCount > 0) {
    el.statText.textContent = t('stat.selected', { sel: selCount, total: state.view.length });
  } else {
    el.statText.textContent = t('stat.count', { n: state.view.length });
  }
}

/* 状态栏右侧的「上传目标」徽标：只有选中了目录才显示 */
function renderStatusTarget() {
  if (!el.statusTarget) return;
  if (state.activeDir) {
    el.statusTarget.hidden = false;
    el.statusTarget.textContent = t('status.targetDir', { dir: state.activeDir });
    el.statusTarget.title = state.activeDir;
  } else {
    el.statusTarget.hidden = true;
    el.statusTarget.textContent = '';
    el.statusTarget.title = '';
  }
}

/* --------------------------------------------------------------------------
   移动端通用下拉（目录 / 每页条数）
   --------------------------------------------------------------------------
   不用原生 <select>：各平台系统弹框长得不一样、也没法跟主题走。
   这里只做一个贴着触发控件展开的小面板，视觉上跟应用里的圆角控件统一。
   -------------------------------------------------------------------------- */
const DD_CHECK = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';

let ddOnSelect = null;
let ddTrigger = null;
let ddOutsideHandler = null;

/* 下拉展开期间冻结网格高度重算。
   移动端点按钮常伴随视觉视口/浏览器工具栏的收放，.content 的高度会
   抖 1~2px；ResizeObserver 的「同步 + rAF + 90ms」三次补偿会连续写入
   不同的 --card-h，object-fit:contain 的竖版图就跟着一伸一缩，
   看起来就是图片在跳。展开期间不重算，收起后布局稳定了再补算一次。 */
let ddMetricsFrozen = false;
let ddResumeTimer = null;

function freezeGridMetrics() {
  ddMetricsFrozen = true;
  if (ddResumeTimer) { clearTimeout(ddResumeTimer); ddResumeTimer = null; }
}

function resumeGridMetrics() {
  if (ddResumeTimer) clearTimeout(ddResumeTimer);
  ddResumeTimer = setTimeout(() => {
    ddResumeTimer = null;
    ddMetricsFrozen = false;
    requestAnimationFrame(applyGridMetrics);
  }, 120);
}

function closeDropdown() {
  if (ddOutsideHandler) {
    document.removeEventListener('pointerdown', ddOutsideHandler, true);
    ddOutsideHandler = null;
  }
  ddOnSelect = null;
  ddTrigger = null;
  resumeGridMetrics();
  if (!el.uiDropdown || el.uiDropdown.hidden) return;
  el.uiDropdown.hidden = true;
  el.uiDropdown.innerHTML = '';
}

function positionDropdown(trigger) {
  const box = el.uiDropdown;
  if (!box || box.hidden) return;
  const r = trigger.getBoundingClientRect();
  const gap = 6;
  const edge = 10;
  const w = box.offsetWidth;
  const h = box.offsetHeight;

  let left = r.right - w;
  left = Math.min(Math.max(edge, left), Math.max(edge, window.innerWidth - w - edge));
  let top = r.bottom + gap;
  if (top + h > window.innerHeight - edge) {
    top = Math.max(edge, r.top - h - gap);
  }
  box.style.left = Math.round(left) + 'px';
  box.style.top = Math.round(top) + 'px';
}

function openDropdown(trigger, items, onSelect) {
  if (!el.uiDropdown || !trigger) return;
  // 再点一次同一个触发按钮就收起，跟原生下拉的开关手感一致
  if (!el.uiDropdown.hidden && ddTrigger === trigger) {
    closeDropdown();
    return;
  }
  closeDropdown();

  ddTrigger = trigger;
  ddOnSelect = onSelect;
  el.uiDropdown.innerHTML = items.map((item) => {
    const selected = Boolean(item.selected);
    return (
      '<button type="button" class="ui-dropdown-item' + (selected ? ' selected' : '') + '"' +
      ' data-value="' + escapeHtml(String(item.value)) + '"' +
      ' role="option" aria-selected="' + (selected ? 'true' : 'false') + '">' +
      '<span>' + escapeHtml(item.label) + '</span>' +
      '<span class="ui-dropdown-check" aria-hidden="true">' + (selected ? DD_CHECK : '') + '</span>' +
      '</button>'
    );
  }).join('');
  freezeGridMetrics();
  el.uiDropdown.hidden = false;
  positionDropdown(trigger);

  /* 移动端点按钮会让它获得焦点，部分浏览器会顺带把页面/内容区滚动一点，
     图片区域看起来也像「跳了一下」。面板已定位好，立刻清掉焦点，
     不影响点击结果，也不影响键盘 Tab 到别的控件。 */
  try { trigger.blur(); } catch (_) { /* 不支持就跳过 */ }

  ddOutsideHandler = (e) => {
    if (!el.uiDropdown.contains(e.target) && !trigger.contains(e.target)) closeDropdown();
  };
  document.addEventListener('pointerdown', ddOutsideHandler, true);

  el.uiDropdown.querySelectorAll('.ui-dropdown-item').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const value = btn.dataset.value;
      const cb = ddOnSelect;
      closeDropdown();
      if (cb) cb(value);
    });
  });
}

/* 目录筛选 chips */
function renderFilterChips() {
  const chips = state.chips;

  const html = [`<button class="chip${state.activeDir === '' ? ' active' : ''}" data-dir="">${escapeHtml(t('filter.all'))}</button>`]
    .concat(
      chips.map((c) => {
        const active = state.activeDir === c.dir ? ' active' : '';
        return `<button class="chip${active}" data-dir="${escapeHtml(c.dir)}" title="${escapeHtml(c.dir)}">${escapeHtml(c.label)}</button>`;
      })
    )
    .join('');

  el.dirFilter.innerHTML = html;

  if (el.dirSelectMobile) {
    // 选项数据挂在按钮上，点开时直接喂给通用下拉
    const items = [{ value: '', label: t('filter.all') }].concat(
      chips.map((c) => ({ value: c.dir, label: c.label }))
    );
    el.dirSelectMobile._items = items;
    const current = state.activeDir || '';
    const active = items.find((i) => i.value === current) || items[0];
    el.dirSelectMobile.textContent = active.label;
  }
}

/* ==========================================================================
   链接格式化
   ========================================================================== */
function formatLink(img) {
  const url = img.url;
  const fmt = (state.config && state.config.copyFormat) || 'url';
  if (fmt === 'url') return url;
  if (fmt === 'html') return `<img src="${url}" alt="${img.name}" />`;
  if (fmt === 'ubb') return `[img]${url}[/img]`;
  return `![${img.name}](${url})`;
}

async function copyLink(img, silent = false) {
  const text = formatLink(img);
  await window.api.writeClipboard(text);
  if (!silent) toast(t('toast.copied'), 'ok', 1600);
  return text;
}

/* ==========================================================================
   上传
   ========================================================================== */

/* 上传目标目录：
   - 用户在工具条里选中了某个目录 chip → 就用那个目录（需求 7）
   - 否则用配置里的 basePath（传 undefined，让主进程回落） */
function resolveTargetDir() {
  return state.activeDir ? state.activeDir : undefined;
}

async function doUpload(filePaths) {
  if (state.uploading) {
    toast(t('toast.uploading'), 'err');
    return;
  }
  if (!filePaths || filePaths.length === 0) return;
  if (!state.config || !state.config.owner) {
    toast(t('toast.needConfig'), 'err');
    openDrawer();
    return;
  }

  state.uploading = true;
  el.btnUpload.disabled = true;
  const total = filePaths.length;
  const targetDir = resolveTargetDir();

  el.progressWrap.hidden = false;
  el.progressLabel.textContent = t('progress.uploading', { total });
  el.progressCount.textContent = t('progress.count', { done: 0, total });
  el.progressFill.style.width = '0%';
  setStatusKey('status.uploading');

  try {
    const res = await window.api.upload(filePaths, targetDir);
    const done = res.results.length;

    el.progressFill.style.width = '100%';
    el.progressCount.textContent = t('progress.count', { done, total });

    if (done > 0) {
      // 把新上传的插到最前面，界面立刻可见
      state.images = window.api.sortImages([
        ...res.results.map((r) => ({ ...r, ext: '.' + (r.name.split('.').pop() || '').toLowerCase() })),
        ...state.images.filter((i) => !res.results.some((r) => r.path === i.path))
      ]);

      // —— 需求 1 的关键：把上传结果里的真实目录直接并入 chips ——
      // 不能只靠遍历 state.images 反推，因为新目录可能刚好等于 basePath，
      // 相对路径算出来是空串，chip 就永远不出现。
      absorbUploadedDirs(res.results);

      bumpDataVersion();
      // 上传后回到第一页，让用户立刻看到新图
      state.page = 1;
      rebuildDirs();
      applyFilter();

      await copyLink(res.results[0], true);

      if (done === 1 && total === 1) {
        toast(t('toast.uploadOne'), 'ok');
      } else {
        toast(t('toast.uploadManyFirst', { n: done }), 'ok');
      }
    }

    if (res.errors.length) {
      const first = res.errors[0];
      if (res.errors.length > 1) {
        toast(t('toast.uploadFailMore', { file: first.file, msg: first.message, n: res.errors.length - 1 }), 'err', 4200);
      } else {
        toast(t('toast.uploadFail', { file: first.file, msg: first.message }), 'err', 4200);
      }
    }

    if (done > 0) setStatusKey('status.uploadDone', { ok: done, total });
    else setStatusKey('status.uploadFail');
  } catch (err) {
    toast(err.message || t('toast.uploadFailed'), 'err', 4200);
    setStatusKey('status.uploadFail');
  } finally {
    state.uploading = false;
    el.btnUpload.disabled = false;
    setTimeout(() => { el.progressWrap.hidden = true; }, 700);
  }
}

/* 记录本次上传实际落到的目录，供 rebuildDirs 使用 */
let extraDirs = new Set();

function absorbUploadedDirs(results) {
  for (const r of results) {
    const d = (r.dir || '').replace(/^\/+|\/+$/g, '');
    if (d) extraDirs.add(d);
  }
}

async function deleteOne(img) {
  const ok = await confirmDialog({
    tone: 'danger',
    title: t('dlg.delOne.title'),
    sub: t('dlg.delOne.sub'),
    body:
      `<span class="mk">${escapeHtml(img.name)}</span><br>` +
      `<span class="mk">${escapeHtml(img.path)}</span><br><br>` +
      escapeHtml(t('dlg.delOne.body')),
    okText: t('dlg.delOne.ok')
  });
  if (!ok) return;

  try {
    await window.api.deleteImage(img.path);
    state.images = state.images.filter((i) => i.path !== img.path);
    state.selected.delete(img.path);
    bumpDataVersion();
    rebuildDirs();
    applyFilter();
    toast(t('toast.deleted'), 'ok', 1600);
    setStatusKey('status.deletedOne');
  } catch (err) {
    toast(err.message || t('toast.deleteFail'), 'err', 4200);
  }
}

async function uploadFromClipboard() {
  try {
    const has = await window.api.hasClipboardImage();
    if (!has) {
      toast(t('toast.clipEmpty'), 'err');
      return;
    }
    const tmpPath = await window.api.readClipboardImage();
    await doUpload([tmpPath]);
  } catch (err) {
    toast(err.message || t('toast.clipFail'), 'err');
  }
}

/* ==========================================================================
   目录 chips 重建
   ========================================================================== */

/* 规则：
   1) basePath 本身永远作为一个 chip（前提是配置了 basePath）——
      这样「换了个新路径上传」时，新路径立刻出现在工具条上（需求 1）
   2) basePath 下的子目录，取相对路径的顶层作为 chip（粒度更细，方便筛选）
   3) basePath 之外的目录（例如手动选中历史 chip 后上传出去的），
      取完整路径的顶层作为 chip */
function rebuildDirs() {
  const base = ((state.config && state.config.basePath) || '').replace(/^\/+|\/+$/g, '');
  const map = new Map();  // dir(完整仓库路径) -> label

  const add = (dir, label) => {
    const d = (dir || '').replace(/^\/+|\/+$/g, '');
    if (!d) return;
    if (!map.has(d)) map.set(d, label || d);
  };

  // 1) basePath 自己
  if (base) add(base, base);

  for (const img of state.images) {
    const full = (img.dir || '').replace(/^\/+|\/+$/g, '');
    if (!full) continue;

    if (base && (full === base || full.startsWith(base + '/'))) {
      // 在 basePath 里面 → 取相对路径的顶层
      if (full === base) continue;
      const rel = full.slice(base.length + 1);
      const top = rel.split('/')[0];
      if (top) add(base + '/' + top, top);
    } else {
      // 在 basePath 外面 → 取完整路径的顶层
      const top = full.split('/')[0];
      if (top) add(top, top);
    }
  }

  // 2) 本次会话里上传过、但还没来得及同步进来的目录
  for (const d of extraDirs) {
    if (base && (d === base || d.startsWith(base + '/'))) {
      if (d === base) continue;
      const top = d.slice(base.length + 1).split('/')[0];
      if (top) add(base + '/' + top, top);
    } else {
      const top = d.split('/')[0];
      if (top) add(top, top);
    }
  }

  state.chips = Array.from(map.entries())
    .map(([dir, label]) => ({ dir, label }))
    .sort((a, b) => a.dir.localeCompare(b.dir));

  /* 当前选中的目录如果已经彻底不存在了才重置。
     判断依据是「chips 里没有」且「也没有任何图片属于它」——
     只凭 chips 判断太激进：新增的子目录可能只取到顶层作为 chip，
     或者图片还没同步进来，这时清掉用户的选择会很突然。 */
  if (state.activeDir && !map.has(state.activeDir)) {
    const stillHas = state.images.some(
      (img) => img.dir === state.activeDir || (img.dir || '').startsWith(state.activeDir + '/')
    );
    if (!stillHas) state.activeDir = '';
  }
}

async function doSync({ manual = false } = {}) {
  if (state.syncing) return;
  if (!state.config || !state.config.owner) {
    if (manual) { toast(t('toast.needConfig'), 'err'); openDrawer(); }
    return;
  }

  state.syncing = true;
  el.btnSync.disabled = true;
  setNetDot('checking');
  if (manual) setStatusKey('status.syncing');

  // 首次同步且本地没数据时，给个骨架屏，避免大片空白
  if (state.images.length === 0) showOnly('skeleton');
  renderSkeleton(8);

  try {
    const data = await window.api.sync();
    state.images = window.api.sortImages(data.images);
    state.lastSyncAt = data.syncedAt || null;
    state.page = 1;
    extraDirs = new Set();   // 已经从服务器拿到全量，本地补丁可以清了
    bumpDataVersion();

    rebuildDirs();
    applyFilter();
    renderSyncTime();
    setNetDot('online');

    if (data.truncated) toast(t('toast.truncated'), 'err', 4000);
    if (manual) toast(t('toast.syncDone', { n: state.images.length }), 'ok');
    setStatusKey('status.syncDone', { n: state.images.length });
  } catch (err) {
    setNetDot('offline');
    if (state.images.length === 0) {
      showOnly('empty');
      el.emptyText.textContent = t('empty.syncFail');
    } else {
      showOnly('grid');
    }
    setStatusKey('status.syncFail');
    if (manual) toast(err.message || t('toast.syncFail'), 'err', 4200);
  } finally {
    state.syncing = false;
    el.btnSync.disabled = false;
  }
}

function renderSkeleton(n) {
  el.skeleton.innerHTML = Array.from({ length: n })
    .map(() => `<div class="sk"><div class="sk-thumb"></div><div class="sk-line"></div><div class="sk-line short"></div></div>`)
    .join('');
}

function renderSyncTime() {
  if (state.lastSyncAt) {
    el.statusSync.textContent = t('status.lastSync', { time: fmtTimeI18n(state.lastSyncAt) });
  } else if (state.images.length > 0) {
    el.statusSync.textContent = t('status.localCache');
  } else {
    el.statusSync.textContent = '';
  }
}

/* ==========================================================================
   配置抽屉
   ========================================================================== */
function openDrawer() {
  el.drawer.hidden = false;
  el.drawerMask.hidden = false;
  fillConfigForm();
  // 抽屉里的按钮（测试连接 / 取消 / 保存 / 关于里的三个）也要锁宽。
  // 这时候才第一次可见 —— 隐藏状态下量出来是 0，必须在 open 之后补一次。
  requestAnimationFrame(() => lockButtonWidths());

  // 不再自动聚焦仓库输入框：移动端会把键盘顶起来盖住表单，
  // 桌面端也不该让光标抢到输入框里。顺手把之前的焦点（比如搜索框）清掉。
  if (document.activeElement && document.activeElement !== document.body) {
    try { document.activeElement.blur(); } catch (_) {}
  }
}

function closeDrawer() {
  el.drawer.hidden = true;
  el.drawerMask.hidden = true;
  el.verifyBox.hidden = true;
  setVerifyMark(null);
}

/* 展开「关于本软件」后，把抽屉内容区滚到折叠标题顶部，
   这样标题在最上面、下面的内容能整段露出来，不用用户自己往下拖。 */
function revealAboutPanel() {
  const body = el.drawer && el.drawer.querySelector('.drawer-body');
  const box = el.aboutDetails || $('aboutDetails');
  if (!body || !box || !box.open) return;

  requestAnimationFrame(() => {
    const delta = box.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      body.scrollTo({ top: Math.max(0, delta - 8), behavior: reduce ? 'auto' : 'smooth' });
    } catch (_) {
      body.scrollTop = Math.max(0, delta - 8);
    }
  });
}

/* 把 "https://github.com/user/repo" 这类输入解析成 owner/repo */
function parseRepoInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return { owner: '', repo: '' };

  s = s.replace(/^git@github\.com:/i, '').replace(/\.git$/i, '');
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, '');
  s = s.replace(/^github\.com\//i, '');
  s = s.replace(/^\/+|\/+$/g, '');

  const parts = s.split('/').filter(Boolean);
  if (parts.length >= 2) return { owner: parts[0], repo: parts[1] };
  if (parts.length === 1) return { owner: '', repo: parts[0] };
  return { owner: '', repo: '' };
}

function renderTokenState() {
  const c = state.config || {};
  el.tokenState.textContent = c.hasToken ? t('form.tokenSaved') : t('form.tokenEmpty');
}

function fillConfigForm() {
  const c = state.config || {};
  const full = c.owner && c.repo ? `${c.owner}/${c.repo}` : '';
  el.inpRepo.value = full;
  el.inpBranch.value = c.branch || 'main';
  el.inpToken.value = '';  // 永远不回填明文
  el.inpToken.type = 'password';
  el.btnToggleToken.textContent = t('form.show');

  const cdn = c.cdnTemplate || 'https://gcore.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}';
  const hasOpt = Array.from(el.selCdn.options).some((o) => o.value === cdn);
  if (hasOpt) {
    el.selCdn.value = cdn;
  } else {
    // 自定义模板，临时插一个 option
    const opt = document.createElement('option');
    opt.value = cdn;
    opt.textContent = t('form.cdnCustom', { url: cdn });
    el.selCdn.appendChild(opt);
    el.selCdn.value = cdn;
  }

  el.selFormat.value = c.copyFormat || 'url';

  // 新增的三项
  el.selRename.value = c.renameUpload ? 'yes' : 'no';
  el.selLang.value = window.__lang;
  el.selTheme.value = state.theme;

  renderTokenState();
  el.verifyBox.hidden = true;
}

async function onVerify() {
  const { owner, repo } = parseRepoInput(el.inpRepo.value);
  const branch = el.inpBranch.value.trim() || 'main';
  const token = el.inpToken.value.trim();

  if (!owner || !repo) {
    showVerify(false, t('verify.needRepo'));
    setVerifyMark(false);
    return;
  }
  if (!token && !(state.config && state.config.hasToken)) {
    showVerify(false, t('verify.needToken'));
    setVerifyMark(false);
    return;
  }

  el.btnVerify.disabled = true;
  setVerifyLabel(t('form.testing'));
  setVerifyMark(null);
  showVerify(null, t('verify.connecting'));

  try {
    const info = await window.api.verifyConfig({ owner, repo, branch, token: token || undefined });
    const privacy = info.isPrivate ? t('verify.private') : t('verify.public');
    showVerify(true, t('verify.ok', {
      name: escapeHtml(info.fullName),
      branch: escapeHtml(info.defaultBranch),
      privacy,
      size: fmtSize((info.sizeKB || 0) * 1024)
    }));
    setVerifyMark(true);
    setStatusKey('status.connOk', { name: info.fullName });
  } catch (err) {
    showVerify(false, escapeHtml(err.message || t('verify.fail')));
    setVerifyMark(false);
    setStatusKey('status.connFail');
  } finally {
    el.btnVerify.disabled = false;
    setVerifyLabel(t('form.test'));
  }
}

/* 只改按钮里的文案 span，别用 btnVerify.textContent —— 那会把状态标识一起冲掉 */
function setVerifyLabel(text) {
  const label = el.btnVerifyLabel || $('btnVerifyLabel');
  if (label) label.textContent = text;
  else if (el.btnVerify) el.btnVerify.textContent = text;
}

/* 移动端在「测试连接」后面显示 ✓ / ✕；桌面端由 CSS 隐藏。
   ok=null 表示测试中，清掉上一次的标识。 */
function setVerifyMark(ok) {
  const mark = el.verifyMark || $('verifyMark');
  if (!mark) return;
  if (ok === null || ok === undefined) {
    mark.hidden = true;
    mark.innerHTML = '';
    mark.className = 'verify-mark';
    return;
  }
  mark.hidden = false;
  mark.className = 'verify-mark ' + (ok ? 'ok' : 'err');
  mark.innerHTML = ok
    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>'
    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
}

function showVerify(ok, html) {
  el.verifyBox.hidden = false;
  el.verifyBox.className = 'verify-box' + (ok === true ? ' ok' : ok === false ? ' err' : '');
  el.verifyBox.innerHTML = html;
}

async function onSaveConfig() {
  const { owner, repo } = parseRepoInput(el.inpRepo.value);

  if (!owner || !repo) {
    showVerify(false, t('verify.badRepo'));
    el.inpRepo.focus();
    return;
  }
  if (!el.inpToken.value.trim() && !(state.config && state.config.hasToken)) {
    showVerify(false, t('verify.needToken'));
    el.inpToken.focus();
    return;
  }

  el.btnSaveConfig.disabled = true;
  el.btnSaveConfig.textContent = t('form.saving');

  // 表单里换过语言/主题的话先落地，避免保存后界面不跟手
  const nextLang = el.selLang.value === 'en' ? 'en' : 'zh';
  const nextTheme = el.selTheme.value === 'dark' ? 'dark' : 'light';

  /* 需求 7：先记下「改之前」的取值。下面 saveConfig 会把 state.config
     整个换掉，所以必须在 await 之前把这些字段抠出来存一份。 */
  const prev = state.config || {};
  const nextBranch = el.inpBranch.value.trim() || 'main';
  // 设置里已移除「存放路径」输入框；已有配置（含导入的配置）保留原值
  const nextBasePath = String(prev.basePath || '');
  const nextToken = el.inpToken.value.trim();

  try {
    const payload = {
      owner,
      repo,
      branch: nextBranch,
      basePath: nextBasePath,
      cdnTemplate: el.selCdn.value,
      copyFormat: el.selFormat.value,
      pageSize: normalizePageSize(state.pageSize),
      renameUpload: el.selRename.value === 'yes',
      language: nextLang,
      theme: nextTheme,
      token: nextToken || undefined
    };

    state.config = await window.api.saveConfig(payload);
    const savedSize = normalizePageSize(state.config.pageSize);

    if (nextTheme !== state.theme) applyTheme(nextTheme);
    if (nextLang !== window.__lang) {
      window.__lang = nextLang;
    }
    applyI18n();
    renderRepoChip();

    // 保存后每页条数可能变了：不弹风险确认（用户是在设置里明确选的），直接应用
    if (savedSize !== state.pageSize) {
      applyPageSize(savedSize);
    }

    closeDrawer();

    /* 需求 7：只有「影响数据源」的字段变了才重新拉列表。
       同一份仓库 + 同一分支 + 同一路径，拉回来的还是同一批图片，
       只是为了改个 CDN 模板 / 复制格式 / 主题就重新走一遍网络请求，
       既浪费配额又让网格白闪一次。

       判重口径：
       - owner / repo / branch / basePath：直接决定「从哪儿拉」
       - token：换了新令牌要重新验证权限，也算重要变更
       - 其余（cdnTemplate / copyFormat / pageSize / renameUpload /
         language / theme）都只影响展示和后续上传，不影响已有列表 */
    const prevOwner = String(prev.owner || '').toLowerCase();
    const prevRepo = String(prev.repo || '').toLowerCase();
    const prevBranch = String(prev.branch || 'main');
    const prevBasePath = String(prev.basePath || '').replace(/^\/+|\/+$/g, '');

    const sourceChanged =
      prevOwner !== owner.toLowerCase() ||
      prevRepo !== repo.toLowerCase() ||
      prevBranch !== nextBranch ||
      prevBasePath !== nextBasePath.replace(/^\/+|\/+$/g, '') ||
      Boolean(nextToken);

    if (sourceChanged) {
      // 换了仓库/路径/令牌：旧的图片列表和目录缓存全部作废
      state.images = [];
      state.activeDir = '';
      extraDirs = new Set();
      toast(t('toast.saved'), 'ok', 1800);
      await doSync({ manual: false });
    } else {
      /* 只改了展示相关配置：网格原样留着，同步时间也保留。
         注意 applyI18n() 已经重绘过文案，这里不需要再动数据。 */
      toast(t('toast.savedNoReload'), 'ok', 1600);
    }
  } catch (err) {
    showVerify(false, escapeHtml(err.message || t('toast.saveFail')));
  } finally {
    el.btnSaveConfig.disabled = false;
    el.btnSaveConfig.textContent = t('form.save');
  }
}

function renderRepoChip() {
  const c = state.config || {};
  if (c.owner && c.repo) {
    el.repoText.textContent = `${c.owner}/${c.repo}` + (c.basePath ? ` / ${c.basePath}` : '');
    el.repoChip.title = t('top.repoTip') + ` — https://github.com/${c.owner}/${c.repo}`;
  } else {
    el.repoText.textContent = t('top.repoEmpty');
    el.repoChip.title = t('top.repoTipEmpty');
  }
  if (el.mobileRepoText) {
    el.mobileRepoText.textContent = el.repoText.textContent;
    if (el.mobileRepo) el.mobileRepo.title = el.repoChip.title;
  }
}

/* ==========================================================================
   右键菜单
   ========================================================================== */
function openContextMenu(e, img) {
  const fmt = (state.config && state.config.copyFormat) || 'url';
  const copyLabel = fmt === 'url' ? t('ctx.copyPlain')
    : fmt === 'html' ? t('ctx.copyHtml')
    : fmt === 'ubb' ? t('ctx.copyUbb')
    : t('ctx.copyMd');

  const items = [
    { key: 'copy', label: copyLabel, hint: 'Enter' },
    { key: 'copyurl', label: t('ctx.copyUrl'), hint: '' },
    { key: 'opencdn', label: t('ctx.openBrowser'), hint: '' },
    { key: 'sep' },
    { key: 'opengithub', label: t('ctx.openGithub'), hint: '' },
    { key: 'delete', label: t('ctx.delete'), hint: '', danger: true }
  ];

  el.ctxMenu.innerHTML = items
    .map((it) => {
      if (it.key === 'sep') return '<div class="ctx-sep"></div>';
      return `<div class="ctx-item${it.danger ? ' danger' : ''}" data-key="${it.key}">
        <span>${escapeHtml(it.label)}</span>
        ${it.hint ? `<span class="ctx-key">${escapeHtml(it.hint)}</span>` : ''}
      </div>`;
    })
    .join('');

  el.ctxMenu.hidden = false;

  // 贴边修正
  const rect = el.ctxMenu.getBoundingClientRect();
  let x = e.clientX;
  let y = e.clientY;
  if (x + rect.width > window.innerWidth - 8) x = window.innerWidth - rect.width - 8;
  if (y + rect.height > window.innerHeight - 8) y = window.innerHeight - rect.height - 8;
  el.ctxMenu.style.left = x + 'px';
  el.ctxMenu.style.top = y + 'px';

  el.ctxMenu.onclick = async (ev) => {
    const item = ev.target.closest('.ctx-item');
    if (!item) return;
    const key = item.dataset.key;
    hideContextMenu();

    if (key === 'copy') {
      await copyLink(img);
    } else if (key === 'copyurl') {
      await window.api.writeClipboard(img.url);
      toast(t('toast.copiedUrl'), 'ok', 1600);
    } else if (key === 'opencdn') {
      await window.api.openExternal(img.url);
    } else if (key === 'opengithub') {
      const c = state.config || {};
      const u = `https://github.com/${c.owner}/${c.repo}/blob/${c.branch || 'main'}/${img.path}`;
      await window.api.openExternal(u);
    } else if (key === 'delete') {
      await deleteOne(img);
    }
  };
}

function hideContextMenu() {
  el.ctxMenu.hidden = true;
  el.ctxMenu.onclick = null;
}

/* ==========================================================================
   大图预览灯箱
   --------------------------------------------------------------------------
   点卡片图片在当前筛选结果里打开大图，可用 ←/→ 或两侧按钮翻页；
   Esc / 点空白 / 关闭按钮退出。卡片和灯箱都不显示文件名，
   只保留「复制链接 / 打开原图」两个必要操作。
   ========================================================================== */
let lightboxIndex = -1;
let lbTimer = null;
/* 关闭灯箱后的极短时间内忽略网格点击：移动端合成 click 会晚于灯箱消失，
   否则「点屏幕关闭」的那一下会落到下面的卡片按钮上，误触发复制/删除等。 */
let lbJustClosedAt = 0;

/* 大图缩放：PC 滚轮 / 移动端双指捏合共用这一份状态。
   最小 1 倍（适应屏幕），最大 5 倍，防止无限放大把浏览器拖卡。 */
const LB_ZOOM_MIN = 1;
const LB_ZOOM_MAX = 5;
let lbZoom = 1;
let lbPinchDist = 0;
let lbPinchZoom = 1;
let lbPinching = false;
let lbIgnoreClick = false;

function setLbZoom(next) {
  lbZoom = Math.min(LB_ZOOM_MAX, Math.max(LB_ZOOM_MIN, next));
  if (el.lbImg) el.lbImg.style.transform = 'scale(' + lbZoom + ')';
}

function clearLbTimer() {
  if (lbTimer) { clearTimeout(lbTimer); lbTimer = null; }
}

function isLightboxOpen() {
  return Boolean(el.lightbox) && !el.lightbox.hidden;
}

function currentLightboxImg() {
  if (lightboxIndex < 0 || lightboxIndex >= state.view.length) return null;
  return state.view[lightboxIndex] || null;
}

function renderLightbox() {
  const img = currentLightboxImg();
  if (!img) { closeLightbox(); return; }

  clearLbTimer();
  // 换图（首次打开 / 上一张 / 下一张）都回到原始比例
  setLbZoom(1);

  const showFail = () => {
    el.lbImg.style.display = 'none';
    el.lbFallback.hidden = false;
    el.lbFallback.textContent = t('img.loadFail');
  };

  /* 与缩略图同一策略：CDN 失败或 5 秒没结果就换 raw 源。
     大图在 gcore.jsdelivr 上经常十几秒才响应，只等 error 事件会一直黑屏。 */
  const useRaw = () => {
    clearLbTimer();
    const raw = toRawFallback(img.url);
    if (!raw || el.lbImg.src === raw) return false;
    el.lbImg.src = raw;
    lbTimer = setTimeout(showFail, 15000);
    return true;
  };

  el.lbImg.onload = () => {
    clearLbTimer();
    el.lbImg.style.display = '';
    el.lbFallback.hidden = true;
  };
  el.lbImg.onerror = () => {
    if (useRaw()) return;
    clearLbTimer();
    showFail();
  };

  el.lbImg.style.display = '';
  el.lbFallback.hidden = true;
  el.lbImg.alt = '';
  el.lbImg.src = img.url;
  lbTimer = setTimeout(() => { if (!useRaw()) showFail(); }, 5000);

  const single = state.view.length <= 1;
  el.lbPrev.hidden = single;
  el.lbNext.hidden = single;
  el.lbCounter.textContent = single
    ? '1 / 1'
    : (lightboxIndex + 1) + ' / ' + state.view.length;
}

function openLightbox(img) {
  if (!el.lightbox) return;
  const idx = state.view.findIndex((i) => i.path === img.path);
  lightboxIndex = idx >= 0 ? idx : 0;
  el.lightbox.hidden = false;
  document.body.style.overflow = 'hidden';
  renderLightbox();
}

function closeLightbox() {
  if (!el.lightbox || el.lightbox.hidden) return;
  lbJustClosedAt = Date.now();
  el.lightbox.hidden = true;
  document.body.style.overflow = '';
  el.lbImg.onload = null;
  el.lbImg.onerror = null;
  clearLbTimer();
  setLbZoom(1);
  lbPinching = false;
  lbIgnoreClick = false;
  if (el.lbStage) el.lbStage.classList.remove('pinching');
  el.lbImg.removeAttribute('src');
  lightboxIndex = -1;
  /* 移动端快速点开再点关容易被识别成双击，清掉遗留的文本选中 */
  const sel = window.getSelection && window.getSelection();
  if (sel && !sel.isCollapsed) sel.removeAllRanges();
}

function stepLightbox(delta) {
  if (!isLightboxOpen() || state.view.length === 0) return;
  lightboxIndex = (lightboxIndex + delta + state.view.length) % state.view.length;
  renderLightbox();
}

function setupLightbox() {
  if (!el.lightbox) return;
  el.lbClose.addEventListener('click', closeLightbox);
  el.lbPrev.addEventListener('click', () => stepLightbox(-1));
  el.lbNext.addEventListener('click', () => stepLightbox(1));
  el.lbCopy.addEventListener('click', async () => {
    const img = currentLightboxImg();
    if (img) await copyLink(img);
  });
  el.lbOpen.addEventListener('click', () => {
    const img = currentLightboxImg();
    if (img) window.api.openExternal(img.url);
  });
  /* 右下角红色删除：直接删除正在预览的这张图 */
  if (el.lbDelete) {
    el.lbDelete.addEventListener('click', async () => {
      const img = currentLightboxImg();
      if (!img) return;
      const removedPath = img.path;
      await deleteOne(img);
      // 删除可能改变列表长度：还能预览就留在灯箱里，删空了才关闭
      if (!state.view.length) {
        closeLightbox();
        return;
      }
      if (!state.view.some((i) => i.path === removedPath)) {
        if (lightboxIndex >= state.view.length) lightboxIndex = state.view.length - 1;
        renderLightbox();
      }
    });
  }
  /* PC：滚轮缩放。向上放大、向下缩小，停在 1~5 倍之间。
     弹窗打开时不要抢它的滚轮（比如清空缓存的确认框）。 */
  el.lightbox.addEventListener('wheel', (e) => {
    if (!isLightboxOpen() || isModalOpen()) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    setLbZoom(lbZoom * Math.exp(-dy * 0.0015));
  }, { passive: false });

  /* 移动端：双指捏合缩放。
     touch-action:none 已经交给脚本处理，这里只认两指；单指点击仍然关闭。 */
  const pinchDistance = (e) => {
    const a = e.touches[0];
    const b = e.touches[1];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };

  el.lightbox.addEventListener('touchstart', (e) => {
    if (!isLightboxOpen() || isModalOpen() || e.touches.length !== 2) return;
    lbPinchDist = pinchDistance(e);
    lbPinchZoom = lbZoom;
    lbPinching = true;
    if (el.lbStage) el.lbStage.classList.add('pinching');
    e.preventDefault();
  }, { passive: false });

  el.lightbox.addEventListener('touchmove', (e) => {
    if (!lbPinching || e.touches.length !== 2) return;
    e.preventDefault();
    const dist = pinchDistance(e);
    if (lbPinchDist > 0) setLbZoom(lbPinchZoom * (dist / lbPinchDist));
    // 捏合结束后浏览器可能补发 click，这里标记为「不是关闭操作」
    lbIgnoreClick = true;
  }, { passive: false });

  const endPinch = (e) => {
    if (!lbPinching || e.touches.length >= 2) return;
    lbPinching = false;
    if (el.lbStage) el.lbStage.classList.remove('pinching');
    // 留一小段时间吃掉 touchend 后的 click，之后点击照常关闭
    setTimeout(() => { lbIgnoreClick = false; }, 300);
  };
  el.lightbox.addEventListener('touchend', endPinch);
  el.lightbox.addEventListener('touchcancel', endPinch);

  /* 点灯箱任意位置（图片、留白、遮罩）都关闭，不再要求精准点到图片。
     例外：关闭/上一张/下一张/复制/打开/删除这些功能按钮交给它们自己的处理器，
     这里跳过，避免点按钮时顺手把灯箱也关了。
     捏合产生的 click 会被上面的标记吃掉，不会误关。 */
  el.lightbox.addEventListener('click', (e) => {
    if (lbIgnoreClick) {
      lbIgnoreClick = false;
      return;
    }
    if (e.target.closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    closeLightbox();
  });
}

/* ==========================================================================
   拖拽上传
   ========================================================================== */
let dragDepth = 0;

function setupDragDrop() {
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    if (dragDepth === 1 && hasFiles(e)) el.dropMask.hidden = false;
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropMask.hidden = true;
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    el.dropMask.hidden = true;

    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;

    const paths = files.map((f) => {
      if (window.api.getPathForFile) return window.api.getPathForFile(f);
      return '';
    }).filter(Boolean);

    if (paths.length === 0) {
      toast(t('toast.noPath'), 'err');
      return;
    }
    await doUpload(paths);
  });
}

/* jsDelivr -> raw.githubusercontent 的链接回退
   支持两种形态：
     https://[gcore.]cdn.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}
     -> https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{path}
   其他域名（含自定义模板）不做转换，返回空串。 */
function toRawFallback(url) {
  // 实际域名形态是 cdn.jsdelivr.net 或 gcore.jsdelivr.net，两者并列，没有 gcore.cdn 这种组合
  const m = /^https:\/\/(?:gcore\.|cdn\.)jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/.exec(url);
  if (!m) return '';
  const [, owner, repo, branch, rest] = m;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest}`;
}

function hasFiles(e) {
  const dt = e.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  return false;
}

/* ==========================================================================
   关于面板
   ========================================================================== */
async function renderAbout() {
  try {
    const info = await window.api.appInfo();
    state.appInfo = info;
    el.statusVer.textContent = info.web ? info.version : 'v' + info.version;

    /* Web 版没有「数据目录 / 日志文件」这些桌面概念，
       关于面板改成真正有用的信息：运行模式、存到哪儿、存了多少、Token 怎么保护。 */
    const rows = [
      `${t('about.mode')} <code>${escapeHtml(t('about.modeValue'))}</code>`,
      `${t('about.version')} <code>${escapeHtml(info.version)}</code>`,
      `${t('about.dataDir')} <code>${escapeHtml(info.userData)}</code>`,
      `${t('about.configFile')} <code>${escapeHtml(info.configFile)}</code>`,
      `${t('about.imageCount')} <code>${escapeHtml(String(info.imageCount == null ? 0 : info.imageCount))}</code>`,
      `${t('about.storageSize')} <code>${escapeHtml(info.storageBytes ? fmtSize(info.storageBytes) : '0 B')}</code>`
    ];

    el.aboutBox.innerHTML =
      rows.join('<br>') +
      '<br><br>' +
      escapeHtml(t('about.tokenNote')) +
      '<br><br>' +
      escapeHtml(t('about.exportHint'));
  } catch (_) {
    /* 忽略 */
  }

  // 签名行是拼出来的 DOM，跟 aboutBox 一起刷新
  renderSignature();
}

/* --------------------------------------------------------------------------
   签名行（需求 6 / 需求 9）
   --------------------------------------------------------------------------
   需求 9 要求「幻凡ss」和「hfanss.com」都能点，直接打开 hfanss.com。
   所以这里不能用 data-i18n 整体覆盖 textContent —— 那样 <a> 会被冲掉。
   改成每次语言切换时重新拼一次 DOM，两个链接都由 openExternal 打开
   （在 Electron 里用 <a target="_blank"> 会被 setWindowOpenHandler 拦，
   虽然也走 openExternal，但走 IPC 更直接、也不依赖 window.open 的配置）。
   -------------------------------------------------------------------------- */
function renderSignature() {
  const box = el.aboutSign || $('aboutSign');
  if (!box) return;

  const SITE = 'https://hfanss.com';

  box.replaceChildren();

  /* 两行：第一行「仅供学习交流　数据仅存于此浏览器」，第二行「by 幻凡ss（hfanss.com）」 */
  const appendLine = (text, cls) => {
    const line = document.createElement('span');
    line.className = 'sign-line' + (cls ? ' ' + cls : '');
    line.textContent = text;
    box.appendChild(line);
    return line;
  };

  appendLine(t('about.sign.line1') + '　' + t('about.sign.line2'));

  const byLine = appendLine('', 'sign-line-by');
  const by = document.createElement('span');
  by.textContent = t('about.sign.by');
  byLine.appendChild(by);

  /* 作者名 + 括号里的网址，两处都能点。
     用 button 语义的 <a href> 但阻止默认跳转，统一走 openExternal。 */
  const author = document.createElement('a');
  author.className = 'sign-link';
  author.href = SITE;
  author.textContent = t('about.sign.author');
  author.title = SITE;
  byLine.appendChild(author);

  const open = document.createElement('span');
  open.textContent = '（';
  byLine.appendChild(open);

  const site = document.createElement('a');
  site.className = 'sign-link';
  site.href = SITE;
  site.textContent = t('about.sign.site');
  site.title = SITE;
  byLine.appendChild(site);

  const close = document.createElement('span');
  close.textContent = '）';
  byLine.appendChild(close);

  for (const a of [author, site]) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      window.api.openExternal(SITE);
    });
  }
}

/* ==========================================================================
   维护操作：清空缓存 / 备份配置 / 导入配置（需求 4）
   ========================================================================== */

async function onClearCache() {
  /* 这是不可撤销的操作，所以要用户**主动勾选**才能点确定。
     按钮默认禁用，勾上才亮 —— 比单纯弹个「确定/取消」更能防误触。 */
  const res = await openModal({
    tone: 'danger',
    title: t('dlg.clearCache.title'),
    sub: t('dlg.clearCache.sub'),
    body: escapeHtml(t('dlg.clearCache.body')),
    okText: t('dlg.clearCache.ok'),
    check: { label: t('dlg.clearCache.remember'), default: false, require: true }
  });
  if (!res.ok || !res.checked) return;

  const r = await window.api.clearCache({ full: true });
  if (!r || !r.ok) {
    toast(t('toast.backupFail', { msg: (r && r.error) || '?' }), 'err', 4000);
    return;
  }

  // 内存里的东西也一并清干净，然后回到「未配置」状态
  state.images = [];
  state.view = [];
  state.selected.clear();
  state.chips = [];
  state.activeDir = '';
  state.keyword = '';
  state.page = 1;
  state.lastSyncAt = null;
  bumpDataVersion();

  el.searchInput.value = '';
  el.searchClear.hidden = true;
  el.inpRepo.value = '';
  el.inpBranch.value = 'main';
  el.inpToken.value = '';
  renderTokenState();

  // 配置被清了，owner/token 都没了 → 主界面回到引导页
  state.config = await window.api.getConfig().catch(() => ({ owner: '', repo: '' }));
  rebuildDirs();
  renderGrid();
  renderRepoChip();
  renderSyncTime();
  setNetDot(null);
  setStatusKey('status.waitConfig');

  toast(t('toast.cacheCleared'), 'ok', 3200);
}

async function onBackupConfig() {
  const r = await window.api.backupConfig();
  if (!r) return;
  if (r.canceled) { toast(t('toast.backupCancel'), 'info', 1600); return; }
  if (!r.ok) { toast(t('toast.backupFail', { msg: r.error || '?' }), 'err', 4200); return; }
  toast(t('toast.backupOk'), 'ok', 2200);
}

async function onImportConfig() {
  const ok = await confirmDialog({
    tone: 'warn',
    title: t('dlg.import.title'),
    sub: t('dlg.import.sub'),
    body: escapeHtml(t('dlg.import.body')),
    okText: t('dlg.import.ok')
  });
  if (!ok) return;

  const r = await window.api.importConfig();
  if (!r) return;
  if (r.canceled) { toast(t('toast.importCancel'), 'info', 1600); return; }
  if (!r.ok) { toast(t('toast.importFail', { msg: r.error || '?' }), 'err', 4400); return; }

  if (r.tokenOk === false) {
    toast(t('toast.importTokenBad'), 'warn', 6000);
  } else {
    toast(t('toast.importOk'), 'ok', 2000);
  }

  // 配置整体换了，最稳的做法是重载界面：语言 / 主题 / 表单 / 列表全部重来一遍。
  // 比手工逐个字段同步可靠得多，也不会有漏掉的状态。
  setTimeout(() => {
    closeDrawer();
    reloadApp();
  }, 700);
}

/* 单独抽出来是为了让自动化测试能替换掉（location.reload 会把测试窗口的
   渲染帧销毁，测试就没法继续断言了）。 */
function reloadApp() {
  location.reload();
}

/* ==========================================================================
   全屏：点顶部空白处退出（需求 3）
   --------------------------------------------------------------------------
   问题：进全屏后 Windows 会把标题栏一起藏掉，应用里没有任何「退出全屏」
   的视觉入口 —— 用户只能靠 F11 或者 Esc（而 Electron 默认不绑 Esc）。
   需求要求「点最上面的空白处能退出」。

   实现要点：
     1. 顶栏整体是 -webkit-app-region: drag，拖拽区和点击区是互斥的 ——
        在 drag 区域上，DOM 收不到 click 事件。所以不能直接给 .topbar 绑 click。
     2. 做法是在 topbar 上方叠一个「热区」，全屏时才显示、且设成 no-drag，
        这样它才能收到点击。
     3. 热区只覆盖真正的空白位置：品牌区、仓库标识、右侧按钮都不能被盖住，
        否则用户点「同步」会变成退出全屏。所以热区用 flex 夹在中间，
        并且给它显式的 no-drag。
     4. 非全屏时热区隐藏 —— 那时顶栏本来就是可拖拽的标题栏，
        点它不该有任何反应。
   ========================================================================== */

let isFullScreenUi = false;

function setFullScreenUi(on) {
  isFullScreenUi = Boolean(on);
  document.documentElement.classList.toggle('is-fullscreen', isFullScreenUi);

  /* 热区同时用 hidden 控制显隐：
     CSS 里是 html.is-fullscreen .fs-exit-hit:not([hidden]) 才 display:block，
     两条都做是为了「class 有了但 hidden 忘了摘」这种状态不会留下一个
     透明的点击层 —— 那会让用户在全屏时点到顶栏空白却毫无反应。 */
  const hit = $('fsExitHit');
  if (hit) hit.hidden = !isFullScreenUi;
}

function setupFullScreenExit() {
  const hit = $('fsExitHit');
  if (!hit) return;

  hit.addEventListener('click', async () => {
    if (!isFullScreenUi) return;
    try {
      await window.api.setFullScreen(false);
    } catch (_) { /* 主进程不可用时忽略 */ }
  });
}

/* ==========================================================================
   事件绑定
   ========================================================================== */
function setupEvents() {
  // 顶栏
  el.btnUpload.addEventListener('click', async () => {
    const files = await window.api.pickFiles();
    if (files.length) await doUpload(files);
  });

  el.btnSync.addEventListener('click', () => doSync({ manual: true }));
  el.btnSettings.addEventListener('click', openDrawer);

  // 语言分段控件
  el.langSwitch.addEventListener('click', async (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    const lang = btn.dataset.lang === 'en' ? 'en' : 'zh';
    if (lang === window.__lang) return;
    if (el.selLang) el.selLang.value = lang;
    await setLanguage(lang);
  });

  // 主题按钮
  el.btnTheme.addEventListener('click', async () => {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    if (el.selTheme) el.selTheme.value = next;
    await setTheme(next);
  });

  // 移动端折叠菜单里的双主题选项
  if (el.themeSwitchMobile) {
    el.themeSwitchMobile.addEventListener('click', async (e) => {
      const btn = e.target.closest('.seg');
      if (!btn) return;
      const next = btn.dataset.theme === 'dark' ? 'dark' : 'light';
      if (el.selTheme) el.selTheme.value = next;
      await setTheme(next);
    });
  }

  el.repoChip.addEventListener('click', () => {
    const c = state.config || {};
    if (c.owner && c.repo) {
      window.api.openExternal(`https://github.com/${c.owner}/${c.repo}`);
    } else {
      openDrawer();
    }
  });
  if (el.mobileRepo) el.mobileRepo.addEventListener('click', () => el.repoChip.click());

  el.btnPaste.addEventListener('click', refreshThumbnails);

  // 移动端：顶栏刷新按钮复用同一逻辑
  if (el.btnRefreshTop) el.btnRefreshTop.addEventListener('click', refreshThumbnails);

  // 移动端：折叠菜单
  if (el.btnMobileMenu && el.topbarMenu) {
    el.btnMobileMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = el.topbarMenu.classList.toggle('open');
      el.btnMobileMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    // 点击菜单里的任意功能后立即收起，避免遮住内容
    el.topbarMenu.addEventListener('click', (e) => {
      if (e.target.closest('button')) {
        el.topbarMenu.classList.remove('open');
        el.btnMobileMenu.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // 搜索
  const onSearch = debounce(() => {
    state.keyword = el.searchInput.value;
    el.searchClear.hidden = !state.keyword;
    state.page = 1;
    applyFilter();
  }, 180);
  el.searchInput.addEventListener('input', onSearch);

  el.searchClear.addEventListener('click', () => {
    el.searchInput.value = '';
    state.keyword = '';
    el.searchClear.hidden = true;
    state.page = 1;
    applyFilter();
    el.searchInput.focus();
  });

  // 目录筛选（委托）
  el.dirFilter.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.activeDir = chip.dataset.dir || '';
    state.page = 1;
    applyFilter();
  });

  // 移动端：文件夹下拉与桌面端 chips 共用同一筛选状态
  if (el.dirSelectMobile) {
    el.dirSelectMobile.addEventListener('click', (e) => {
      e.stopPropagation();
      const current = state.activeDir || '';
      const items = (el.dirSelectMobile._items || []).map((i) => ({
        value: i.value,
        label: i.label,
        selected: i.value === current
      }));
      openDropdown(el.dirSelectMobile, items, (value) => {
        state.activeDir = value || '';
        state.page = 1;
        applyFilter();
      });
    });
  }

  // 分页
  el.btnPrev.addEventListener('click', () => gotoPage(state.page - 1));
  el.btnNext.addEventListener('click', () => gotoPage(state.page + 1));

  el.pageSizeSwitch.addEventListener('click', async (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    await requestPageSize(Number(btn.dataset.size));
  });

  // 移动端：每页条数按钮 → 应用内选项弹窗（取消时 renderPager 会把文案还原）
  if (el.pageSizeSelectMobile) {
    el.pageSizeSelectMobile.addEventListener('click', choosePageSize);
  }

  // 选中操作
  el.btnSelAll.addEventListener('click', selectAllOnPage);
  el.btnSelClear.addEventListener('click', clearSelection);
  el.btnSelDelete.addEventListener('click', async () => {
    await batchDelete();
  });

  // 维护操作（需求 4）
  if (el.btnClearCache) el.btnClearCache.addEventListener('click', onClearCache);
  if (el.btnBackupConfig) el.btnBackupConfig.addEventListener('click', onBackupConfig);
  if (el.btnImportConfig) el.btnImportConfig.addEventListener('click', onImportConfig);

  // 抽屉
  // 通用下拉：滚动页面或按 Esc 时收起；下拉自己滚动不算
  window.addEventListener('resize', closeDropdown);
  document.addEventListener('scroll', (e) => {
    if (el.uiDropdown && el.uiDropdown.contains(e.target)) return;
    closeDropdown();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDropdown();
  }, true);

  el.drawerClose.addEventListener('click', closeDrawer);
  el.drawerMask.addEventListener('click', closeDrawer);
  if (el.aboutDetails) {
    el.aboutDetails.addEventListener('toggle', revealAboutPanel);
  }
  el.btnCancel.addEventListener('click', closeDrawer);
  el.btnVerify.addEventListener('click', onVerify);
  el.btnSaveConfig.addEventListener('click', onSaveConfig);
  el.btnWelcomeSettings.addEventListener('click', openDrawer);

  el.btnToggleToken.addEventListener('click', () => {
    const showing = el.inpToken.type === 'text';
    el.inpToken.type = showing ? 'password' : 'text';
    el.btnToggleToken.textContent = showing ? t('form.show') : t('form.hide');
  });

  // 抽屉里的语言/主题下拉——改了立刻生效，不用等保存
  el.selLang.addEventListener('change', async () => {
    const lang = el.selLang.value === 'en' ? 'en' : 'zh';
    if (lang !== window.__lang) await setLanguage(lang);
  });
  el.selTheme.addEventListener('change', async () => {
    const theme = el.selTheme.value === 'dark' ? 'dark' : 'light';
    if (theme !== state.theme) await setTheme(theme);
  });

  // 每页条数已移出设置面板，由底栏的分页控件直接控制（默认 10 条）。

  // 链接模板换了之后提示一下
  el.selCdn.addEventListener('change', () => {
    if (!state.config || !state.config.owner) return;
    const isRaw = !el.selCdn.value.includes('jsdelivr');
    if (isRaw) showVerify(null, t('verify.cdnSwitched'));
  });

  if (el.linkToken) el.linkToken.addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://github.com/settings/tokens?type=beta');
  });
  if (el.linkToken2) el.linkToken2.addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://github.com/settings/tokens?type=beta');
  });

  // 全局点击收起右键菜单 / 移动端折叠菜单
  window.addEventListener('click', (e) => {
    if (!e.target.closest('#ctxMenu')) hideContextMenu();
    if (el.topbarMenu && !e.target.closest('#topbarMenu') && !e.target.closest('#btnMobileMenu')) {
      el.topbarMenu.classList.remove('open');
      if (el.btnMobileMenu) el.btnMobileMenu.setAttribute('aria-expanded', 'false');
    }
  });
  const closeMobileMenu = () => {
    if (!el.topbarMenu) return;
    el.topbarMenu.classList.remove('open');
    if (el.btnMobileMenu) el.btnMobileMenu.setAttribute('aria-expanded', 'false');
  };
  window.addEventListener('blur', hideContextMenu);
  window.addEventListener('resize', () => { hideContextMenu(); closeMobileMenu(); });
  window.addEventListener('scroll', closeMobileMenu, { passive: true });
  el.content.addEventListener('scroll', () => { hideContextMenu(); closeMobileMenu(); }, { passive: true });

  // 快捷键
  window.addEventListener('keydown', async (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    const tag = document.activeElement ? document.activeElement.tagName : '';
    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag);

    if (e.key === 'Escape') {
      hideContextMenu();
      if (isLightboxOpen()) { closeLightbox(); return; }
      if (isModalOpen()) return;   // 确认弹窗自己处理 Esc
      if (!el.drawer.hidden) closeDrawer();
      return;
    }
    /* 灯箱里用左右方向键翻图（不在输入框里时） */
    if (isLightboxOpen() && !inInput) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); return; }
    }
    if (e.key === 'F5') {
      e.preventDefault();
      doSync({ manual: true });
      return;
    }
    if (ctrl && e.key === ',') {
      e.preventDefault();
      openDrawer();
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      el.btnUpload.click();
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      el.searchInput.focus();
      el.searchInput.select();
      return;
    }
    // Ctrl+V 直接粘图上传（不在输入框里时）
    if (ctrl && e.key.toLowerCase() === 'v' && !inInput) {
      const has = await window.api.hasClipboardImage();
      if (has) {
        e.preventDefault();
        uploadFromClipboard();
      }
      return;
    }
    // 有选中时 Delete 批量删除
    if (e.key === 'Delete' && state.selected.size > 0 && !inInput) {
      e.preventDefault();
      await batchDelete();
    }
  });

  // 上传进度
  window.api.onUploadProgress((p) => {
    if (p.ok) {
      el.progressLabel.textContent = t('progress.done', { file: p.file });
    } else {
      el.progressLabel.textContent = t('progress.fail', { file: p.file });
    }
  });

  // 首启未配置 → 主进程通知打开设置
  window.api.onOpenSettings(() => openDrawer());

  // 原生菜单 / 托盘触发的动作
  if (window.api.onMenuUpload) {
    window.api.onMenuUpload(async () => {
      const files = await window.api.pickFiles();
      if (files.length) await doUpload(files);
    });
  }
  if (window.api.onMenuSync) {
    window.api.onMenuSync(() => doSync({ manual: true }));
  }

  // 主进程发来的关闭询问（需求 5）
  if (window.api.onAskClose) {
    window.api.onAskClose(onAskClose);
  }

  // 全屏状态变化：切一个 class 出来，让顶栏在全屏下多留一点可点区域
  if (window.api.onFullScreenChange) {
    window.api.onFullScreenChange((isFull) => setFullScreenUi(isFull));
  }

  // 大图预览灯箱
  setupLightbox();

  // 拖拽
  setupDragDrop();

  // 需求 3：全屏时点顶部空白处退出
  setupFullScreenExit();
}

/* 批量删除选中项 */
async function batchDelete() {
  const paths = Array.from(state.selected);
  if (paths.length === 0) return;

  const ok = await confirmDialog({
    tone: 'danger',
    title: t('dlg.delMany.title', { n: paths.length }),
    sub: t('dlg.delMany.sub'),
    body: escapeHtml(t('dlg.delMany.body')),
    okText: t('dlg.delMany.ok', { n: paths.length })
  });
  if (!ok) return;

  setStatusKey('status.deleting', { n: paths.length });
  let done = 0;
  const failed = [];
  el.btnSelDelete.disabled = true;

  for (const p of paths) {
    try {
      await window.api.deleteImage(p);
      state.images = state.images.filter((i) => i.path !== p);
      state.selected.delete(p);
      done++;
    } catch (err) {
      failed.push({ path: p, message: err.message });
    }
  }

  el.btnSelDelete.disabled = false;
  bumpDataVersion();
  rebuildDirs();
  applyFilter();

  if (done > 0) toast(t('toast.deletedN', { n: done }), 'ok');
  if (failed.length) toast(t('toast.deleteFailedN', { n: failed.length, msg: failed[0].message }), 'err', 4000);
  setStatusKey('status.deleteDone', { ok: done, total: paths.length });
}
/* ==========================================================================
   启动
   ========================================================================== */
async function bootstrap() {
  setupEvents();
  /* 弹窗的事件绑定（需求 1）。必须在任何 confirmDialog 之前调用 ——
     没有它的话弹窗的三个按钮（确定 / 取消 / 额外按钮）全是死的。 */
  setupModal();
  /* 需求 6：网格卡片尺寸要跟着窗口走，先把 observer 挂上，
     等首次 renderGrid 时 applyGridMetrics() 会算出具体高度。 */
  setupGridResize();

  /* 1) 配置与缓存都是本地读取，两项并行发起，省掉一次 IPC 往返。
        用 allSettled 让任一项失败都不影响另一项的处理（沿用原来各自的兜底）。 */
  const [configRes, cacheRes] = await Promise.all([
    window.api.getConfig().then((v) => ({ ok: true, v }), (err) => ({ ok: false, err })),
    window.api.getCache().then((v) => ({ ok: true, v }), (err) => ({ ok: false, err }))
  ]);

  // 配置决定语言 / 主题，必须先落地，避免闪一下中文再变英文
  if (configRes.ok) {
    state.config = configRes.v;
    state.pageSize = normalizePageSize(state.config.pageSize);
    window.__lang = state.config.language === 'en' ? 'en' : 'zh';
    applyTheme(state.config.theme || 'light');
  } else {
    toast(t('toast.configReadFail', { msg: configRes.err.message }), 'err');
    state.config = { owner: '', repo: '' };
    window.__lang = 'zh';
    state.pageSize = DEFAULT_PAGE_SIZE;
    applyTheme('light');
  }

  applyI18n();
  renderAbout();

  // 2) 立刻渲染本地缓存 —— 不等网络
  if (cacheRes.ok) {
    const cache = cacheRes.v;
    state.images = window.api.sortImages(cache.images);
    state.lastSyncAt = cache.syncedAt || null;
    bumpDataVersion();
    rebuildDirs();
    applyFilter();
    renderSyncTime();
    if (state.images.length > 0) {
      setStatusKey('status.cacheLoaded', { n: state.images.length });
    }
  } else {
    state.images = [];
    bumpDataVersion();
    applyFilter();
  }

  // 未配置 → 只显示引导，不做任何网络请求
  if (!state.config || !state.config.owner || !state.config.hasToken) {
    showOnly('welcome');
    setNetDot(null);
    setStatusKey('status.waitConfig');
    return;
  }

  // 3) 网络检测与同步并行发起，不再串行等待。
  //    旧的写法要等 checkNetwork() 返回才 doSync()，网络慢时首屏白等几百毫秒到数秒。
  //    现在缓存图片在上面已经渲染完，这里同时发出两个请求：
  //      · doSync()      —— 真正把最新数据拉回来（用户最关心的）
  //      · checkNetwork()—— 只用来更新网络状态点/状态栏文案
  //    两者互不阻塞；离线时 doSync() 自己会按失败路径显示缓存，不需要靠检测先拦截。
  setNetDot('checking');
  setStatusKey('status.checkingNet');

  const syncPromise = doSync({ manual: false });
  const netPromise = window.api.checkNetwork();

  const net = await netPromise.catch(() => null);
  if (net && !net.online) {
    setNetDot('offline');
    setStatusKey('status.netOffline');
    if (state.images.length === 0) {
      showOnly('empty');
      el.emptyText.textContent = t('empty.netFail');
    }
  } else if (net) {
    setNetDot('online');
    // 能连上但匿名额度用尽 → 仍可同步（我们有 token，走 5000/h 的额度）
    setStatusKey(net.rateLimited ? 'status.netOkToken' : 'status.netOk', { ms: net.latency });
  } else {
    setStatusKey('status.netCheckFail');
  }

  // 同步结果最终决定展示什么；doSync 内部已捕获错误，不会 reject
  await syncPromise;
}

// 渲染层就绪后启动
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}
