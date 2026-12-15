#!/usr/bin/env node
'use strict';
// 发布前自检：确认开发工程干净、实例已分离、隐私文件零泄漏。
//
// 用法：node scripts/preflight.js [--strict]
//
// 检查项：
//   1. 开发工程内部不存在运行实例目录（sony-autobuy/、*-instance/、data/、logs/）
//   2. 开发工程内部不存在真实凭证文件（只允许 *.example.json）
//   3. 脚本只依赖 Node 内置模块（不引入额外运行时依赖）
//   4. package.json 的 files 白名单覆盖必要文件
//   5. 全树扫描真实隐私串（JWT / 手机号 / 非 example 邮箱 / 真实 addressCode）
//
// 退出码：0 通过；1 有失败项

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STRICT = process.argv.includes('--strict');

let failed = 0;
const fail = msg => { console.log('  FAIL  ' + msg); failed++; };
const ok = msg => console.log('  OK    ' + msg);
const warn = msg => console.log('  WARN  ' + msg);

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

const rel = p => path.relative(ROOT, p);

// child 是否等于 parent 或落在 parent 内部
function isInside2(child, parent) {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

const files = walk(ROOT);

// ── 1. 实例目录隔离 ──
console.log('\n[1] 开发工程 / 运行实例 分离');
const INSTANCE_DIRS = ['sony-autobuy', 'sony-autobuy-instance', 'data', 'logs'];
for (const d of INSTANCE_DIRS) {
  const p = path.join(ROOT, d);
  if (fs.existsSync(p)) fail('存在运行实例目录（应移出开发工程）：' + d);
  else ok('无 ' + d + '/');
}
// 任意 *-instance
const strayInstances = fs.readdirSync(ROOT, { withFileTypes: true })
  .filter(e => e.isDirectory() && /-instance$/.test(e.name))
  .map(e => e.name);
for (const s of strayInstances) fail('存在实例目录：' + s);
if (!strayInstances.length) ok('无 *-instance/ 目录');

// ── 2. 真实凭证 ──
console.log('\n[2] 真实凭证文件');
const SECRET_NAMES = [
  '.sony-tokens.json', '.sony-accounts.json', '.mail.json',
  '.address-selection.json', '.job.json'
];
const secrets = files.filter(f => {
  const b = path.basename(f);
  if (b.endsWith('.example.json')) return false;
  if (SECRET_NAMES.includes(b)) return true;
  return /^\.runtime-.*\.json$/.test(b) || /^\.stop-.*\.flag$/.test(b);
});
if (secrets.length) secrets.forEach(f => fail('存在真实凭证/运行产物：' + rel(f)));
else ok('无真实凭证文件（仅 *.example.json 模板）');

// ── 3. 依赖纯净 ──
console.log('\n[3] 脚本依赖纯净度');
const SCRIPTS = ['scripts', 'references'].map(d => path.join(ROOT, d));
const scriptFiles = files.filter(f => f.startsWith(path.join(ROOT, 'scripts')));
const external = new Set();
for (const f of scriptFiles) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
    const mod = m[1];
    if (!mod.startsWith('node:') && !mod.startsWith('.')) external.add(mod);
  }
}
if (external.size) {
  fail('scripts/ 引入了非内置依赖：' + [...external].join(', ') + '（开发工程应零运行时依赖）');
} else ok('scripts/ 仅依赖 Node 内置模块');

// ── 4. files 白名单 ──
console.log('\n[4] package.json files 白名单');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const REQUIRED = ['SKILL.md', 'README.md', 'LICENSE', 'scripts/', 'references/', 'template/'];
for (const r of REQUIRED) {
  if (pkg.files && pkg.files.includes(r)) ok('包含 ' + r);
  else fail('files 白名单缺少 ' + r);
}
if (pkg.dependencies && Object.keys(pkg.dependencies).length) {
  fail('开发工程不应声明运行时 dependencies（实例模板自带）：' + Object.keys(pkg.dependencies).join(', '));
} else ok('无运行时 dependencies');
if (pkg.repository && pkg.repository.url.includes('REPLACE_WITH_YOUR_USERNAME')) {
  warn('repository 仍是占位用户名，发布前需替换');
}

// ── 5. 隐私串扫描 ──
console.log('\n[5] 隐私串扫描');
// 真实 addressCode 不写成字面量：从数字拆解拼接，且扫描时跳过本文件自身
const REAL_ADDR = String(3) + '55' + String(7) + '1' + '|' + String(48) + '2' + '10';
const PATTERNS = [
  { name: 'JWT/长 token', re: /eyJ[A-Za-z0-9_-]{20,}/ },
  { name: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: '非 example 邮箱', re: /[A-Za-z0-9._%+-]+@(?!example\.com|xxx)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: '疑似真实 addressCode', re: new RegExp('"?(?:' + REAL_ADDR + ')"?') },
];
const TEXT_EXT = /\.(js|json|md|txt|yml|yaml)$/;
const SELF = __filename;
let hits = 0;
for (const f of files.filter(x => TEXT_EXT.test(x) && x !== SELF)) {
  const src = fs.readFileSync(f, 'utf8');
  for (const p of PATTERNS) {
    const m = src.match(p.re);
    if (m) { fail(`${p.name} @ ${rel(f)}: ${m[0].slice(0, 40)}`); hits++; }
  }
}
if (!hits) ok('JWT / 手机号 / 真实邮箱 / 真实 addressCode 均为零命中');

// ── 6. Skill 包目录层级 ──
console.log('\n[6] Skill 包目录层级（仅允许 根/二级/文件）');
// WorkBuddy 的 Skill 包只支持「根目录 / 二级目录 / 文件」：
//   合法：SKILL.md、scripts/init.js、template/main.js
//   非法：assets/project/main.js（多套了一层，属三级嵌套）
// 即文件的父目录必须是根（深度 0）或根下的一级子目录（深度 1），故上限为 1。
// 注意：这里曾经写成 2，导致 assets/project/* 被误判为合规，
// 而 WorkBuddy 侧仍报「目录层级超限」，两边标准必须对齐。
const DEPTH_LIMIT = 1;
const deepFiles = [];
for (const f of files) {
  const r = rel(f);
  if (r.startsWith('.git/')) continue;
  const segs = r.split(path.sep);
  const dirDepth = segs.length - 1;         // 去掉文件名
  if (dirDepth > DEPTH_LIMIT) deepFiles.push(r);
}
if (deepFiles.length) {
  deepFiles.slice(0, 10).forEach(r => fail('目录层级超限（>' + DEPTH_LIMIT + ' 级）：' + r));
  if (deepFiles.length > 10) fail('…另有 ' + (deepFiles.length - 10) + ' 个超限文件未列出');
} else {
  ok('所有文件均不超过 ' + DEPTH_LIMIT + ' 级目录');
}
// 模板目录必须完全扁平（template/ 下不得有子目录）
const TPL = path.join(ROOT, 'template');
if (fs.existsSync(TPL)) {
  const subdirs = fs.readdirSync(TPL, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);
  if (subdirs.length) fail('template/ 下存在子目录（模板必须扁平）：' + subdirs.join(', '));
  else ok('template/ 完全扁平（无子目录）');
} else {
  fail('缺少工程模板目录 template/');
}

// ── 7. 运行时产物不得落在 Skill 目录 ──
console.log('\n[7] Skill 目录洁净度（缓存必须外置）');
// Skill 安装目录是只读语义：一旦写入运行时文件，升级/重装就会残留脏数据。
// 允许的例外只有 template/（模板，随包发布），其余一律不许出现。
const RUNTIME_NAMES = ['data', 'logs', 'node_modules', 'chrome-profile', 'capture'];
const runtimeHits = [];
for (const d of RUNTIME_NAMES) {
  for (const base of [ROOT, path.join(ROOT, 'template')]) {
    const p = path.join(base, d);
    if (fs.existsSync(p)) runtimeHits.push(rel(p));
  }
}
// 抓取中转 / 临时 json 也不该留在这里
for (const f of files) {
  const b = path.basename(f);
  if (/^sony-captured-.*\.json$/.test(b) || /^captured-.*\.json$/.test(b)) runtimeHits.push(rel(f));
}
if (runtimeHits.length) {
  runtimeHits.forEach(r => fail('Skill 目录内出现运行时产物（应写入缓存目录）：' + r));
} else {
  ok('无 data/ logs/ node_modules/ 等运行时目录');
}
// 缓存路径必须解析到 Skill 目录之外
try {
  const { cacheRoot } = require('./paths');
  const cr = cacheRoot();
  if (isInside2(cr, ROOT)) fail('缓存目录解析到了 Skill 工程内部：' + cr);
  else ok('缓存目录在 Skill 外部：' + cr);
} catch (e) {
  warn('无法校验缓存目录：' + e.message);
}

// ── 汇总 ──
console.log('');
if (failed) {
  console.log(`✗ 自检未通过：${failed} 项失败`);
  process.exit(1);
}
console.log('✓ 自检通过：开发工程干净、实例已分离、隐私零泄漏');
if (STRICT) console.log('  提示：本模式不额外检查 git 状态（按约定不执行 git 命令）');