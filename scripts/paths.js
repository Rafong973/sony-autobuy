#!/usr/bin/env node
'use strict';
// 统一路径解析：区分「实例目录」与「缓存目录」。
//
// 设计原则（配合 Skill 安装场景）：
//   - Skill 自身目录始终只读，绝不落任何运行时文件
//   - 抢购实例的账号凭证（token）跟随实例，便于整体备份与迁移
//   - Chrome 用户配置这类「纯缓存」放系统缓存目录，可随时丢弃重建
//
// 缓存目录优先级：
//   --cache <dir>  >  $SONY_AUTOBUY_CACHE  >  平台默认
//
// 平台默认：
//   macOS   ~/Library/Caches/sony-autobuy
//   Windows %LOCALAPPDATA%\sony-autobuy\Cache
//   Linux   $XDG_CACHE_HOME/sony-autobuy 或 ~/.cache/sony-autobuy

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

function cacheRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.SONY_AUTOBUY_CACHE) return path.resolve(process.env.SONY_AUTOBUY_CACHE);

  const platform = process.platform;
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'sony-autobuy');
  }
  if (platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'sony-autobuy', 'Cache');
  }
  const xdg = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(xdg, 'sony-autobuy');
}

// 抓取结果的落盘中转目录（token 明文只在这里短暂存在，用完即删）
function captureDir(explicit) {
  return path.join(cacheRoot(explicit), 'capture');
}

// 确保目录存在，并收紧权限（凭证相关一律 700）
function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, mode: mode || 0o700 });
  try { fs.chmodSync(dir, mode || 0o700); } catch (e) { /* Windows 忽略 */ }
  return dir;
}

// 当前 CDP 调试端口：允许覆盖，默认 9222
function cdpPort() {
  return Number(process.env.SONY_AUTOBUY_CDP_PORT || 9222);
}

// 判断 child 是否等于 parent 或落在 parent 内部
function isInside(child, parent) {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

// Skill 自身目录（scripts/ 的上一级）
const SKILL_ROOT = path.resolve(__dirname, '..');

// 解析抢购实例的工作目录，并拒绝落到 Skill 目录内部。
// 背景：Agent 在 Skill 目录下执行命令时 process.cwd() 就是 Skill 目录，
// 若直接用它拼默认路径，会把 data/ logs/ 写进 Skill，升级时残留脏数据。
function resolveWorkdir(explicit) {
  const want = explicit
    || process.env.SONY_AUTOBUY_DIR
    || path.join(process.cwd(), 'sony-autobuy');

  const abs = path.resolve(want);
  if (isInside(abs, SKILL_ROOT)) {
    // 回退到「缓存的实例目录」而不是报错中断，保证 Agent 无需额外参数也能跑通
    const fallback = path.join(cacheRoot(), 'instance');
    return { dir: fallback, redirected: true, was: abs };
  }
  return { dir: abs, redirected: false, was: abs };
}

module.exports = {
  cacheRoot, captureDir, ensureDir, cdpPort,
  isInside, resolveWorkdir, SKILL_ROOT
};

// 允许直接运行以查看解析结果（排障用）
if (require.main === module) {
  console.log('Skill 目录   ' + SKILL_ROOT);
  console.log('缓存根目录   ' + cacheRoot());
  console.log('抓取中转     ' + captureDir());
  console.log('CDP 端口     ' + cdpPort());
  const w = resolveWorkdir();
  console.log('默认工作目录 ' + w.dir + (w.redirected ? '（已从 ' + w.was + ' 改道，避免写入 Skill）' : ''));
}
