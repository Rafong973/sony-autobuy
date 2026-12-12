#!/usr/bin/env node
'use strict';
// 配置目标商品与值守策略（写入工作目录的 config/prod.js、instance.json）。
//
// 用法：
//   node configure.js --dir <工作目录> --sku P12345678 --label EXAMPLE \
//        --max-amount 359 [--mode SETTLE|ORDER] [--interval 2] [--qty 1] [--name 自定义进程名]
//
// 参数可只给一部分：未给的沿用当前配置。可用 --show 只看当前配置。
// 安全约束：SKU 与金额护栏必填且校验；MODE 默认 SETTLE（不自动提交真实订单）。

const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const has = name => argv.includes('--' + name);
const DIR = path.resolve(opt('dir', path.join(process.cwd(), 'sony-autobuy')));
const PROD = path.join(DIR, 'config', 'prod.js');
const TEST = path.join(DIR, 'config', 'test.js');
const INSTANCE = path.join(DIR, 'instance.json');

function fail(msg) { console.error('配置失败：' + msg); process.exit(1); }
function js(v) { return JSON.stringify(v); }

function loadSafe(file, fallback) {
  try { return Object.assign({}, fallback, require(file)); }
  catch (e) { return Object.assign({}, fallback); }
}

function render(cfg) {
  return `'use strict';
// 由 Skill 的 configure.js 生成。手工改动会在下次 configure 时被覆盖。
module.exports = {
  ENV: 'prod',
  SKU: ${js(cfg.SKU)},
  LABEL: ${js(cfg.LABEL)},
  DESC: ${js(cfg.DESC || '')},
  MODE: ${js(cfg.MODE)},
  QTY: ${cfg.QTY},
  MAX_PAID_AMOUNT: ${cfg.MAX_PAID_AMOUNT},
  REQUIRE_INVOICE: ${!!cfg.REQUIRE_INVOICE},
  INTERVAL_SEC: ${cfg.INTERVAL_SEC},
  REFRESH_AHEAD_SEC: ${cfg.REFRESH_AHEAD_SEC || 120},
  NOTIFY: ${cfg.NOTIFY !== false},
  ERROR_BACKOFF_SEC: ${cfg.ERROR_BACKOFF_SEC || 15}
};
`;
}

function main() {
  if (!fs.existsSync(PROD)) fail('找不到 ' + PROD + '，请先运行 init.js');
  const cur = loadSafe(PROD, {
    SKU: '', LABEL: 'TARGET', DESC: '', MODE: 'SETTLE', QTY: 1,
    MAX_PAID_AMOUNT: 0, REQUIRE_INVOICE: false, INTERVAL_SEC: 2,
    REFRESH_AHEAD_SEC: 120, NOTIFY: true, ERROR_BACKOFF_SEC: 15
  });

  if (has('show')) {
    console.log('工作目录：' + DIR);
    console.log(JSON.stringify({ SKU: cur.SKU, LABEL: cur.LABEL, MODE: cur.MODE,
      QTY: cur.QTY, MAX_PAID_AMOUNT: cur.MAX_PAID_AMOUNT, INTERVAL_SEC: cur.INTERVAL_SEC }, null, 2));
    return;
  }

  const next = Object.assign({}, cur);
  if (has('sku')) next.SKU = opt('sku', '');
  if (has('label')) next.LABEL = opt('label', '');
  if (has('max-amount')) next.MAX_PAID_AMOUNT = Number(opt('max-amount', '0'));
  if (has('mode')) next.MODE = opt('mode', '').toUpperCase();
  if (has('interval')) next.INTERVAL_SEC = Number(opt('interval', '2'));
  if (has('qty')) next.QTY = Number(opt('qty', '1'));
  if (has('require-invoice')) next.REQUIRE_INVOICE = true;
  if (has('no-notify')) next.NOTIFY = false;

  // 校验：这些约束是防止抢错商品/触发风控的硬护栏
  if (!next.SKU || !/^[A-Za-z0-9_-]+$/.test(next.SKU)) fail('SKU 无效：' + JSON.stringify(next.SKU) + '（应形如 P12345678）');
  if (!next.LABEL) fail('LABEL 不能为空');
  if (!Number.isFinite(next.MAX_PAID_AMOUNT) || next.MAX_PAID_AMOUNT <= 0) {
    fail('MAX_PAID_AMOUNT 必须 > 0（实付上限护栏，防止抢错贵商品）');
  }
  if (!['CART', 'SETTLE', 'ORDER'].includes(next.MODE)) fail('MODE 只能是 CART / SETTLE / ORDER');
  if (!Number.isInteger(next.QTY) || next.QTY < 1) fail('QTY 必须是正整数');
  if (!Number.isFinite(next.INTERVAL_SEC) || next.INTERVAL_SEC < 1) {
    fail('INTERVAL_SEC 不得小于 1 秒（高频请求会触发 WAF 403）');
  }

  fs.writeFileSync(PROD, render(next), 'utf8');

  // 测试商品（可选）：换测试品只改这一项，其他保持安全模式
  if (has('test-sku')) {
    const t = loadSafe(TEST, { MODE: 'SETTLE' });
    t.SKU = opt('test-sku', '');
    if (has('test-label')) t.LABEL = opt('test-label', t.LABEL || 'TEST');
    t.MODE = 'SETTLE';
    if (!/^[A-Za-z0-9_-]+$/.test(t.SKU)) fail('测试 SKU 无效：' + t.SKU);
    const tRender = render(Object.assign({}, t, { ENV: 'test' })).replace("ENV: 'prod'", "ENV: 'test'");
    fs.writeFileSync(TEST, tRender, 'utf8');
  }

  // 实例名：用于 pm2 进程名隔离；默认由商品名生成
  let inst = { name: 'sony-autobuy', label: next.LABEL, sku: next.SKU };
  try { inst = Object.assign(inst, JSON.parse(fs.readFileSync(INSTANCE, 'utf8'))); } catch (e) { /* 首次运行 */ }
  if (has('name')) inst.name = opt('name', '');
  else if (!inst.name || inst.name === 'sony-autobuy') {
    inst.name = 'sony-' + String(next.LABEL).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sony-autobuy';
  }
  inst.label = next.LABEL;
  inst.sku = next.SKU;
  if (!/^[A-Za-z0-9_-]+$/.test(inst.name)) fail('实例名只能含字母/数字/下划线/连字符：' + inst.name);
  fs.writeFileSync(INSTANCE, JSON.stringify(inst, null, 2) + '\n', 'utf8');

  console.log('商品配置已写入：' + PROD);
  console.log(JSON.stringify({
    SKU: next.SKU, LABEL: next.LABEL, MODE: next.MODE, QTY: next.QTY,
    MAX_PAID_AMOUNT: next.MAX_PAID_AMOUNT, INTERVAL_SEC: next.INTERVAL_SEC,
    pm2Name: inst.name + '-prod / ' + inst.name + '-test'
  }, null, 2));
  if (next.MODE === 'ORDER') {
    console.log('');
    console.log('⚠ 当前为 ORDER 模式：有货将自动提交真实待支付订单（脚本不会代付款）。');
    console.log('   建议先用 SETTLE 验证链路：node configure.js --dir ' + DIR + ' --mode SETTLE');
  }
}

try { main(); }
catch (e) { fail((e && e.message) || String(e)); }
