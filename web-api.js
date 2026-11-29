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
