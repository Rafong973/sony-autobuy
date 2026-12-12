#!/usr/bin/env node
'use strict';
// 把 capture.js 抓到的凭证合并进多账号文件（data/.sony-accounts.json）
//
// 用法：
//   node save-account.js --input <captured.json> [--dir <工作目录>] [--name <账号名>] [--set-default]
//   node save-account.js --list [--dir <工作目录>]
//   node save-account.js --disable <账号名> [--dir <工作目录>]
//   node save-account.js --set-default <账号名> [--dir <工作目录>]
//   （也支持 --accounts <path> 直接指定账号文件，优先级高于 --dir）
//
// 规则：
//   - 按 nickname（或 --name）作为账号唯一标识：已存在则更新凭证（保留 enabled），不存在则新增
//   - 更新时只覆盖抓到的非空字段，避免把旧 token 洗掉
//   - 原子写入（tmp + rename），权限 600
//   - 输出只打印脱敏摘要，绝不打印 token 明文

const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
function has(name) { return argv.includes('--' + name); }

// 路径优先级：--accounts > --dir <工作目录> > SONY_AUTOBUY_DIR > ./sony-autobuy
const WORKDIR = path.resolve(opt('dir', process.env.SONY_AUTOBUY_DIR || path.join(process.cwd(), 'sony-autobuy')));
const DEFAULT_ACCOUNTS = path.join(WORKDIR, 'data', '.sony-accounts.json');
const accountsFile = path.resolve(opt('accounts', process.env.SONY_ACCOUNTS_FILE || DEFAULT_ACCOUNTS));

function mask(s) {
  if (!s) return '(空)';
  const t = String(s);
  return t.slice(0, 6) + '…(len=' + t.length + ')';
}
function readStore() {
  let raw;
  try { raw = fs.readFileSync(accountsFile, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { defaultAccount: '', accounts: [] };
    throw new Error('读不到账号文件 ' + accountsFile + '：' + e.message);
  }
  let store;
  try { store = JSON.parse(raw); }
  catch (e) { throw new Error('账号文件不是合法 JSON：' + e.message); }
  // 兼容：旧格式（单个 token 对象）或裸数组
  if (Array.isArray(store)) store = { defaultAccount: store[0] && store[0].name, accounts: store };
  if (!store.accounts || !Array.isArray(store.accounts)) throw new Error('账号文件缺少 accounts 数组');
  return store;
}
function writeStore(store) {
  const dir = path.dirname(accountsFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = accountsFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, accountsFile);
  try { fs.chmodSync(accountsFile, 0o600); } catch (e) { /* 忽略 */ }
}
function list() {
  const store = readStore();
  console.log('账号文件：' + accountsFile + '（' + store.accounts.length + ' 个账号，默认：' + (store.defaultAccount || '未设置') + '）');
  for (const a of store.accounts) {
    console.log([
      a.name + (a.name === store.defaultAccount ? ' ★默认' : ''),
      a.enabled === false ? '停用' : '启用',
      'nickname=' + (a.nickname || ''),
      'customerID=' + (a.customerID || ''),
      'id_token=' + mask(a.id_token),
      'refresh_token=' + mask(a.refresh_token),
      'updatedAt=' + (a.updatedAt || '')
    ].join(' | '));
  }
}
function fail(msg) { console.error('错误：' + msg); process.exit(1); }

try {
  if (has('list')) { list(); process.exit(0); }

  const store = readStore();
  if (!store.accounts.length) store.defaultAccount = store.defaultAccount || '';

  if (has('disable') || has('enable')) {
    const name = opt('disable', '') || opt('enable', '');
    const enable = has('enable');
    const hit = store.accounts.find(a => a.name === name);
    if (!hit) fail('账号不存在：' + name);
    hit.enabled = enable;
    hit.updatedAt = new Date().toISOString();
    writeStore(store);
    console.log('已' + (enable ? '启用' : '停用') + '账号：' + name);
    process.exit(0);
  }

  if (has('set-default') && !has('input')) {
    const name = opt('set-default', '');
    const hit = store.accounts.find(a => a.name === name);
    if (!hit) fail('账号不存在：' + name);
    if (hit.enabled === false) fail('账号已停用，不能设为默认：' + name);
    store.defaultAccount = name;
    writeStore(store);
    console.log('已设为默认账号：' + name);
    process.exit(0);
  }

  const inputFile = opt('input', '');
  if (!inputFile) fail('缺少 --input <captured.json>（或用 --list / --disable / --set-default）');
  let cap;
  try { cap = JSON.parse(fs.readFileSync(path.resolve(inputFile), 'utf8')); }
  catch (e) { fail('读不到抓取结果文件 ' + inputFile + '：' + e.message); }

  const t = cap.tokens || {};
  const idToken = String(t.id_token || '');
  const refreshToken = String(t.refresh_token || '');
  const accessToken = String(t.access_token || '');
  if (!idToken || !refreshToken) {
    fail('抓取结果缺少 id_token / refresh_token，请确认浏览器已登录索尼账号（matchedKeys=' +
      JSON.stringify(cap.matchedKeys || []) + '）');
  }

  const name = opt('name', '') || (cap.identity && cap.identity.nickname) || '';
  if (!name) fail('无法确定账号名：抓取结果里没有 nickname，请用 --name 指定');
  const customerID = opt('customer-id', '') || (cap.identity && cap.identity.customerID) || '';

  let hit = store.accounts.find(a => a.name === name);
  const isNew = !hit;
  if (!hit) {
    hit = { name: name, enabled: true, nickname: name };
    store.accounts.push(hit);
  }
  const now = new Date().toISOString();
  const patch = {
    id_token: idToken,
    refresh_token: refreshToken,
    nickname: name,
    token_type: t.token_type || 'bearer',
    updatedAt: now
  };
  if (accessToken) patch.access_token = accessToken;
  if (customerID) patch.customerID = customerID;
  Object.assign(hit, patch);

  if (has('set-default') || !store.defaultAccount) {
    if (hit.enabled !== false) store.defaultAccount = name;
  }
  writeStore(store);

  console.log('已' + (isNew ? '新增' : '更新') + '账号：' + name +
    (store.defaultAccount === name ? '（默认）' : ''));
  console.log('  id_token      = ' + mask(idToken));
  console.log('  refresh_token = ' + mask(refreshToken));
  console.log('  access_token  = ' + mask(accessToken));
  console.log('  customerID    = ' + (customerID || '(未提供)'));
  console.log('  账号总数       = ' + store.accounts.length + ' → ' + accountsFile);
} catch (e) {
  fail((e && e.message) || String(e));
}
