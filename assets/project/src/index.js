#!/usr/bin/env node
/* 索尼商城独立抢单脚本（工程版 · 不依赖浏览器 / Node 22+ · 多账号）
 *
 * 目标商品由 ENV 环境变量决定，见 config/：
 *   ENV=prod（默认）→ 正式目标商品（由 configure.js 配置的 SKU）
 *   ENV=test        → 测试商品，仅用于验证脚本可用性
 *
 * 多账号：data/.sony-accounts.json（详见 src/accounts.js 顶部说明）
 *   - 查库存：固定用 defaultAccount（避免多账号无意义轮询）
 *   - 下单：对所有 enabled !== false 的账号【同时发起】完整下单链路，
 *     互不排队、互不等候；各自建结算单、各自校验、各自提交。
 *   - 某账号失败不影响其他账号；任一账号命中风控则本轮整体退避。
 *
 * 运行：
 *   node src/index.js --token-info          查看所有账号凭证状态（不打印 token 明文）
 *   node src/index.js --check-address       启动前预检：检查所有账号是否设置了默认收货地址
 *   node src/index.js --check               用默认账号查一次库存
 *   node src/index.js --check --account=xxx 指定账号查库存
 *   node src/index.js --dry-run             用默认账号查库存 + 生成结算单（不提交）
 *   node src/index.js --once                直接购买：查一次库存，有货即下一单后退出（不值守）
 *   node src/index.js --refresh             刷新所有账号 token（会轮转，别和浏览器同时用）
 *   node src/index.js                       常驻蹲守（Ctrl+C 停止）
 *     ↑ 推荐由 control.js daemon 启动：Agent 当后台任务跑，输出可见、可查进度；
 *       停止用 control.js stop（写停止标志，进程 1s 内优雅退出）
 *   pm2 start ecosystem.config.js --env prod（可选：仅需跨会话/重启后长期值守时用）
 *
 * 模式：CART 加购物车 | SETTLE 锁结算单（默认）| ORDER 自动提交待支付订单。
 *       支付必须本人完成，脚本不会也无法代付。
 *
 * 安全：浏览器页面与本脚本共用 refresh_token，任一方刷新都会使另一方失效，勿同时运行。
 * 接口均来自站点真实 JS（clientlib-ajax.js / clientlib-ajax-all.js / clientlib-getorder.js）。
 */
'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { CFG, ENV } = require('../config');
const accounts = require('./accounts');
const addresses = require('./addresses');
const mail = require('./mail');

// ───────────────────────────── 常量 ─────────────────────────────
const BASE_URL = 'https://nsp-capi.sonystyle.com.cn';
const TOKEN_URL = 'https://login.sonystyle.com.cn/api/sso/protocol/oidc/token';
const OIDC = {
  client_id: 'fPc8h776g3XvHLcHrxd523g9E1do4C3093L5',
  client_secret: 'F93EnAQ9FBz9',
  redirect_uri: 'https://www.sonystyle.com.cn/content/sonystyle/common/idaas_oidc.html'
};
const COMMON_HEADERS = {
  'Content-Type': 'application/json;charset=UTF-8',
  sourceType: 'aem',
  'x-channel-type': 'PC',
  'x-lang': 'zh_CN',
  'x-online-shop': 'OW-1',
  'x-tenant': 'AJ/YIM/woRTTVyssCtpIkw==',
  'x-site': 'O2_DTC',
  'x-currency': 'CNY'
};

// ───────────────────────────── 参数解析 ─────────────────────────────
const argv = process.argv.slice(2);
const flags = new Set(argv.filter(a => a.startsWith('--') && !a.includes('=')));
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (!hit) return fallback;
  const v = hit.slice(name.length + 3);
  return v === '' ? fallback : v;
}
const OPTS = {
  check: flags.has('--check'),
  dryRun: flags.has('--dry-run'),
  once: flags.has('--once'),
  refresh: flags.has('--refresh'),
  tokenInfo: flags.has('--token-info'),
  testMail: flags.has('--test-mail'),
  testNotify: flags.has('--test-notify'),
  checkAddress: flags.has('--check-address'),
  listAddresses: flags.has('--list-addresses'),
  setAddress: flags.has('--set-address'),
  selections: opt('selections', ''),
  account: opt('account', '')
};
CFG.SKU = opt('sku', CFG.SKU);
CFG.LABEL = opt('label', CFG.LABEL);
CFG.MODE = opt('mode', CFG.MODE).toUpperCase();
const qtyArg = Number(opt('qty', CFG.QTY));
if (Number.isFinite(qtyArg) && qtyArg > 0) CFG.QTY = qtyArg;
const intervalArg = Number(opt('interval', ''));
if (Number.isFinite(intervalArg) && intervalArg > 0) CFG.INTERVAL_MS = intervalArg * 1000;
else CFG.INTERVAL_MS = CFG.INTERVAL_SEC * 1000;
CFG.REFRESH_AHEAD_MS = CFG.REFRESH_AHEAD_SEC * 1000;
if (!['CART', 'SETTLE', 'ORDER'].includes(CFG.MODE)) {
  console.error('MODE 只能是 CART / SETTLE / ORDER');
  process.exit(2);
}

// ───────────────────────────── 日志 / 通知 ─────────────────────────────
function log(level, msg, data) {
  const line = '[' + new Date().toISOString() + '] [' + level + '] [' + ENV + '/' + CFG.LABEL + '] ' + msg +
    (data === undefined ? '' : ' ' + safeStringify(data));
  console.log(line);
  try { fs.appendFileSync(CFG.LOG_FILE, line + '\n', 'utf8'); } catch (e) { /* 日志失败不影响主流程 */ }
}
function safeStringify(o) {
  try {
    const s = JSON.stringify(o);
    return s.length > 4000 ? s.slice(0, 4000) + '…(truncated)' : s;
  } catch (e) { return String(o); }
}
// ───────────────────────────── 运行状态心跳 ─────────────────────────────
// 每轮写 data/.runtime-<env>.json，任何外部观察者（Agent / control.js state）
// 都能据此回答：进程还活着吗、已经查了几轮、当前库存、累计出几单、最后一次错误是什么。
// 这样「后台值守」是可见的，而不是丢给 pm2 之后完全静默。
const STARTED_AT = new Date().toISOString();
const runtime = {
  pid: process.pid,
  env: ENV,
  label: CFG.LABEL,
  sku: CFG.SKU,
  mode: CFG.MODE,
  intervalSec: Math.round(CFG.INTERVAL_MS / 1000),
  startedAt: STARTED_AT,
  updatedAt: STARTED_AT,
  status: 'starting',       // starting | running | idle-backoff | placing | stopped
  checks: 0,
  lastStock: null,
  lastStockMeaning: '',
  ordersPlaced: 0,
  lastOrderCode: '',
  lastError: '',
  lastEvent: '启动中',
  runner: process.env.SONY_RUNNER || 'direct'  // direct | pm2
};
function writeState(patch) {
  if (patch) Object.assign(runtime, patch);
  runtime.updatedAt = new Date().toISOString();
  runtime.checks = checks;
  runtime.ordersPlaced = ordersPlaced;
  try { fs.writeFileSync(CFG.STATE_FILE, JSON.stringify(runtime, null, 2), 'utf8'); } catch (e) { /* 状态失败不影响抢单 */ }
}
// 外部写入停止标志文件即优雅退出，避免依赖 ps/kill 在不同平台上的差异
function stopRequested() {
  try { return fs.existsSync(CFG.STOP_FILE); } catch (e) { return false; }
}
function clearStopFlag() {
  try { fs.rmSync(CFG.STOP_FILE, { force: true }); } catch (e) { /* 忽略 */ }
}

// ───────────────────────────── 桌面通知（跨平台）─────────────────────────────
// 三个平台都能弹：macOS 用 osascript、Windows 用 PowerShell Toast、Linux 用 notify-send。
// 关键约束：通知必须【非阻塞】——它只是锦上添花，绝不能因为弹窗拖慢有货瞬间的抢单。
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

function notifyPlatform() {
  if (IS_MAC) return 'macos(osascript)';
  if (IS_WIN) return 'windows(powershell toast)';
  if (IS_LINUX) return 'linux(notify-send)';
  return 'unsupported(' + process.platform + ')';
}
function isNotifySupported() { return IS_MAC || IS_WIN || IS_LINUX; }

// AppleScript 字符串：反斜杠与双引号都要转义，否则标题里带引号会整条失败
function asQuote(s) {
  return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}
// PowerShell 单引号字符串：只需把 ' 翻倍
function psQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

// 派发即返回，不等子进程结束；出错静默忽略（通知失败不影响抢单）
function fireAndForget(cmd, args) {
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true, detached: false });
    child.on('error', function () { /* 命令不存在/无权限时忽略 */ });
    if (child.unref) child.unref();
    return true;
  } catch (e) { return false; }
}

function notify(title, body) {
  if (!CFG.NOTIFY) return;
  const t = String(title == null ? '' : title).slice(0, 120);
  const b = String(body == null ? '' : body).slice(0, 240);
  log('NOTIFY', t + ' — ' + b);

  if (IS_MAC) {
    fireAndForget('osascript', ['-e', 'display notification ' + asQuote(b) + ' with title ' + asQuote(t)]);
    fireAndForget('afplay', ['/System/Library/Sounds/Glass.aiff']);
    return;
  }

  if (IS_WIN) {
    // Windows 10/11：用 PowerShell 发 Toast。整套脚本 base64(-EncodedCommand) 传入，
    // 彻底避开 cmd 的引号转义地狱；AppId 借用已注册的 PowerShell，无需安装 BurntToast。
    // Toast 失败时回退到 Wscript.Shell 弹窗（5 秒自动关闭），保证至少能看见。
    const ps = [
      '$ErrorActionPreference = "Stop"',
      'try {',
      '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
      '  $tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      '  $texts = $tpl.GetElementsByTagName("text")',
      '  $texts.Item(0).AppendChild($tpl.CreateTextNode(' + psQuote(t) + ')) | Out-Null',
      '  $texts.Item(1).AppendChild($tpl.CreateTextNode(' + psQuote(b) + ')) | Out-Null',
      '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
      '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($tpl))',
      '} catch {',
      '  try { (New-Object -ComObject Wscript.Shell).Popup(' + psQuote(t + '：' + b) + ', 5, "Sony Autobuy") | Out-Null } catch {}',
      '}',
      'try { (New-Object Media.SoundPlayer "C:\\Windows\\Media\\notify.wav").PlaySync() } catch {}'
    ].join('\r\n');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    fireAndForget('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-EncodedCommand', encoded]);
    return;
  }

  if (IS_LINUX) {
    fireAndForget('notify-send', ['-t', '5000', t, b]);
    fireAndForget('paplay', ['/usr/share/sounds/freedesktop/stereo/complete.oga']);
  }
}

// ───────────────────────────── 邮件通知 ─────────────────────────────
// 邮件发送异步、失败只记日志，绝不抛异常、绝不阻塞抢单主循环。
function sendMailAsync(subject, title, rows, note) {
  Promise.resolve(mail.sendMail(subject, title, rows, note)).then(function (r) {
    if (r && r.skipped) return; // 邮件为可选功能：未配置时静默跳过，不刷 WARN
    if (r && r.ok) log('MAIL', '邮件已发送：' + subject + ' → ' + (r.messageId || 'ok'));
    else log('WARN', '邮件发送失败（不影响抢单）：' + subject + ' — ' + ((r && r.error) || '未知错误'));
  }).catch(function (e) {
    log('WARN', '邮件发送异常（不影响抢单）：' + ((e && e.message) || String(e)));
  });
}
function accountSummary() {
  try {
    const store = accounts.loadStore();
    return store.accounts.map(a =>
      a.name + (a.enabled === false ? '(停用)' : '') + (a.name === store.defaultAccount ? '(默认)' : '')
    ).join(', ');
  } catch (e) { return '读取失败：' + e.message; }
}
// 启动通知：每个进程启动发 1 遍
function mailStartup() {
  sendMailAsync(
    '【' + CFG.LABEL + '】抢单服务已启动 · ' + ENV.toUpperCase(),
    '抢单服务已启动',
    [
      ['环境', ENV.toUpperCase() + (ENV === 'prod' ? '（正式）' : '（测试）')],
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['账号', accountSummary()],
      ['查库存账号', '默认账号（不并发）'],
      ['下单方式', '所有启用账号并发提交'],
      ['模式', CFG.MODE],
      ['轮询间隔', CFG.INTERVAL_MS + 'ms'],
      ['金额护栏', '¥' + CFG.MAX_PAID_AMOUNT],
      ['进程', process.env.pm_id ? 'pm_id=' + process.env.pm_id : '前台运行'],
      ['启动时间', mail.fmtTime()]
    ],
    ENV === 'prod'
      ? '正式环境：库存更新与下单成功将通过邮件实时通知。'
      : '测试环境：按需求仅发送启动通知，库存更新与下单成功不发邮件。'
  );
}
// 库存更新通知：仅 prod，只看默认账号查出来的库存
let lastStockKey = null;
function mailStockChange(stock) {
  const key = stock.available + '|' + stock.status + '|' + stock.meaning;
  if (ENV !== 'prod') return;
  if (lastStockKey === null) { lastStockKey = key; return; }
  if (key === lastStockKey) return;
  lastStockKey = key;
  const inStock = stock.available > 0;
  sendMailAsync(
    '【' + CFG.LABEL + '】库存' + (inStock ? '有货！' : '变化') + ' · 当前 ' + stock.available,
    inStock ? '库存有货，请留意下单' : '库存状态变化',
    [
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['可用库存', String(stock.available)],
      ['库存状态', stock.status + ' / ' + stock.meaning],
      ['查库存账号', stock.account || '默认账号'],
      ['环境', ENV.toUpperCase() + '（正式）'],
      ['时间', mail.fmtTime()]
    ],
    inStock ? '脚本已按模式 ' + CFG.MODE + ' 向所有启用账号并发下单，请关注后续下单通知。' : '商品重新进入缺货状态。'
  );
}
// 下单成功通知：仅 prod
function mailOrderSuccess(kind, detail, accName) {
  if (ENV !== 'prod') return;
  sendMailAsync(
    '【' + CFG.LABEL + '】' + kind + '成功 · ' + (accName || '账号') + ' · 第 ' + ordersPlaced + ' 单',
    kind + '成功',
    [
      ['账号', accName || ''],
      ['动作', kind],
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['本进程累计', ordersPlaced + ' 单'],
      ['模式', CFG.MODE],
      ['详情', detail || ''],
      ['环境', ENV.toUpperCase() + '（正式）'],
      ['时间', mail.fmtTime()]
    ],
    CFG.MODE === 'SETTLE'
      ? '当前为 SETTLE 模式：仅锁定结算单，未提交真实订单、未付款。请到填写订单页完成支付。'
      : '支付需本人完成，脚本不会代付。'
  );
}

// 凭证失效告警：运维告警，两个环境都发。按账号独立去重。
// 首次失败发一封「失效」，恢复后发一封「恢复」，中间反复失败不重复刷屏。
const credentialAlertOn = new Set();
function credKey(name) { return name || '(默认账号)'; }
function mailCredentialFailure(kind, detail, accName) {
  const k = credKey(accName);
  if (credentialAlertOn.has(k)) return;
  credentialAlertOn.add(k);
  sendMailAsync(
    '【' + CFG.LABEL + '】⚠ ' + k + ' 登录态失效 · ' + ENV.toUpperCase(),
    '登录态失效告警',
    [
      ['环境', ENV.toUpperCase() + (ENV === 'prod' ? '（正式）' : '（测试）')],
      ['账号', k],
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['故障类型', kind],
      ['详情', String(detail || '').slice(0, 300)],
      ['首次发现', mail.fmtTime()]
    ],
    '该账号仍在退避重试，恢复后会自动补发一封恢复通知。请检查 data/.sony-accounts.json 中该账号的凭证，或重新登录；注意浏览器与脚本共用 refresh_token，任一方刷新都会踢掉另一方。其他账号不受影响。'
  );
}
function mailCredentialRecovered(accName) {
  const k = credKey(accName);
  if (!credentialAlertOn.has(k)) return;
  credentialAlertOn.delete(k);
  sendMailAsync(
    '【' + CFG.LABEL + '】' + k + ' 登录态已恢复 · ' + ENV.toUpperCase(),
    '登录态已恢复',
    [
      ['环境', ENV.toUpperCase() + '（正式/测试见主题）'],
      ['账号', k],
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['恢复时间', mail.fmtTime()]
    ],
    '该账号库存接口已恢复正常，抢单继续执行。'
  );
}

// 下单失败告警：仅 prod。护栏拦截 / 风控 403 / 业务失败（如库存不足）都发。
// 60s 内「同账号 + 同失败类型」去重，避免同一波货反复刷屏。
let lastOrderFailAt = 0;
let lastOrderFailKey = '';
function mailOrderFailure(kind, detail, accName) {
  if (ENV !== 'prod') return;
  const key = credKey(accName) + '|' + String(kind);
  const now = Date.now();
  if (key === lastOrderFailKey && now - lastOrderFailAt < 60 * 1000) return;
  lastOrderFailKey = key;
  lastOrderFailAt = now;
  sendMailAsync(
    '【' + CFG.LABEL + '】⚠ ' + (accName || '账号') + ' 下单失败 · ' + kind + ' · ' + ENV.toUpperCase(),
    '下单失败告警',
    [
      ['环境', ENV.toUpperCase() + '（正式）'],
      ['账号', accName || ''],
      ['商品', CFG.LABEL + ' · ' + CFG.SKU],
      ['失败类型', kind],
      ['详情', String(detail || '').slice(0, 300)],
      ['本进程累计成功', ordersPlaced + ' 单'],
      ['时间', mail.fmtTime()]
    ],
    '检测到有货但该账号未能完成下单，其他账号的并发结果请看日志。脚本已按风控策略退避，会继续尝试。'
  );
}

// ───────────────────────────── 凭证管理（按账号） ─────────────────────────────
function getAccount(name) {
  try { return accounts.getAccount(name || accounts.defaultName()); }
  catch (e) {
    mailCredentialFailure('读取账号配置失败', e.message, name);
    throw e;
  }
}
function jwtExpMs(token) {
  try {
    const p = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(p, 'base64').toString('utf8'));
    return payload.exp ? Number(payload.exp) * 1000 : 0;
  } catch (e) { return 0; }
}
function tokenStatus(accName) {
  const a = getAccount(accName);
  const exp = jwtExpMs(a.id_token);
  return {
    name: a.name,
    enabled: a.enabled !== false,
    env: ENV,
    nickname: a.nickname || '',
    customerID: a.customerID || '',
    hasIdToken: !!a.id_token,
    hasRefreshToken: !!a.refresh_token,
    idTokenLen: a.id_token ? a.id_token.length : 0,
    refreshTokenLen: a.refresh_token ? a.refresh_token.length : 0,
    idTokenExp: exp ? new Date(exp).toISOString() : null,
    expiresInMinutes: exp ? Math.round((exp - Date.now()) / 60000) : null,
    needRefresh: exp ? (exp - Date.now() < CFG.REFRESH_AHEAD_MS) : true,
    updatedAt: a.updatedAt || null
  };
}
function allTokenStatus() {
  const store = accounts.loadStore();
  return store.accounts.map(a => {
    const exp = jwtExpMs(a.id_token);
    return {
      name: a.name,
      enabled: a.enabled !== false,
      isDefault: a.name === store.defaultAccount,
      nickname: a.nickname || '',
      customerID: a.customerID || '',
      hasIdToken: !!a.id_token,
      hasRefreshToken: !!a.refresh_token,
      idTokenExp: exp ? new Date(exp).toISOString() : null,
      expiresInMinutes: exp ? Math.round((exp - Date.now()) / 60000) : null,
      needRefresh: exp ? (exp - Date.now() < CFG.REFRESH_AHEAD_MS) : true,
      updatedAt: a.updatedAt || null
    };
  });
}

const refreshPromises = new Map(); // accountName -> Promise，防同账号重复刷新
async function doRefresh(accName) {
  const name = accName || accounts.defaultName();
  if (refreshPromises.has(name)) return refreshPromises.get(name);
  const p = (async () => {
    const t = getAccount(name);
    if (!t.refresh_token) throw new Error('账号 ' + name + ' 没有 refresh_token');
    const body = new URLSearchParams({
      code: '', grant_type: 'refresh_token',
      client_id: OIDC.client_id, client_secret: OIDC.client_secret,
      redirect_uri: OIDC.redirect_uri, refresh_token: t.refresh_token
    });
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(30000)
    });
    const text = await res.text();
    if (!res.ok) throw new Error('OIDC 刷新失败 HTTP ' + res.status + '：' + text.slice(0, 300));
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (e) { throw new Error('OIDC 刷新返回非 JSON：' + text.slice(0, 300)); }
    const d = parsed.data || parsed;
    if (!d.id_token) throw new Error('OIDC 刷新未返回 id_token');
    const merged = accounts.updateAccount(name, {
      id_token: d.id_token,
      refresh_token: d.refresh_token || t.refresh_token,
      access_token: d.access_token || t.access_token,
      token_type: d.token_type || t.token_type || 'Bearer',
      oidcRaw: d
    });
    const exp = jwtExpMs(merged.id_token);
    log('INFO', '[' + name + '] token 已刷新' + (exp ? '，有效期至 ' + new Date(exp).toISOString() : ''));
    return merged;
  })();
  refreshPromises.set(name, p);
  try { return await p; }
  catch (e) {
    mailCredentialFailure('刷新登录态失败', (e && e.message) || String(e), name);
    throw e;
  }
  finally { refreshPromises.delete(name); }
}
async function ensureToken(accName) {
  const name = accName || accounts.defaultName();
  const t = getAccount(name);
  const exp = jwtExpMs(t.id_token);
  if (!exp || exp - Date.now() < CFG.REFRESH_AHEAD_MS) return doRefresh(name);
  return t;
}

// ───────────────────────────── HTTP ─────────────────────────────
// opts: { account: 账号名, retry: 是否允许 401 重试 }
async function api(method, urlPath, data, opts) {
  const o = Object.assign({ retry: true }, opts || {});
  const name = o.account || accounts.defaultName();
  await ensureToken(name);
  const token = getAccount(name).id_token;
  if (!token) throw new Error('账号 ' + name + ' 没有 id_token');
  const headers = Object.assign({}, COMMON_HEADERS, { Authorization: 'Bearer ' + token });
  const isGet = method === 'GET';
  let url = BASE_URL + urlPath;
  if (isGet && data && Object.keys(data).length) {
    url += '?' + new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)])).toString();
  }
  const res = await fetch(url, {
    method: method, headers: headers,
    body: isGet || data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(30000)
  });
  if (res.status === 401 && o.retry) {
    log('WARN', '[' + name + '] 收到 401，刷新该账号 token 后重试一次');
    await doRefresh(name);
    return api(method, urlPath, data, Object.assign({}, o, { retry: false }));
  }
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; }
  catch (e) { json = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status + ' ' + urlPath + '：' + safeStringify(json).slice(0, 200));
    err.httpStatus = res.status;
    throw err;
  }
  if (json && json.failed) throw new Error('业务失败 ' + urlPath + '：' + json.code + ' / ' + json.message);
  return json;
}

// 403/429 = WAF 风控命中，需要退避；5xx/网络错也降速。401 已单独处理。
function isThrottleError(e) {
  const s = e && e.httpStatus;
  return s === 403 || s === 429 || s === 503;
}

// ───────────────────────────── 业务接口（全部支持指定账号） ─────────────────────────────
function skuPayload() {
  return [{ onlineShopCode: 'OW-1', platformSkuList: [
    { platformSkuCode: CFG.SKU, skuCode: CFG.SKU, skuTypeCode: 'SINGLE' }
  ] }];
}
function checkStock(accName) {
  const name = accName || accounts.defaultName();
  return api('POST', '/o2inv/v1/inv-query/batch/shop-stock', skuPayload(), { account: name }).then(r => {
    mailCredentialRecovered(name); // 该账号库存接口通 = 登录态正常
    const it = (r && r[0] && r[0].platformSkuList && r[0].platformSkuList[0]) || {};
    return {
      account: name,
      available: Number(it.available || 0),
      status: it.stockStatusCode || '',
      meaning: it.stockStatusMeaning || '未知'
    };
  });
}
// ── 收货地址：启动前预检（默认地址缺失时引导用户到页面填写，不下单时拦截）──
// 站点字段：地址列表 GET /o2cum/v1/bp-address，默认地址 defaultFlag == 1。
// 设计：地址的检查与补填是"启动/准备阶段"的一次性动作，见 SKILL.md 与 control.js address 命令；
//       下单运行时不再逐单查地址，避免有货瞬间多一次网络往返拖慢提交。
const DEFAULT_FLAG_VALUES = [1, '1', true, 'true'];
function isDefaultFlag(v) { return DEFAULT_FLAG_VALUES.indexOf(v) >= 0; }

async function getDefaultAddress(accName) {
  const r = await api('GET', '/o2cum/v1/bp-address', undefined, { account: accName });
  const list = Array.isArray(r) ? r : ((r && (r.data || r.addressList || r.addresses)) || []);
  if (!Array.isArray(list) || !list.length) return null;
  return list.find(a => a && isDefaultFlag(a.defaultFlag)) || null;
}

function maskPhone(v) {
  const s = String(v || '');
  return s.length > 7 ? s.slice(0, 3) + '****' + s.slice(-4) : (s ? '****' : '');
}

// 启动期预检：遍历所有启用账号查默认地址，只报告不拦截。
// 返回 { list:[{account, ok, addressCode, contact, phone, street, error}], missing:[账号名] }
async function checkDefaultAddresses() {
  const names = (OPTS.account ? [OPTS.account] : accounts.listEnabled().map(a => a.name));
  const list = [];
  for (const name of names) {
    try {
      const a = await getDefaultAddress(name);
      list.push(a && a.addressCode ? {
        account: name, ok: true, addressCode: a.addressCode,
        contact: a.contact || '', phone: maskPhone(a.mobilePhone || a.mobile || ''),
        street: String(a.streetName || '').slice(0, 40)
      } : { account: name, ok: false, error: '未设置默认地址（无 defaultFlag=1 的项）' });
    } catch (e) {
      list.push({ account: name, ok: false, error: String((e && e.message) || e).slice(0, 150) });
    }
  }
  const missing = list.filter(x => !x.ok).map(x => x.account);
  return { list, missing };
}

// ── 收货地址「用户选择」：列出全部地址供对话框展示、保存选择、下单时改结算单地址 ──
// 用户选完 SKU 后由 Skill 弹出地址对话框，为每个账号挑一个 addressCode；
// 下单生成结算单后调 modify-address 改成选中的地址（实测 payload: {settlementCode, addressCode} → {success:true}）。
async function listAllAddresses() {
  const names = (OPTS.account ? [OPTS.account] : accounts.listEnabled().map(a => a.name));
  const saved = addresses.all();
  const result = [];
  for (const name of names) {
    try {
      const r = await api('GET', '/o2cum/v1/bp-address', undefined, { account: name });
      const list = Array.isArray(r) ? r : ((r && (r.data || r.addressList || r.addresses)) || []);
      const items = (Array.isArray(list) ? list : []).map(a => ({
        addressCode: String((a && a.addressCode) || ''),
        contact: (a && a.contact) || '',
        phone: maskPhone((a && (a.mobilePhone || a.mobile)) || ''),
        region: (a && a.regionName) || '', city: (a && a.cityName) || '',
        district: (a && a.districtName) || '',
        street: String((a && a.streetName) || '').slice(0, 60),
        isDefault: isDefaultFlag(a && a.defaultFlag)
      })).filter(x => x.addressCode);
      result.push({
        account: name, ok: true, count: items.length,
        selectedCode: saved[name] || '',
        addresses: items
      });
    } catch (e) {
      result.push({ account: name, ok: false, count: 0, selectedCode: saved[name] || '',
        addresses: [], error: String((e && e.message) || e).slice(0, 150) });
    }
  }
  return {
    list: result,
    missingAccounts: result.filter(x => x.ok && x.count === 0).map(x => x.account),
    errorAccounts: result.filter(x => !x.ok).map(x => x.account),
    file: addresses.SELECTION_FILE
  };
}

function saveAddressSelections() {
  let obj;
  try { obj = JSON.parse(OPTS.selections); }
  catch (e) { throw new Error('--selections 不是合法 JSON：' + OPTS.selections); }
  const clean = addresses.setAll(obj);
  return { saved: clean, file: addresses.SELECTION_FILE };
}

// 把结算单收货地址改成用户选中的 addressCode；无选中或失败返回 false（不阻断，继续用默认地址）
async function applySelectedAddress(settlementCode, accName) {
  const code = addresses.getFor(accName);
  if (!code) return { applied: false, code: '' };
  try {
    await api('PUT', '/o2ckt/v1/order-settlements/modify-address', {
      settlementCode: settlementCode, addressCode: code
    }, { account: accName });
    return { applied: true, code: code };
  } catch (e) {
    log('WARN', '[' + accName + '] 改地址到 ' + code + ' 失败，沿用结算单默认地址：' + String((e && e.message) || e).slice(0, 160));
    return { applied: false, code: code, error: String((e && e.message) || e).slice(0, 160) };
  }
}

function buyParams() {
  return {
    sourceSkuCode: CFG.SKU, deliveryTypeCode: 'EXPRESS_DELIVERY', skuCode: CFG.SKU,
    quantity: CFG.QTY, platformSkuCode: CFG.SKU, catalogVersionCode: 'OW-1',
    oyInterestsFlag: 0, isGovernmentOrder: 0, addonPurchaseGoods: []
  };
}
function createSettlement(accName) {
  return api('POST', '/o2ckt/v1/order-settlements/buy-now', buyParams(), { account: accName }).then(r => {
    const code = r && r.settlementCode;
    if (!code) throw new Error('buy-now 未返回 settlementCode：' + safeStringify(r).slice(0, 400));
    return code;
  });
}
function inspectSettlement(code, accName) {
  return api('GET', '/o2ckt/v1/order-settlements/settlement-detail', { settlementCode: code }, { account: accName }).then(r => {
    const info = (r && r.tempOrderInfo) || {};
    const order = (info.tempOrderList && info.tempOrderList[0]) || {};
    const addr = info.tradeAddress || order.tradeAddress || {};
    const entries = order.tempTradeOrderEntries || [];
    return {
      addressCode: addr.addressCode || '', contact: addr.contact || '',
      tempOrderCode: order.tempOrderCode || '',
      invoice: info.tradeInvoice || null,
      paidAmount: Number(info.paidAmount), totalAmount: Number(info.totalAmount || order.totalAmount),
      entries: entries.length,
      title: (entries[0] && entries[0].title) || '',
      quantity: (entries[0] && entries[0].quantity) || 0
    };
  });
}
function submitOrder(code, accName) {
  const acc = getAccount(accName);
  return api('POST', '/o2ord-b2c/v1/order-settlements/submit-order', {
    nickName: acc.nickname || '', settlementCode: code,
    autoRegisterFlag: false, acceptedFlag: true, orderRemarks: ''
  }, { account: accName }).then(r => {
    const first = Array.isArray(r) ? r[0] : null;
    if (!first || !first.platformOrderCode) throw new Error('submit-order 未返回订单号：' + safeStringify(r).slice(0, 400));
    return first;
  });
}
function addToCart(accName) {
  const p = buyParams();
  delete p.oyInterestsFlag; delete p.isGovernmentOrder; delete p.addonPurchaseGoods;
  return api('POST', '/o2cart/v1/carts/save-by-product', p, { account: accName });
}

// ───────────────────────────── 主流程（无限高频循环 · 可连续多单）─────────────────────────────
let stopped = false;
let ordersPlaced = 0;              // 本进程累计成功次数（所有账号合计）
const perAccountPlaced = new Map(); // 各账号成功次数

function bump(accName) {
  ordersPlaced++;
  const n = String(accName || '默认账号');
  perAccountPlaced.set(n, (perAccountPlaced.get(n) || 0) + 1);
  return perAccountPlaced.get(n);
}

// 单个账号的完整下单链路。失败只记录到 result，不抛出，避免拖累并发的其他账号。
async function runOrder(acc, stock) {
  const name = acc.name;
  const tag = '[' + name + ']';
  const result = { account: name, ok: false, throttle: false, detail: '' };
  try {
    if (CFG.MODE === 'CART') {
      await addToCart(name);
      const n = bump(name);
      log('DONE', tag + ' 已加入购物车（该账号 ' + n + ' 次，累计 ' + ordersPlaced + ' 次）');
      notify(CFG.LABEL + ' ' + name + ' 已加入购物车', '累计 ' + ordersPlaced + ' 次');
      mailOrderSuccess('加入购物车', '账号 ' + name + ' · 该账号 ' + n + ' 次 · 库存 ' + stock.available, name);
      result.ok = true;
      result.detail = '已加购';
      return result;
    }

    const code = await createSettlement(name);
    log('INFO', tag + ' 结算单已生成：' + code);

    // 用户选中的收货地址：生成结算单后立即改地址，再 inspect 拿最新明细
    const addrApply = await applySelectedAddress(code, name);
    if (addrApply.applied) log('INFO', tag + ' 收货地址已改为用户选中的 ' + addrApply.code);

    const info = await inspectSettlement(code, name);
    log('INFO', tag + ' 结算明细', {
      addressCode: info.addressCode, contact: info.contact, paidAmount: info.paidAmount,
      totalAmount: info.totalAmount, entries: info.entries, title: info.title, quantity: info.quantity
    });

    if (CFG.MODE === 'SETTLE' || OPTS.dryRun) {
      const n = bump(name);
      log('DONE', tag + ' 库存已锁定为结算单 #' + n + '（未提交真实订单）' + (OPTS.dryRun ? ' [DRY-RUN]' : ''));
      notify(CFG.LABEL + ' ' + name + ' 已锁定结算单', '结算单 ' + code);
      if (!OPTS.dryRun) mailOrderSuccess('锁定结算单', '结算单号 ' + code + ' · 地址 ' + info.addressCode + ' · 库存 ' + stock.available, name);
      result.ok = true;
      result.detail = '结算单 ' + code;
      return result;
    }

    const guards = [];
    if (!info.addressCode) guards.push('结算单没有收货地址（请启动前先在索尼商城设置默认地址）');
    if (CFG.REQUIRE_INVOICE && !info.invoice) guards.push('结算单没有发票信息');
    if (!Number.isFinite(info.paidAmount) || info.paidAmount <= 0) guards.push('读不到实付金额');
    else if (info.paidAmount > CFG.MAX_PAID_AMOUNT) {
      guards.push('实付 ¥' + info.paidAmount + ' 超过上限 ¥' + CFG.MAX_PAID_AMOUNT);
    }
    if (!info.entries) guards.push('结算单没有商品行');
    if (guards.length) {
      log('GUARD', tag + ' 护栏拦截，本次不提交：' + guards.join('；'));
      notify(CFG.LABEL + ' ' + name + ' 护栏拦截', guards.join('；'));
      mailOrderFailure('护栏拦截', guards.join('；') + ' · 结算单 ' + code, name);
      result.detail = guards.join('；');
      return result;
    }

    const order = await submitOrder(code, name);
    const n = bump(name);
    log('DONE', tag + ' 已提交（待支付）：' + order.platformOrderCode + ' / 应付 ¥' + order.paidAmount +
      '（该账号 ' + n + ' 单，累计 ' + ordersPlaced + ' 单）');
    writeState({ status: 'running', ordersPlaced: ordersPlaced, lastOrderCode: order.platformOrderCode,
      lastEvent: '已下单 ' + order.platformOrderCode + '（应付 ¥' + order.paidAmount + '）' });
    notify(CFG.LABEL + ' ' + name + ' 已提交订单', '订单号 ' + order.platformOrderCode);
    mailOrderSuccess('提交订单', '订单号 ' + order.platformOrderCode + ' · 应付 ¥' + order.paidAmount + ' · 收货地址 ' + info.addressCode, name);
    result.ok = true;
    result.detail = order.platformOrderCode;
    return result;
  } catch (e) {
    const throttle = isThrottleError(e);
    log('ERROR', tag + (throttle ? ' ⚠ 风控拦截' : ' 下单失败') + '：' + String((e && e.message) || e).slice(0, 220));
    mailOrderFailure(throttle ? '风控拦截(' + (e && e.httpStatus) + ')' : '下单链路失败',
      ((e && e.message) || String(e)) + ' · 账号 ' + name, name);
    result.throttle = throttle;
    result.detail = String((e && e.message) || e).slice(0, 300);
    return result;
  }
}

// 有货：对所有启用账号【同时】发起下单（不排队、不等待彼此）。dry-run 只用默认账号。
async function onAvailable(stock) {
  let list;
  if (OPTS.dryRun) {
    list = [getAccount(OPTS.account || accounts.defaultName())];
  } else {
    list = accounts.listEnabled();
  }
  log('BUY', '检测到有货 · 模式 ' + CFG.MODE + ' · 并发账号 ' + list.length + ' 个（' +
    list.map(a => a.name).join(', ') + '）· 累计 ' + ordersPlaced + ' 单', stock);
  if (!list.length) {
    log('WARN', '没有启用账号，无法下单');
    return 'ok';
  }

  const settled = await Promise.allSettled(list.map(a => runOrder(a, stock)));
  const results = settled.map((s, i) => s.status === 'fulfilled' ? s.value : {
    account: list[i].name, ok: false, throttle: isThrottleError(s.reason),
    detail: String((s.reason && s.reason.message) || s.reason).slice(0, 300)
  });
  log('INFO', '本轮并发下单结果', results.map(r => ({
    account: r.account, ok: r.ok, throttle: r.throttle, detail: String(r.detail || '').slice(0, 120)
  })));
  return results.some(r => r.throttle) ? 'throttle' : 'ok';
}

let checks = 0;
async function tick() {
  if (stopped) return 'ok';
  checks++;
  try {
    // 查库存固定走默认账号；--account 仅用于手动指定排查
    const stockName = OPTS.account || accounts.defaultName();
    const stock = await checkStock(stockName);
    log('INFO', '第 ' + checks + ' 次检查：库存 ' + stock.available + '（' + stock.meaning + '）· 查库存账号 ' + stockName +
      ' · 模式 ' + CFG.MODE + ' · SKU ' + CFG.SKU + ' · 已成功 ' + ordersPlaced + ' 单');
    writeState({
      status: 'running', lastStock: stock.available, lastStockMeaning: stock.meaning,
      lastEvent: '第 ' + checks + ' 轮：库存 ' + stock.available + '（' + stock.meaning + '）'
    });
    if (!OPTS.check && !OPTS.dryRun) mailStockChange(stock);
    if (stock.available > 0) {
      writeState({ status: 'placing', lastEvent: '检测到有货，正在并发下单…' });
      const r = await onAvailable(stock);
      writeState({ status: 'running', lastEvent: '第 ' + checks + ' 轮下单完成，累计 ' + ordersPlaced + ' 单' });
      return r;
    }
    return 'ok';
  } catch (e) {
    const throttle = isThrottleError(e);
    log('ERROR', (throttle ? '⚠ 风控拦截' : '本次检查失败') + '：' + String((e && e.message) || e).slice(0, 220));
    writeState({ status: 'idle-backoff', lastError: (throttle ? '风控拦截：' : '') + String((e && e.message) || e).slice(0, 200),
      lastEvent: throttle ? '遇风控，退避中' : '本轮检查失败' });
    return throttle ? 'throttle' : 'error';
  }
}

// 无限循环：await 串行驱动轮询，账号之间才并发；永不自动停止。
// 正常按 INTERVAL_MS 间隔；遇 403/429 或连续错误指数退避（上限 300s）。
async function loop() {
  let consecErrors = 0;
  while (!stopped) {
    if (stopRequested()) { log('INFO', '检测到停止标志文件，优雅退出'); break; }
    const result = await tick();
    if (stopped) break;
    let waitMs;
    if (result === 'throttle' || result === 'error') {
      consecErrors++;
      const backoff = Math.min((CFG.ERROR_BACKOFF_SEC || 15) * (2 ** (consecErrors - 1)), 300);
      waitMs = backoff * 1000;
      log('WARN', '连续第 ' + consecErrors + ' 次异常，退避 ' + backoff + 's 后重试');
      writeState({ status: 'idle-backoff', lastEvent: '连续异常 ' + consecErrors + ' 次，退避 ' + backoff + 's' });
    } else {
      if (consecErrors > 0) { log('INFO', '接口已恢复，回到正常间隔'); consecErrors = 0; }
      waitMs = CFG.INTERVAL_MS;
    }
    if (waitMs > 0) {
      writeState({ lastEvent: (runtime.lastEvent || '') + ' · 下一次检查 ' + Math.round(waitMs / 1000) + 's 后' });
      // 分段等待，让停止标志能在 1s 内生效
      const deadline = Date.now() + waitMs;
      while (!stopped && Date.now() < deadline) {
        if (stopRequested()) { log('INFO', '等待期间检测到停止标志，优雅退出'); stopped = true; break; }
        await new Promise(r => setTimeout(r, Math.min(1000, deadline - Date.now())));
      }
    }
  }
  writeState({ status: 'stopped', lastEvent: '已停止' });
}

async function main() {
  log('INFO', '启动 · 多账号并发下单 · 无限循环 · 有货即下 · ENV=' + ENV + ' · 商品 ' + CFG.LABEL + '(' + CFG.SKU +
    ') · 模式 ' + CFG.MODE + ' · 间隔 ' + CFG.INTERVAL_MS + 'ms · 风控退避基数 ' + (CFG.ERROR_BACKOFF_SEC || 15) +
    's · 上限 ¥' + CFG.MAX_PAID_AMOUNT + ' · 账号 [' + accountSummary() + ']' +
    (process.env.pm_id ? ' · pm_id=' + process.env.pm_id : ''));
  if (ENV === 'test') log('WARN', '当前为测试环境 ' + CFG.LABEL + '，不是正式购买目标');
  // 启动时把通知能力说清楚，避免用户以为「配了 NOTIFY 却收不到」
  log('INFO', '通知能力 · 桌面弹窗 ' + (CFG.NOTIFY ? (isNotifySupported() ? '开（' + notifyPlatform() + '）' : '开但本平台不支持，已忽略') : '关') +
    ' · 邮件 ' + (mail.isConfigured() ? '已配置' : '未配置（静默跳过）'));

  if (OPTS.tokenInfo) { log('INFO', '所有账号凭证状态', allTokenStatus()); return; }
  if (OPTS.refresh) {
    const list = OPTS.account ? [accounts.getAccount(OPTS.account)] : accounts.listAccounts();
    for (const a of list) {
      try { await doRefresh(a.name); log('INFO', '[' + a.name + '] 刷新完成'); }
      catch (e) { log('ERROR', '[' + a.name + '] 刷新失败：' + ((e && e.message) || e)); }
    }
    log('INFO', '刷新后状态', allTokenStatus());
    return;
  }
  if (OPTS.testMail) {
    if (!mail.isConfigured()) {
      log('INFO', '邮件未配置（' + mail.MAIL_FILE + ' 缺失或字段不全），跳过测试；抢单不受影响');
      return;
    }
    log('INFO', '发送测试邮件至 ' + mail.MAIL_FILE + ' 中配置收件人');
    const r = await mail.sendMail(
      '【Sony Autobuy】邮件通知测试 · ' + ENV.toUpperCase(),
      '邮件通知测试',
      [['环境', ENV.toUpperCase()], ['商品', CFG.LABEL + ' · ' + CFG.SKU], ['账号', accountSummary()], ['时间', mail.fmtTime()]],
      '收到此邮件说明 SMTP 配置正确。'
    );
    if (r.ok) log('INFO', '测试邮件已发送 → ' + (r.messageId || 'ok'));
    else log('ERROR', '测试邮件发送失败：' + r.error);
    return;
  }
  if (OPTS.testNotify) {
    // 只验证「桌面弹窗通道」本身：不受 NOTIFY 开关影响，也不受 prod/test 限制
    log('INFO', '桌面通知自检 · 平台 ' + process.platform + ' · 通道 ' + notifyPlatform());
    if (!isNotifySupported()) {
      log('WARN', '当前平台不支持桌面弹窗（仅支持 macOS / Windows / Linux）。这不影响抢单，只是收不到气泡提醒；请改用邮件通知。');
      return;
    }
    const prev = CFG.NOTIFY;
    CFG.NOTIFY = true;
    notify('Sony Autobuy 通知自检', '如果你看到这条弹窗，说明本机桌面通知可用 · ' + mail.fmtTime());
    CFG.NOTIFY = prev;
    log('INFO', '已派发一条测试弹窗。若没看到：macOS 检查「系统设置 → 通知」是否允许终端/Node；' +
      'Windows 检查「设置 → 系统 → 通知」是否开启、勿扰模式是否关闭（PowerShell 弹窗失败时会回退为系统弹框）。');
    // 给子进程一点时间把弹窗推出去
    await new Promise(r => setTimeout(r, 1200));
    return;
  }
  if (OPTS.check) {
    const name = OPTS.account || accounts.defaultName();
    log('INFO', '账号 ' + name + ' 库存', await checkStock(name));
    return;
  }
  if (OPTS.checkAddress) {
    log('INFO', '启动前预检：检查各账号默认收货地址…');
    const res = await checkDefaultAddresses();
    log('INFO', '默认地址检查结果', res.list);
    if (res.missing.length) {
      log('WARN', '以下账号未设置默认地址，请打开 https://www.sonystyle.com.cn/sonyclub/address.html ' +
        '（登录后手动添加并设为默认）后重试：' + res.missing.join('、'));
    } else {
      log('INFO', '所有启用账号均已设置默认地址，可以启动值守');
    }
    return;
  }
  if (OPTS.listAddresses) {
    log('INFO', '列出全部账号收货地址…');
    const res = await listAllAddresses();
    log('INFO', '全部地址', res);
    if (res.missingAccounts.length) {
      log('WARN', '以下账号没有任何收货地址，请打开 https://www.sonystyle.com.cn/sonyclub/address.html ' +
        '（登录后手动添加）后重新发起：' + res.missingAccounts.join('、'));
    }
    return;
  }
  if (OPTS.setAddress) {
    const res = saveAddressSelections();
    log('INFO', '地址选择已保存', res);
    return;
  }
  if (OPTS.dryRun) { await tick(); return; }
  if (OPTS.once) {
    // 直接购买：查一次库存，有货就按当前 MODE 下一单，然后退出（不值守、不退避重试）
    log('INFO', '单次直接购买：只查一次库存，有货即按模式 ' + CFG.MODE + ' 下单一次后退出');
    await tick();
    log('INFO', '单次直接购买结束');
    return;
  }

  mailStartup();
  process.on('SIGINT', () => { stopped = true; writeState({ status: 'stopped', lastEvent: '收到 SIGINT 停止' }); log('INFO', '收到 SIGINT，已停止'); process.exit(0); });
  process.on('SIGTERM', () => { stopped = true; writeState({ status: 'stopped', lastEvent: '收到 SIGTERM 停止' }); log('INFO', '收到 SIGTERM，已停止'); process.exit(0); });
  process.on('uncaughtException', (e) => {
    log('ERROR', '未捕获异常：' + ((e && e.stack) || e));
    writeState({ status: 'crashed', lastError: String((e && e.message) || e).slice(0, 300), lastEvent: '未捕获异常退出' });
    process.exit(1);
  });
  clearStopFlag();
  writeState({ status: 'running', lastEvent: '值守启动，等待第一次库存检查' });
  log('INFO', '运行状态文件：' + CFG.STATE_FILE + '（外部可随时读取心跳；停止请用 control.js stop）');
  await loop();
}

main().catch(e => { log('FATAL', (e && e.stack) || String(e)); process.exit(1); });
