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
const TEMPLATE = path.join(SKILL_ROOT, 'assets', 'project');

// 判断 dir 是否落在开发工程内部（等于它本身或在它下面）
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveTarget() {
  if (opt('dir', null)) return path.resolve(opt('dir'));
  const candidate = path.resolve(process.cwd(), 'sony-autobuy');
  // 在开发工程里跑 init 时，别把实例生成进发布包
  if (isInside(candidate, SKILL_ROOT)) {
    return path.resolve(SKILL_ROOT, '..', 'sony-autobuy-instance');
  }
  return candidate;
}

const TARGET = resolveTarget();

const PRESERVE = new Set([
  'config/prod.js',
  'config/test.js',
  'instance.json',
  'data/.sony-accounts.json',
  'data/.mail.json',
  'data/.address-selection.json',
  'data/.job.json'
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

function main() {
  if (!fs.existsSync(TEMPLATE)) throw new Error('找不到内置工程模板：' + TEMPLATE);

  // 防呆：目标目录不能落在 Skill 开发工程内部，否则运行实例会混进发布包
  if (isInside(TARGET, SKILL_ROOT)) {
    throw new Error(
      '目标目录位于 Skill 开发工程内部，会污染发布包：' + TARGET +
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
    // npm 打包会剔除 .gitignore，模板以 _gitignore 存放，复制时还原点开头的文件名
    const dstRel = rel === '_gitignore' ? '.gitignore' : rel;
    const dst = path.join(TARGET, dstRel);
    if (PRESERVE.has(dstRel) && fs.existsSync(dst)) { preserved++; continue; }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATE, rel), dst);
    copied++;
  }

  // 邮件配置：不存在则给一份占位模板（用户填好后才发得出邮件）
  const mailDst = path.join(TARGET, 'data', '.mail.json');
  if (!fs.existsSync(mailDst)) {
    fs.copyFileSync(path.join(TEMPLATE, 'data', '.mail.example.json'), mailDst);
    fs.chmodSync(mailDst, 0o600);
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
  console.log('  1) 配置商品：node ' + path.join(SKILL_ROOT, 'scripts', 'configure.js') + ' --dir ' + TARGET + ' --sku <SKU> --label <名称> --max-amount <金额>');
  console.log('  2) 登录抓 token（浏览器手动登录，见 SKILL.md）');
  console.log('  3)（可选）填邮件配置：' + mailDst + ' —— 不填也能抢单，只是没有邮件通知');
  console.log('  4) 启动：node ' + path.join(SKILL_ROOT, 'scripts', 'control.js') + ' --dir ' + TARGET + ' --env prod daemon（由 Agent 后台任务运行；跨会话长期值守才用 start）');
}

try { main(); }
catch (e) { console.error('初始化失败：' + (e && e.message || e)); process.exit(1); }
