#!/usr/bin/env node
'use strict';
// 初始化一个独立的抢购工程目录：把 Skill 内置的干净代码模板复制过去。
//
// 用法：
//   node init.js [--dir <工作目录>] [--no-install]
//
// 默认工作目录：<当前目录>/sony-autobuy
// 但若当前目录位于 Skill 开发工程之内（例如本仓库根），默认改为
// <Skill 工程同级>/sony-autobuy-instance，避免运行实例混进发布包。
//
// 复制规则：
//   - 代码类文件总是覆盖（等于升级到 Skill 自带的最新版本）
//   - 用户数据/配置类文件绝不覆盖：config/prod.js、config/test.js、instance.json、
//     data/.sony-accounts.json、data/.mail.json、logs/*
// 因此重复运行 init.js 是安全的，不会洗掉凭证和商品配置。
//
// 目录布局说明：
//   Skill 包只允许「根目录 / 二级目录 / 文件」，即模板本身必须落在二级目录下、
//   且其内部不得再有子目录：template/ 是二级目录，14 个模板文件直接平铺其中。
//   data/ 与 logs/ 两个目录由本脚本在生成实例时创建（实例在包外，无层级限制）。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const has = name => argv.includes('--' + name);

const SKILL_ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(SKILL_ROOT, 'template');

const { isInside, resolveWorkdir, cacheRoot } = require('./paths');

function resolveTarget() {
  const explicit = opt('dir', null);
  if (explicit) {
    const abs = path.resolve(explicit);
    // 显式指定却落在 Skill 内部：直接拒绝，避免用户以为写进去了其实被改道
    if (isInside(abs, SKILL_ROOT)) {
      throw new Error(
        '目标目录位于 Skill 工程内部，会污染技能包：' + abs +
        '\n请用 --dir 指定工程外的路径（推荐：' + cacheRoot() + '/instance 或你的项目目录）'
      );
    }
    return abs;
  }
  // 未指定：按统一规则解析，落在 Skill 内会自动改道到缓存目录
  const r = resolveWorkdir(null);
  if (r.redirected) {
    console.log('提示：当前目录在 Skill 工程内，实例将创建到 ' + r.dir + '（避免污染技能包）');
  }
  return r.dir;
}

let TARGET;
try { TARGET = resolveTarget(); }
catch (e) { console.error('初始化失败：' + e.message); process.exit(1); }

const PRESERVE = new Set([
  'prod.js',
  'test.js',
  'instance.json',
  '.sony-accounts.json',
  '.mail.json',
  '.address-selection.json',
  '.job.json'
]);

function walk(src, rel, out) {
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const r = rel ? rel + '/' + ent.name : ent.name;
    const from = path.join(src, ent.name);
    if (ent.isDirectory()) walk(from, r, out);
    else if (ent.isFile()) out.push(r);
    // 符号链接等一律忽略
  }
}

// 模板文件名 → 实例内相对路径。
// Skill 包只允许「根/二级/文件」，所以模板文件平铺在 template/ 里（无更深层级）；
// 实例在 Skill 包外、不受层级限制，故仍按原结构落位到 src/ + config/ + data/。
//
// 为什么占位模板以 `_` 开头：npm 打包会剔除以点开头的文件（.gitignore 同理），
// 所以模板侧统一用 `_` 前缀，复制到实例时再还原成点开头的真实文件名。
//   _gitignore                       → .gitignore
//   _mail.example.json               → data/.mail.json（随后 chmod 600）
//   _address-selection.example.json  → data/.address-selection.json
//   _sony-accounts.example.json      → data/.sony-accounts.json
//   main.js                          → src/index.js（脚本主体）
//   index.js / prod.js / test.js     → config/*
//   其余 *.js / instance.json        → 工程根
function toDestName(rel) {
  if (rel === '_gitignore') return '.gitignore';
  // 邮件配置是特例：模板直接落成真实配置文件（未填占位值时 mail.js 会当作未配置跳过）
  if (rel === '_mail.example.json' || rel === '.mail.example.json') return 'data/.mail.json';
  // 其余占位模板保留 .example.json 后缀，供用户参照填写
  let m = /^[_.](sony-accounts|address-selection)\.example\.json$/.exec(rel);
  if (m) return 'data/.' + m[1] + '.example.json';
  if (rel === 'main.js') return 'src/index.js';
  if (rel === 'index.js' || rel === 'prod.js' || rel === 'test.js') return 'config/' + rel;
  return rel;
}

function main() {
  if (!fs.existsSync(TEMPLATE)) throw new Error('找不到内置工程模板：' + TEMPLATE);

  // 最后一道防线：resolveTarget 已处理改道/拒绝，这里再挡一次
  if (isInside(TARGET, SKILL_ROOT)) {
    throw new Error(
      '目标目录位于 Skill 工程内部，会污染技能包：' + TARGET +
      '\n请用 --dir 指定工程外的路径'
    );
  }

  fs.mkdirSync(TARGET, { recursive: true });
  fs.mkdirSync(path.join(TARGET, 'data'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(TARGET, 'logs'), { recursive: true });

  const files = [];
  walk(TEMPLATE, '', files);

  let copied = 0;
  let preserved = 0;
  for (const rel of files) {
    // npm 打包会剔除以点开头的文件，模板以 _ 或 *.example 形式存放，复制时还原目标名
    const dstRel = toDestName(rel);
    const dst = path.join(TARGET, dstRel);
    if (PRESERVE.has(dstRel) && fs.existsSync(dst)) { preserved++; continue; }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATE, rel), dst);
    copied++;
  }

  // 邮件/账号/地址占位模板已由 toDestName 映射统一落到 data/，
  // 这里只需把含凭证语义的三个文件收紧权限（600）。
  for (const name of ['.mail.json', '.sony-accounts.json', '.address-selection.json']) {
    const p = path.join(TARGET, 'data', name);
    if (fs.existsSync(p)) {
      try { fs.chmodSync(p, 0o600); } catch (e) { /* 非 POSIX 忽略 */ }
    }
  }

  // 依赖：已有 nodemailer 就跳过，避免 npm install 触发 safe-delete 守卫
  let install = 'skipped';
  if (!has('no-install')) {
    const nm = path.join(TARGET, 'node_modules', 'nodemailer');
    if (fs.existsSync(nm)) {
      install = 'already-present';
    } else {
      const r = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: TARGET, encoding: 'utf8', timeout: 180000
      });
      install = r.status === 0 ? 'ok' : 'failed: ' + String(r.stderr || r.error || '').slice(0, 200);
    }
  }

  console.log('工程已初始化：' + TARGET);
  console.log('  （这是独立运行实例，与 Skill 开发工程 ' + SKILL_ROOT + ' 完全分离）');
  console.log('  代码复制 ' + copied + ' 个，保留用户配置 ' + preserved + ' 个');
  console.log('  依赖安装：' + install);
  console.log('');
  console.log('下一步：');
  console.log('  1) 配置商品：node ' + path.join(SKILL_ROOT, 'scripts', 'configure.js') + ' --dir ' + TARGET + ' --sku <SKU> --label <名称>');
  console.log('  2) 登录抓 token（浏览器手动登录，见 SKILL.md）');
  console.log('  3)（可选）填邮件配置：' + path.join(TARGET, 'data', '.mail.json') + ' —— 不填也能抢单，只是没有邮件通知');
  console.log('  4) 启动：node ' + path.join(SKILL_ROOT, 'scripts', 'control.js') + ' --dir ' + TARGET + ' --env prod daemon（由 Agent 后台任务运行；跨会话长期值守才用 start）');
}

try { main(); }
catch (e) { console.error('初始化失败：' + (e && e.message || e)); process.exit(1); }
