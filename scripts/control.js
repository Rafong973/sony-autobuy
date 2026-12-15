#!/usr/bin/env node
'use strict';
// 值守控制统一入口。
//
// 用法：
//   node control.js --dir <工作目录> [--env prod|test] <命令>
//
// 命令：
//   daemon      前台值守（不 daemonize、不脱离终端）——由 Agent 作为「后台任务」启动，
//               输出实时可见、可随时查询进度，进程退出即任务结束。这是默认值守方式。
//               启动前会自动把任务登记进值守配置（jobs.js save）。
//   state       读取值守心跳：还活着吗、跑到第几轮、当前库存、累计几单、最后一次错误
//   jobs        列出所有已登记的值守任务（含存活状态），跨目录聚合
//   find        按商品名 / SKU / 任务名查找已登记任务：--query "MDR-3R"
//   stop        优雅停止值守（写停止标志，值守进程 1 秒内自行退出）
//   start       用 pm2 启动长期值守（跨会话/关机重启场景才需要，默认不用）
//   stop-pm2    停止 pm2 值守
//   restart     pm2 重启
//   status      pm2 进程状态
//   logs        查看最近日志（不流式阻塞）
//   check       用默认账号查一次库存
//   address     启动前预检：检查所有账号是否设置了默认收货地址（脱敏，不修改）
//   address-list 列出每个账号的全部收货地址（含 addressCode，脱敏），供对话框展示让用户选择
//   address-set  保存地址选择：--selections '{"账号A":"10001"}'（每个账号选一个 addressCode）
//   token-info  查看所有账号凭证状态（脱敏，不刷新）
//   dry-run     走一遍查库存+生成结算单（不提交）
//   once        直接购买：查一次库存，有货即下一单后退出（不值守）
//   refresh     刷新所有账号 token（会轮转，勿与浏览器同时用）
//   mail-test   发一封测试邮件验证 SMTP
//   notify-test 发一条测试桌面弹窗，验证本机通知通道（macOS/Windows/Linux 跨平台）
//
// 说明：pm2 调用都会摘除 NODE_OPTIONS —— WorkBuddy 沙箱注入的 shim 会污染 pm2 daemon
//       导致其读配置时 broker 握手失败、启动即崩。直接用 pm2 命令可能踩这个坑。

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
// 工作目录：显式 --dir > SONY_AUTOBUY_DIR > 默认；落在 Skill 目录内会被自动改道
const { resolveWorkdir } = require('./paths');
const _wd = resolveWorkdir(opt('dir', null));
if (_wd.redirected) {
  console.error('注意：目标目录在 Skill 工程内（' + _wd.was + '），已自动改到 ' + _wd.dir);
}
const DIR = path.resolve(_wd.dir);
const ENV = String(opt('env', 'prod')).toLowerCase();
const SELECTIONS = opt('selections', '');
const QUERY = opt('query', '');
const URL_ARG = opt('url', '');
const COMMANDS = ['daemon', 'state', 'jobs', 'find', 'stop', 'start', 'stop-pm2', 'restart', 'status', 'logs', 'check', 'address', 'address-list', 'address-set', 'token-info', 'dry-run', 'once', 'refresh', 'mail-test', 'notify-test'];
// 只从已知命令里取，避免把 --dir 的路径值误当成命令
const CMD = argv.find(a => COMMANDS.includes(a));

if (!['prod', 'test'].includes(ENV)) {
  console.error('ENV 只能是 prod 或 test，收到：' + ENV);
  process.exit(2);
}

let inst = { name: 'sony-autobuy' };
try { inst = Object.assign(inst, JSON.parse(fs.readFileSync(path.join(DIR, 'instance.json'), 'utf8'))); }
catch (e) { console.warn('警告：读不到 instance.json，使用默认进程名'); }

const APP = (inst.name || 'sony-autobuy') + '-' + ENV;
const cleanEnv = Object.assign({}, process.env);
delete cleanEnv.NODE_OPTIONS;
const STATE_FILE = path.join(DIR, 'data', '.runtime-' + ENV + '.json');
const STOP_FILE = path.join(DIR, 'data', '.stop-' + ENV + '.flag');
const LOG_FILE = path.join(DIR, 'logs', 'autobuy-' + ENV + '.log');

function run(cmd, args, extraEnv, opts) {
  const o = opts || {};
  const r = spawnSync(cmd, args, {
    cwd: DIR,
    env: Object.assign({}, cleanEnv, extraEnv || {}),
    encoding: 'utf8',
    // 值守进程是长期任务，不能设超时；其余命令保留 60s 保护
    timeout: o.noTimeout ? undefined : 60000,
    stdio: o.inherit ? 'inherit' : 'pipe'
  });
  if (o.inherit) {
    if (r.error) console.error('执行错误：' + r.error.message);
    return r.status == null ? 1 : r.status;
  }
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  if (r.error) console.error('执行错误：' + r.error.message);
  return r.status == null ? 1 : r.status;
}

function main() {
  if (!CMD) {
    console.error('缺少命令。可用：' + COMMANDS.join(' / '));
    process.exit(2);
  }
  console.log('工程：' + DIR + ' · 环境：' + ENV + ' · 进程：' + APP);

  switch (CMD) {
    case 'daemon': {
      // 启动前先把任务登记进值守配置：即使用户之后只说「继续抢购 xxx」也能找回目录。
      // 登记失败不阻断值守（只告警），保证抢购本身不受影响。
      try {
        const args = [path.join(__dirname, 'jobs.js'), 'save', '--dir', DIR, '--env', ENV, '--json'];
        if (URL_ARG) args.push('--url', URL_ARG);
        const r = spawnSync(process.execPath, args, { cwd: DIR, env: cleanEnv, encoding: 'utf8', timeout: 20000 });
        if (r.status === 0) {
          let j = null;
          try { j = JSON.parse(r.stdout); } catch (e) { /* 忽略解析失败 */ }
          if (j && j.job) console.log('【值守任务已登记】' + j.job.label + ' · ' + j.job.sku + ' · 任务名 ' + j.job.id);
        } else {
          console.warn('提示：任务登记失败（不影响值守）：' + ((r.stderr || '') + (r.stdout || '')).trim().slice(0, 200));
        }
      } catch (e) {
        console.warn('提示：任务登记异常（不影响值守）：' + ((e && e.message) || e));
      }
      // 关键：stdio 继承，前台常驻、无超时。Agent 用后台任务启动它时，
      // 输出会实时写进任务日志，用户能看见「它在跑」，也能随时 state 查进度。
      return run('node', ['src/index.js'], { ENV: ENV, NODE_ENV: ENV, SONY_RUNNER: 'daemon' },
        { inherit: true, noTimeout: true });
    }
    case 'jobs':
      return run('node', [path.join(__dirname, 'jobs.js'), 'list'], {}, {});
    case 'find':
      if (!QUERY) { console.error('缺少 --query，例如：--query "MDR-3R"'); return 2; }
      return run('node', [path.join(__dirname, 'jobs.js'), 'find', '--query', QUERY], {}, {});
    case 'state': {
      let s = null;
      try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { /* 没跑过 */ }
      if (!s) {
        console.log('没有值守状态文件（从未启动过，或已被清理）：' + STATE_FILE);
        return 0;
      }
      const ageSec = Math.round((Date.now() - Date.parse(s.updatedAt || s.startedAt || 0)) / 1000);
      const alive = Number.isFinite(ageSec) && ageSec <= Math.max(30, (s.intervalSec || 2) * 3 + 15) && s.status !== 'stopped' && s.status !== 'crashed';
      console.log('【值守状态】' + (alive ? '运行中' : (s.status === 'stopped' ? '已停止' : '可能已退出/心跳超时')));
      console.log('  商品      ' + s.label + ' · ' + s.sku + ' · 模式 ' + s.mode + ' · 间隔 ' + s.intervalSec + 's');
      console.log('  启动时间  ' + s.startedAt + '（运行 ' + Math.round((Date.now() - Date.parse(s.startedAt)) / 1000) + 's）');
      console.log('  最后心跳  ' + s.updatedAt + '（' + (Number.isFinite(ageSec) ? ageSec + 's 前' : '未知') + '）');
      console.log('  已查轮数  ' + s.checks + ' · 累计下单 ' + s.ordersPlaced + ' 单' + (s.lastOrderCode ? ' · 最近订单 ' + s.lastOrderCode : ''));
      console.log('  当前库存  ' + (s.lastStock == null ? '未知' : s.lastStock + '（' + (s.lastStockMeaning || '') + '）'));
      console.log('  最近事件  ' + (s.lastEvent || '—'));
      if (s.lastError) console.log('  最近错误  ' + s.lastError);
      if (fs.existsSync(STOP_FILE)) console.log('  停止标志  已置位（值守进程将在 1s 内退出）');
      return alive ? 0 : 1;
    }
    case 'stop': {
      try { fs.mkdirSync(path.dirname(STOP_FILE), { recursive: true }); } catch (e) { /* 忽略 */ }
      fs.writeFileSync(STOP_FILE, String(Date.now()), 'utf8');
      console.log('已写停止标志：' + STOP_FILE);
      console.log('值守进程会在 1 秒内优雅退出（可再跑 state 确认 status=stopped）。');
      // 如果同时有 pm2 实例在跑，也一并停掉
      const pm = spawnSync('pm2', ['describe', APP], { cwd: DIR, env: cleanEnv, encoding: 'utf8', timeout: 20000 });
      if ((pm.stdout || '').includes(APP)) {
        console.log('检测到 pm2 实例，一并停止…');
        return run('pm2', ['stop', APP]);
      }
      return 0;
    }
    case 'start': {
      const envFlag = ENV === 'prod' ? 'production' : 'test';
      return run('pm2', ['start', 'ecosystem.config.js', '--env', envFlag, '--only', APP]);
    }
    case 'stop-pm2':
      return run('pm2', ['stop', APP]);
    case 'restart':
      return run('pm2', ['restart', APP]);
    case 'status':
      return run('pm2', ['describe', APP]);
    case 'logs': {
      // daemon 与 pm2 都会写 logs/autobuy-<env>.log；优先读文件（daemon 模式没有 pm2 日志）
      try {
        const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        console.log(lines.slice(-100).join('\n'));
        return 0;
      } catch (e) {
        return run('pm2', ['logs', APP, '--lines', '100', '--nostream']);
      }
    }
    case 'check':
      return run('node', ['src/index.js', '--check'], { ENV: ENV, NODE_ENV: ENV });
    case 'address':
      return run('node', ['src/index.js', '--check-address'], { ENV: ENV, NODE_ENV: ENV });
    case 'address-list':
      return run('node', ['src/index.js', '--list-addresses'], { ENV: ENV, NODE_ENV: ENV });
    case 'address-set':
      if (!SELECTIONS) { console.error('缺少 --selections，格式：--selections \'{"账号A":"10001"}\''); return 2; }
      return run('node', ['src/index.js', '--set-address', '--selections', SELECTIONS], { ENV: ENV, NODE_ENV: ENV });
    case 'token-info':
      return run('node', ['src/index.js', '--token-info'], { ENV: ENV, NODE_ENV: ENV });
    case 'dry-run':
      return run('node', ['src/index.js', '--dry-run'], { ENV: ENV, NODE_ENV: ENV });
    case 'once':
      return run('node', ['src/index.js', '--once'], { ENV: ENV, NODE_ENV: ENV });
    case 'refresh':
      return run('node', ['src/index.js', '--refresh'], { ENV: ENV, NODE_ENV: ENV });
    case 'mail-test':
      return run('node', ['src/index.js', '--test-mail'], { ENV: ENV, NODE_ENV: ENV });
    case 'notify-test':
      return run('node', ['src/index.js', '--test-notify'], { ENV: ENV, NODE_ENV: ENV });
    default:
      console.error('未知命令：' + CMD);
      return 2;
  }
}

process.exit(main() || 0);
