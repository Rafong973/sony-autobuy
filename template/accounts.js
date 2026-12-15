'use strict';
// 多账号凭证存储（权限 600，不入库）
//
// 正式账号文件：data/.sony-accounts.json
// {
//   "defaultAccount": "账号A",
//   "accounts": [
//     {
//       "name": "账号A",            // 唯一标识，日志/告警/--account 用它
//       "enabled": true,            // false = 停用（不参与下单）
//       "nickname": "账号A",        // 提交订单时的 nickName，必须和账号真实昵称一致
//       "customerID": "0011223344",
//       "id_token": "...",
//       "refresh_token": "...",
//       "access_token": "...",
//       "token_type": "bearer"
//     },
//     { "name": "账号B", "enabled": true, "nickname": "账号B", "refresh_token": "..." }
//   ]
// }
//
// 兼容：若 .sony-accounts.json 不存在，则把旧的 data/.sony-tokens.json 当作唯一账号
//（name 取 nickname），首次刷新后会自动迁移写入新格式。
// 每个账号独立刷新、独立回写自己那一条，不会互相覆盖。

const fs = require('node:fs');
const path = require('node:path');

function resolveDataDir() {
  // 目录名判定，不依赖目录是否存在：
  //   实例  → 本文件在 src/，数据在 ../data/
  //   模板  → 本文件在工程根（扁平），数据在 ./data/
  return path.basename(__dirname) === 'src'
    ? path.join(__dirname, '..', 'data')
    : path.join(__dirname, 'data');
}
const DATA_DIR = resolveDataDir();
const ACCOUNTS_FILE = process.env.SONY_ACCOUNTS_FILE || path.join(DATA_DIR, '.sony-accounts.json');
const LEGACY_FILE = path.join(DATA_DIR, '.sony-tokens.json');

function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new Error('读不到账号文件 ' + file + '：' + e.message); }
  try { return JSON.parse(raw); }
  catch (e) { throw new Error('账号文件不是合法 JSON（' + file + '）：' + e.message); }
}

function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) { /* 忽略 */ }
}

function normalize(a, i) {
  if (!a || typeof a !== 'object') throw new Error('accounts[' + i + '] 不是对象');
  const name = a.name || a.nickname || ('account' + (i + 1));
  return Object.assign({}, a, { name: String(name), enabled: a.enabled !== false });
}

function loadStore() {
  if (fs.existsSync(ACCOUNTS_FILE)) {
    const raw = readJson(ACCOUNTS_FILE);
    const list = Array.isArray(raw.accounts) ? raw.accounts : (Array.isArray(raw) ? raw : null);
    if (!list || !list.length) throw new Error('账号文件 ' + ACCOUNTS_FILE + ' 里没有 accounts');
    const all = list.map(normalize);
    const names = new Set();
    for (const a of all) {
      if (names.has(a.name)) throw new Error('账号名重复：' + a.name + '（name 必须唯一）');
      names.add(a.name);
    }
    const def = raw.defaultAccount || ((all.find(a => a.default) || {}).name) || all[0].name;
    if (!names.has(def)) throw new Error('defaultAccount 指向不存在的账号：' + def);
    return { defaultAccount: def, accounts: all };
  }

  if (fs.existsSync(LEGACY_FILE)) {
    const t = readJson(LEGACY_FILE);
    const name = String(t.name || t.nickname || 'default');
    return {
      defaultAccount: name,
      accounts: [Object.assign({}, t, { name: name, enabled: true, default: true })]
    };
  }

  throw new Error('找不到账号文件 ' + ACCOUNTS_FILE + '，也找不到兼容文件 ' + LEGACY_FILE);
}

module.exports = {
  ACCOUNTS_FILE,
  loadStore,
  listAccounts() { return loadStore().accounts; },
  listEnabled() { return loadStore().accounts.filter(a => a.enabled !== false); },
  defaultName() { return loadStore().defaultAccount; },
  getAccount(name) {
    const store = loadStore();
    const n = name || store.defaultAccount;
    const hit = store.accounts.find(a => a.name === n);
    if (!hit) throw new Error('账号 ' + n + ' 不存在，请检查 ' + ACCOUNTS_FILE);
    return hit;
  },
  // 同步读-改-写：Node 单线程下天然原子，多账号并发刷新不会互相覆盖
  updateAccount(name, patch) {
    const store = loadStore();
    const idx = store.accounts.findIndex(a => a.name === name);
    if (idx < 0) throw new Error('账号 ' + name + ' 不存在，无法更新凭证');
    store.accounts[idx] = Object.assign({}, store.accounts[idx], patch, { updatedAt: new Date().toISOString() });
    writeJson(ACCOUNTS_FILE, store); // 兼容模式下这一步顺带完成迁移
    return store.accounts[idx];
  }
};
