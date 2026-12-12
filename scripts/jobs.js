#!/usr/bin/env node
'use strict';
// 值守任务登记：把「抢哪个商品、用什么配置、工程在哪个目录」记成一份可长期查阅的配置。
// 目的：后续用户只说「继续抢购 MDR-3R」时，能按商品名/SKU 找回目录并重启值守，
//       而不是靠人记路径、靠 Agent 猜目录。
//
// 用法：
//   node jobs.js save   --dir <工作目录> [--url <商品链接>] [--env prod|test] [--json]
//   node jobs.js list   [--json]
//   node jobs.js find   --query "<商品名 / SKU / 任务名>" [--json]
//   node jobs.js remove --query "<...>" | --dir <工作目录> [--json]
//   node jobs.js paths
//
// 存储（两层，各有分工）：
//   <工作目录>/data/.job.json      该任务的完整配置（权威副本，跟随工程走）
//   ~/.sony-autobuy/jobs.json      全局注册表，只存摘要，便于跨会话/跨目录查找
//   SONY_AUTOBUY_HOME 可覆盖全局目录（测试用）
//
// 安全：注册表与任务配置只存路径、商品名、SKU、账号名，绝不写入任何 token / 授权码 / 手机号。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = process.env.SONY_AUTOBUY_HOME || path.join(os.homedir(), '.sony-autobuy');
const REGISTRY = path.join(HOME, 'jobs.json');

function argvOpt(name, fallback) {
  const argv = process.argv.slice(2);
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}

// ───────────────────────────── 基础读写 ─────────────────────────────
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJson(file, obj, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: mode || 0o600 });
}

function requireFresh(file) {
  try {
    delete require.cache[require.resolve(file)];
    return require(file);
  } catch (e) { return null; }
}

function jobFile(dir) { return path.join(dir, 'data', '.job.json'); }

function readRegistry() {
  const r = readJson(REGISTRY, null);
  if (!r || !Array.isArray(r.jobs)) return { version: 1, jobs: [] };
  return r;
}

function writeRegistry(reg) {
  const seen = new Set();
  const jobs = [];
  for (const j of reg.jobs) {
    if (!j || !j.dir) continue;
    const key = path.resolve(j.dir);
    if (seen.has(key)) continue;   // 同一目录只保留一条，避免重复登记
    seen.add(key);
    jobs.push(j);
  }
  writeJson(REGISTRY, { version: 1, updatedAt: new Date().toISOString(), jobs });
}

// ───────────────────────────── 心跳 / 存活判定 ─────────────────────────────
// 与 control.js state 保持同一口径：心跳超过 max(30s, 间隔×3+15s) 视为已退出。
function readRuntime(dir, env) {
  return readJson(path.join(dir, 'data', '.runtime-' + (env || 'prod') + '.json'), null);
}

function liveness(job) {
  const rt = readRuntime(job.dir, job.env);
  const intervalSec = Number(job.intervalSec) || (rt && rt.intervalSec) || 2;
  const grace = Math.max(30, intervalSec * 3 + 15);
  if (!rt) return { alive: false, reason: '从未启动或已清理', status: 'idle', runtime: null, grace };
  if (rt.status === 'stopped') return { alive: false, reason: '已停止', status: 'stopped', runtime: rt, grace };
  if (rt.status === 'crashed') return { alive: false, reason: '异常退出', status: 'crashed', runtime: rt, grace };
  const ageSec = Math.round((Date.now() - Date.parse(rt.updatedAt || rt.startedAt || 0)) / 1000);
  if (!Number.isFinite(ageSec)) return { alive: false, reason: '心跳时间无效', status: 'unknown', runtime: rt, grace };
  if (ageSec > grace) return { alive: false, reason: '心跳已 ' + ageSec + 's 未更新（> ' + grace + 's）', status: 'stale', runtime: rt, grace };
  return { alive: true, reason: '', status: 'running', runtime: rt, grace };
}

// ───────────────────────────── 构建任务记录 ─────────────────────────────
function buildJob(dir, extra) {
  const abs = path.resolve(dir);
  const inst = readJson(path.join(abs, 'instance.json'), {});
  const prod = requireFresh(path.join(abs, 'config', 'prod.js')) || {};
  const env = (extra && extra.env) || 'prod';
  const cfgFile = env === 'prod' ? 'prod' : 'test';
  const cfg = env === 'prod' ? prod : (requireFresh(path.join(abs, 'config', cfgFile + '.js')) || prod);

  // 账号只记名字，绝不含凭证
  const accStore = readJson(path.join(abs, 'data', '.sony-accounts.json'), {});
  const accounts = (accStore.accounts || [])
    .filter(a => a && a.name && a.enabled !== false)
    .map(a => a.name);

  // 地址选择只记 addressCode，不含收件人/手机/详细地址
  const addrSel = readJson(path.join(abs, 'data', '.address-selection.json'), {});
  const addresses = {};
  for (const k of Object.keys(addrSel || {})) {
    const v = String(addrSel[k] || '').trim();
    if (v) addresses[k] = v;
  }

  const name = inst.name || 'sony-autobuy';
  const label = cfg.LABEL || inst.label || '';
  const sku = cfg.SKU || inst.sku || '';
  const prev = readJson(jobFile(abs), {});

  return {
    id: name,
    name,
    label,
    sku,
    dir: abs,
    url: (extra && extra.url) || inst.url || prev.url || '',
    env,
    mode: cfg.MODE || prev.mode || 'SETTLE',
    maxAmount: Number(cfg.MAX_PAID_AMOUNT) || prev.maxAmount || 0,
    intervalSec: Number(cfg.INTERVAL_SEC) || prev.intervalSec || 2,
    qty: Number(cfg.QTY) || prev.qty || 1,
    accounts,
    addresses,
    createdAt: prev.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastStartedAt: prev.lastStartedAt || ''
  };
}

// ───────────────────────────── 命令实现 ─────────────────────────────
function cmdSave(opts) {
  const dir = path.resolve(opts.dir || path.join(process.cwd(), 'sony-autobuy'));
  if (!fs.existsSync(path.join(dir, 'config', 'prod.js'))) {
    return fail('找不到 ' + path.join(dir, 'config', 'prod.js') + '，请先运行 init.js 与 configure.js');
  }
  const job = buildJob(dir, opts);
  if (!job.sku) return fail('商品 SKU 为空，请先用 configure.js --sku 配置商品');

  writeJson(jobFile(job.dir), job, 0o600);

  const reg = readRegistry();
  reg.jobs = reg.jobs.filter(j => path.resolve(j.dir) !== job.dir);
  reg.jobs.push({
    id: job.id, name: job.name, label: job.label, sku: job.sku, dir: job.dir,
    url: job.url, env: job.env, mode: job.mode, intervalSec: job.intervalSec,
    accounts: job.accounts, updatedAt: job.updatedAt
  });
  writeRegistry(reg);

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, job, registry: REGISTRY }, null, 2));
    return 0;
  }
  console.log('值守任务已登记：' + job.label + ' · ' + job.sku + ' · ' + job.mode + ' · 间隔 ' + job.intervalSec + 's');
  console.log('  任务名  ' + job.id);
  console.log('  工程    ' + job.dir);
  if (job.url) console.log('  商品页  ' + job.url);
  console.log('  账号    ' + (job.accounts.length ? job.accounts.join('、') : '（未登记，下单前需先加账号）'));
  const addrCount = Object.keys(job.addresses).length;
  console.log('  地址    ' + (addrCount ? addrCount + ' 个账号已选' : '（未选，启动前需在地址对话框选定）'));
  console.log('  登记表  ' + REGISTRY);
  console.log('');
  console.log('以后说「继续抢购 ' + (job.label || job.sku) + '」即可找回并重启这个任务。');
  return 0;
}

function summarize(job) {
  const live = liveness(job);
  return {
    id: job.id, label: job.label, sku: job.sku, dir: job.dir, env: job.env,
    mode: job.mode, intervalSec: job.intervalSec,
    alive: live.alive, status: live.status,
    checks: live.runtime ? live.runtime.checks : 0,
    ordersPlaced: live.runtime ? live.runtime.ordersPlaced : 0,
    lastEvent: live.runtime ? (live.runtime.lastEvent || '') : live.reason,
    updatedAt: live.runtime ? live.runtime.updatedAt : '',
    lastStartedAt: job.lastStartedAt || '',
    accounts: job.accounts || []
  };
}

function cmdList(opts) {
  const reg = readRegistry();
  const items = reg.jobs.map(j => summarize(j));
  if (opts.json) { console.log(JSON.stringify({ ok: true, registry: REGISTRY, jobs: items }, null, 2)); return 0; }
  if (!items.length) {
    console.log('还没有登记过值守任务。');
    console.log('配置好商品后运行：node jobs.js save --dir <工作目录> --url <商品链接>');
    return 0;
  }
  console.log('已登记的值守任务（' + items.length + ' 个）');
  for (const it of items) {
    const st = it.alive ? '运行中' : (it.status === 'stopped' ? '已停止' : (it.status === 'crashed' ? '异常退出' : '未运行'));
    console.log('');
    console.log('  [' + st + '] ' + (it.label || '?') + ' · ' + it.sku + ' · ' + it.mode + ' · 间隔 ' + it.intervalSec + 's');
    console.log('    任务名 ' + it.id + ' · 工程 ' + it.dir);
    if (it.alive || it.checks) {
      console.log('    已查 ' + it.checks + ' 轮 · 累计 ' + it.ordersPlaced + ' 单' + (it.lastEvent ? ' · ' + it.lastEvent : ''));
    }
  }
  console.log('');
  console.log('重启某个任务：说「继续抢购 <商品名>」，或 node control.js --dir <工程> daemon');
  return 0;
}

function matchJobs(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const reg = readRegistry();
  const score = (j) => {
    const fields = [j.label, j.sku, j.id, j.name, path.basename(j.dir), j.url].map(v => String(v || '').toLowerCase());
    let best = 0;
    if (fields.some(f => f === q)) best = 100;
    else if (fields.some(f => f.includes(q))) best = 60;
    else if (q.includes(String(j.label || '').toLowerCase()) && j.label) best = 40;
    return best;
  };
  return reg.jobs.map(j => ({ job: j, score: score(j) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(x => x.job);
}

function cmdFind(opts) {
  const query = opts.query;
  if (!query) return fail('缺少 --query，例如：--query "MDR-3R"');
  const hits = matchJobs(query);
  if (opts.json) {
    console.log(JSON.stringify({
      ok: hits.length === 1, query, count: hits.length,
      match: hits.length === 1 ? summarize(hits[0]) : null,
      candidates: hits.map(j => summarize(j))
    }, null, 2));
    return hits.length === 1 ? 0 : (hits.length ? 3 : 1);
  }
  if (!hits.length) {
    console.log('没有找到与「' + query + '」匹配的值守任务。');
    console.log('已登记的任务可用 `node jobs.js list` 查看；新商品请先配置并 save 登记。');
    return 1;
  }
  if (hits.length === 1) {
    const s = summarize(hits[0]);
    console.log('找到任务：' + s.label + ' · ' + s.sku);
    console.log('  任务名 ' + s.id + ' · 工程 ' + s.dir + ' · 模式 ' + s.mode + ' · 间隔 ' + s.intervalSec + 's');
    console.log('  状态   ' + (s.alive ? '运行中' : s.lastEvent || '未运行'));
    console.log('');
    console.log('重启：node control.js --dir ' + s.dir + ' --env ' + s.env + ' daemon');
    return 0;
  }
  console.log('「' + query + '」匹配到 ' + hits.length + ' 个任务，请指定更精确的商品名或 SKU：');
  for (const j of hits) console.log('  ' + j.label + ' · ' + j.sku + ' · ' + j.dir);
  return 3;
}

function cmdRemove(opts) {
  const reg = readRegistry();
  let removed = [];
  if (opts.dir) {
    const target = path.resolve(opts.dir);
    removed = reg.jobs.filter(j => path.resolve(j.dir) === target);
    reg.jobs = reg.jobs.filter(j => path.resolve(j.dir) !== target);
    try { fs.rmSync(jobFile(target), { force: true }); } catch (e) { /* 忽略 */ }
  } else if (opts.query) {
    const hits = matchJobs(opts.query);
    if (hits.length !== 1) return fail('删除需要唯一匹配，当前匹配 ' + hits.length + ' 个（可用 --dir 指定工程目录）');
    removed = hits;
    reg.jobs = reg.jobs.filter(j => path.resolve(j.dir) !== path.resolve(hits[0].dir));
    try { fs.rmSync(jobFile(hits[0].dir), { force: true }); } catch (e) { /* 忽略 */ }
  } else {
    return fail('请用 --query 或 --dir 指定要移除的任务');
  }
  writeRegistry(reg);
  if (opts.json) { console.log(JSON.stringify({ ok: true, removed: removed.map(j => ({ id: j.id, label: j.label, dir: j.dir })) }, null, 2)); return 0; }
  if (!removed.length) { console.log('没有匹配的任务，未做改动。'); return 0; }
  for (const j of removed) console.log('已从登记表移除：' + (j.label || j.id) + ' · ' + j.dir);
  console.log('（只删登记记录，工程目录与凭证未动）');
  return 0;
}

function fail(msg) { console.error(msg); return 2; }

function main() {
  const argv = process.argv.slice(2);
  const CMD = argv.find(a => ['save', 'list', 'find', 'remove', 'paths'].includes(a));
  const opts = {
    dir: argvOpt('dir', ''),
    url: argvOpt('url', ''),
    env: String(argvOpt('env', 'prod')).toLowerCase(),
    query: argvOpt('query', ''),
    json: argv.includes('--json')
  };
  if (!['prod', 'test'].includes(opts.env)) { console.error('--env 只能是 prod 或 test'); return 2; }

  switch (CMD) {
    case 'save': return cmdSave(opts);
    case 'list': return cmdList(opts);
    case 'find': return cmdFind(opts);
    case 'remove': return cmdRemove(opts);
    case 'paths':
      console.log('全局登记表：' + REGISTRY);
      console.log('单任务配置：<工作目录>/data/.job.json');
      return 0;
    default:
      console.error('缺少命令。可用：save / list / find / remove / paths');
      return 2;
  }
}

module.exports = { buildJob, readRegistry, REGISTRY, jobFile };

if (require.main === module) process.exit(main() || 0);