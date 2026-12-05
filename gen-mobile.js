const fs = require('fs');
const file = 'style.css';
let css = fs.readFileSync(file, 'utf8');

// 清掉上一轮生成的所有块（兼容旧版本只有中文注释的块），避免重复叠加
const legacy = '/* 移动端适配：只在这里改，PC 端的规则完全不动 */';
const starts = ['/* MOBILE-BASE-BEGIN */', '/* MOBILE-STRUCT-BEGIN */', '/* MOBILE-FONTS-BEGIN */', legacy]
  .map((s) => css.indexOf(s))
  .filter((i) => i >= 0);
if (starts.length) css = css.slice(0, Math.min(...starts));

// 从现有规则里提取所有 font-size，生成移动端放大 + 随宽度浮动的覆盖
const rules = [];
const re = /([^{}]+)\{([^{}]*)\}/g;
let m;
while ((m = re.exec(css))) {
  const sel = m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/\s+/g, ' ');
  const body = m[2];
  if (!sel || sel.startsWith('@') || /^(from|to|\d+%)$/.test(sel)) continue;
  const fm = /font-size:\s*([\d.]+)px(\s*!important)?\s*;/g;
  let f;
  let last = null;
  while ((f = fm.exec(body))) last = f;
  if (!last) continue;
  const n = parseFloat(last[1]);
  const imp = last[2] || '';
  const min = Math.round(n * 1.12 * 2) / 2;
  const max = Math.round(n * 1.55 * 2) / 2;
  const vw = (n * 0.03).toFixed(2);
  rules.push(`  ${sel} { font-size: clamp(${min}px, calc(${n}px + ${vw}vw), ${max}px)${imp}; }`);
}

// 桌面端基础规则：移动端专用控件默认隐藏，顶栏功能组保持原来的横向排列
const base = `
/* MOBILE-BASE-BEGIN */
.mobile-only,
.mobile-tool-row,
.pager-info-m,
.pager-size-select,
.sync-label-m,
.theme-switch-mobile { display: none; }
.topbar-menu { display: flex; align-items: center; gap: 6px; }

/* 设置抽屉：跟顶栏/分页一致的圆角、柔和底色与聚焦绿环 */
.drawer { border-radius: 14px 0 0 14px; }
.drawer-head { padding: 16px 18px; }
.drawer-head h2 { font-size: 16px; font-weight: 700; letter-spacing: .2px; }
.drawer-body { padding: 18px; }
.drawer-foot { padding: 12px 18px; }
.field { margin-bottom: 17px; }
.field label { margin-bottom: 7px; font-size: 12.5px; font-weight: 700; color: var(--text-sub); }
.field input,
.field select {
  height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  background: var(--bg-sub);
  box-shadow: 0 1px 2px rgba(0, 0, 0, .03);
}
.field select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 34px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2357534e' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 11px center;
}
.field input:focus,
.field select:focus {
  border-color: var(--primary);
  background: var(--bg-elev);
  box-shadow: 0 0 0 3px rgba(5, 150, 105, .12);
}
.field-hint { line-height: 1.6; }
/* MOBILE-BASE-END */
`;

const structural = `
/* MOBILE-STRUCT-BEGIN */
/* 移动端适配：只在这里改，PC 端的规则完全不动 */
@media (max-width: 768px) {
  :root {
    --topbar-h: 56px;
    --toolbar-h: 50px;
    --status-h: 0px;
  }
  body { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }

  /* 顶部：左 logo，右 菜单 / 刷新 / 上传 */
  .topbar { gap: 8px; padding: 0 12px; }
  .brand { gap: 7px; }
  .brand-name { display: inline; font-weight: 700; white-space: nowrap; }
  .repo-chip { display: none; }
  .topbar-actions { gap: 6px; margin-left: auto; }
  .topbar .divider-v { display: none; }
  .topbar .btn { height: 38px; padding: 0 9px; }
  .topbar .btn span { display: none; }
  .topbar-actions > #btnUpload span { display: inline; }
  .mobile-only { display: inline-flex !important; }
  #btnUpload { padding: 0 12px; }

  /* 顶部折叠菜单：语言 / 主题 / 同步 / 设置 */
  .topbar .topbar-menu {
    position: absolute;
    top: calc(var(--topbar-h) - 2px);
    right: 10px;
    z-index: 70;
    display: none;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    min-width: 156px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--bg-elev);
    box-shadow: var(--shadow-lg);
  }
  .topbar .topbar-menu.open { display: flex; }
  .topbar-menu .btn { width: 100%; height: 38px; justify-content: flex-start; }
  .topbar .topbar-menu .btn span { display: inline; }
  .topbar-menu .seg-group { width: 100%; height: 38px; }
  .topbar-menu .seg { height: 34px; flex: 1 1 0; }
  .topbar .topbar-menu .seg.active { background: var(--primary); color: #fff; box-shadow: none; }
  .topbar .topbar-menu #btnTheme { display: none; }
  .theme-switch-mobile { display: flex; }
  .topbar .topbar-menu #btnSync .sync-label-pc { display: none; }
  .topbar .topbar-menu #btnSync .sync-label-m { display: inline; }
  .topbar-menu .divider-v { display: none; }

  /* 第二行：左 仓库名 / 右 文件夹下拉 */
  .toolbar { gap: 8px; padding: 0 10px; }
  .toolbar > .search-wrap,
  .toolbar > .filter-group,
  .toolbar > .toolbar-right { display: none; }
  .mobile-tool-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    min-width: 0;
  }
  .mobile-repo {
    flex: 1 1 auto;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 62%;
    height: 36px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--bg-sub);
    box-shadow: 0 1px 3px rgba(0, 0, 0, .04);
    color: var(--text);
  }
  .mobile-repo-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: clamp(14px, calc(12.5px + 0.38vw), 20px);
    font-weight: 600;
  }
  .mobile-repo .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: var(--text-mute);
    transition: background .2s, box-shadow .2s;
  }
  .mobile-repo .dot.online { background: #22c55e; box-shadow: 0 0 0 3px rgba(34, 197, 94, .16); }
  .mobile-repo .dot.offline { background: #ef4444; box-shadow: 0 0 0 3px rgba(239, 68, 68, .14); }
  .mobile-repo .dot.checking { background: #f59e0b; animation: pulse 1.1s ease-in-out infinite; }

  .mobile-dir-wrap {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .mobile-dir-label {
    color: var(--text-sub);
    font-size: clamp(13px, calc(11.5px + 0.34vw), 18px);
    font-weight: 700;
    white-space: nowrap;
  }
  .mobile-dir-select {
    appearance: none;
    -webkit-appearance: none;
    max-width: 100%;
    height: 36px;
    padding: 0 32px 0 14px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    background-color: var(--bg-elev);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23059669' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 11px center;
    box-shadow: 0 2px 6px rgba(0, 0, 0, .05);
    color: var(--text);
    font-weight: 600;
    font-size: clamp(14px, calc(12.5px + 0.38vw), 20px);
  }
  .mobile-dir-select:focus,
  .pager-size-select:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(5, 150, 105, .14); }

  .content { padding: 12px; }
  .grid {
    /* 窄屏 1 列；屏宽足够时自动变 2 列，PC 端仍是固定 5 列 */
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
    gap: clamp(10px, 3vw, 18px);
  }
  .card-meta { height: 34px; padding: 7px 10px; }
  .card-sub { line-height: 20px; }
  .thumb-fallback { font-size: 14px; }
  .card-badge { top: 8px; left: 8px; }

  /* 整图优先：留白用图片近似色填充；三个操作按钮在手机上常驻 */
  .card-thumb {
    background-image: none !important;
    background-color: var(--thumb-fill, var(--bg-sub));
  }
  .card-thumb img { object-fit: contain; }
  .card-actions { opacity: 1; transform: none; }
  .card-act { height: 34px; }
  /* 移动端不需要多选：右上角勾选圈不再显示 */
  .card-pick { display: none !important; }

  /* 底栏：只留 上一页 / 当前页-总页数 / 下一页（左）和每页条数下拉（右） */
  .pager {
    height: auto;
    min-height: 56px;
    grid-template-columns: 1fr auto;
    gap: 8px;
    padding: 8px 12px;
    border-radius: 14px 14px 0 0;
    box-shadow: 0 -4px 18px rgba(0, 0, 0, .05);
  }
  .pager-left { display: none; }
  .pager-nav { justify-content: flex-start; min-width: 0; gap: 6px; }
  .pager-right { justify-content: flex-end; min-width: 0; }
  .pager-info, .pager-size, .pager-warn { display: none; }
  .pager-info-m {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 52px;
    height: 34px;
    padding: 0 12px;
    border-radius: 999px;
    background: var(--primary-soft);
    border: 1px solid var(--primary-line);
    color: var(--primary-hover);
    font-variant-numeric: tabular-nums;
    font-weight: 700;
    white-space: nowrap;
  }
  .pager-size-select {
    display: block;
    appearance: none;
    -webkit-appearance: none;
    height: 34px;
    padding: 0 30px 0 13px;
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    background-color: var(--bg-elev);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23059669' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 10px center;
    box-shadow: 0 2px 6px rgba(0, 0, 0, .05);
    color: var(--text);
    font-weight: 600;
    font-size: clamp(14px, calc(12.5px + 0.38vw), 20px);
  }
  .pager .btn-sm {
    height: 34px;
    padding: 0 13px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--bg-sub);
    color: var(--text);
    font-weight: 600;
  }
  .pager .btn-sm:disabled { opacity: .42; }
  .selzone { gap: 6px; }

  /* 最底部同步状态栏不显示 */
  .statusbar { display: none; }

  .drawer { width: 100%; max-width: 100%; top: 24px; border-radius: 16px 16px 0 0; }
  .drawer-body { padding: 18px 14px; }
  .field-row { grid-template-columns: 1fr; gap: 14px; }
  .field input, .field select { height: 44px; border-radius: 12px; }
  .drawer-foot { flex-wrap: wrap; padding: 10px 12px; }
  .drawer-foot .btn { flex: 1 1 auto; }
  .about-actions { flex-wrap: wrap; }
  .about-actions .btn { flex: 1 1 45%; }

  .lightbox { padding: 56px 12px 64px; }
  .lb-bar { height: 56px; padding: 0 12px; }
  .lb-btn { width: 38px; height: 38px; }
  .lb-delete { height: 38px; padding: 0 13px; }
}
/* MOBILE-STRUCT-END */
`;

const fontBlock = `
/* MOBILE-FONTS-BEGIN */
/* 由 gen-mobile.js 从 style.css 自动生成：所有字号随屏宽浮动并整体放大 */
@media (max-width: 768px) {
${rules.join('\n')}
}
/* MOBILE-FONTS-END */
`;

fs.writeFileSync(file, css.trimEnd() + '\n' + base + structural + fontBlock, 'utf8');
console.log('generated mobile font rules:', rules.length);
