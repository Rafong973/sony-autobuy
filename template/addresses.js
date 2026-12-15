'use strict';
// 收货地址选择（每个账号一个选中的 addressCode，权限 600，不入库）
//
// 文件：data/.address-selection.json
// {
//   "账号A": "10001",   // 账号 A 下单时把结算单地址改成这个 addressCode
//   "账号B": "10002"
// }
//
// 设计：
// - 由 Skill 在选完 SKU 后弹出地址对话框，用户为每个账号挑地址，再写到这里。
// - 下单时 runOrder 生成结算单后调 modify-address 改成这里登记的 addressCode。
// - 没登记的账号回退到站点默认地址（保持向后兼容旧配置）。
// - 账号名与 accounts.js 的 name 对应；地址是账号绑定的，必须每个账号各自选。

const fs = require('node:fs');
const path = require('node:path');

// 数据目录：实例里本文件在 src/（上一级的 data/）；模板扁平时同级 data/。
function resolveDataDir() {
  // 目录名判定，不依赖目录是否存在：
  //   实例  → 本文件在 src/，数据在 ../data/
  //   模板  → 本文件在工程根（扁平），数据在 ./data/
  return path.basename(__dirname) === 'src'
    ? path.join(__dirname, '..', 'data')
    : path.join(__dirname, 'data');
}
const DATA_DIR = resolveDataDir();
const SELECTION_FILE = process.env.SONY_ADDRESS_FILE || path.join(DATA_DIR, '.address-selection.json');

function loadAll() {
  try {
    const raw = fs.readFileSync(SELECTION_FILE, 'utf8');
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch (e) {
    return {};
  }
}

function writeAll(obj) {
  const tmp = SELECTION_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, SELECTION_FILE);
  try { fs.chmodSync(SELECTION_FILE, 0o600); } catch (e) { /* 忽略 */ }
}

module.exports = {
  SELECTION_FILE,
  // 取某账号选中的 addressCode，没有则返回 ''
  getFor(name) {
    const v = loadAll()[String(name)];
    return v === undefined || v === null ? '' : String(v);
  },
  // 批量设置（整体覆盖）
  setAll(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('地址选择必须是对象：{账号名: addressCode}');
    const clean = {};
    Object.keys(obj).forEach(k => {
      const v = String(obj[k] || '').trim();
      if (v) clean[String(k)] = v;
    });
    writeAll(clean);
    return clean;
  },
  all() { return loadAll(); }
};
