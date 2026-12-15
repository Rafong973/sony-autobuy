#!/usr/bin/env node
'use strict';
// 打开一次性浏览器，供用户手动登录、抓取 token。用完即弃，不保留任何 profile。
//
// ── 为什么不留 profile ────────────────────────────────────────
// 抢购脚本**根本不用浏览器**：main.js 里零处 puppeteer/CDP 引用，业务请求只靠
// `Authorization: Bearer <id_token>`，token 续期直接 POST OIDC 端点走
// grant_type=refresh_token。浏览器唯一的作用是「让你手动登录一次」，好让
// capture.js 从 localStorage 里把 token 读出来。
//
// 而 token 的有效期决定了这件事的频率：
//   id_token      3 小时（脚本会提前 120 秒自动刷）
//   refresh_token 约 30 天
// 也就是说**约 30 天才会用到一次浏览器**。为这种频率维护一个持久化的 Chrome
// profile（未精简时 10 MB+、且是崩溃高发源）完全不划算——一个 1.5 KB 的凭证
// 文件就够跑一整个月了。
//
// 所以本脚本每次都用 mkdtemp 建一次性目录，--close 时连目录带内容一并删掉。
// 磁盘占用恒为 0，没有历史残留，也就不存在「上次崩溃留下脏 profile 导致这次
// 也起不来」这类问题（那曾是最难查的一类 BUG）。
//
// ── 用法 ────────────────────────────────────────────────────
//   node open-browser.js              打开登录页（默认）
//   node open-browser.js --close      关掉它并删除临时 profile
//   node open-browser.js --port 9333  换 CDP 端口
//   node open-browser.js --headless   无头模式（无图形环境时用）
//   node open-browser.js --no-sandbox 关掉 Chromium 自带沙箱（受限宿主下需要）
//
// ── ⚠ 踩过的坑（勿回退）─────────────────────────────────────
// 【坑 1：Chromium 沙箱在受限环境里起不来 → 「一打开就崩溃」】
//   当本脚本由受沙箱约束的宿主（WorkBuddy / CI / 部分 IDE 终端）拉起时，子进程
//   继承了受限的 mach 权限。Chrome 的沙箱初始化需要这些权限，拿不到就 abort。
//   实测症状（macOS 27.2 + Chrome 158）：
//     · stderr 反复刷 `sandbox initialization failed: Operation not permitted`
//       与 `aperitif: Failed to initialize sandbox`
//     · 主进程约 15 秒后 SIGTRAP，崩溃报告 coalitionName 是宿主 App
//     · 子进程（Helper / Helper Renderer）全部 SIGABRT
//   实测对照：同一台机器同一份 Chrome，加 --no-sandbox 后 aperitif 报错归零、
//   进程正常存活；不加则每次必崩。因此本脚本会探测宿主环境自动补该参数
//   （见 inRestrictedSandbox）。它只关掉 Chromium 自己的渲染沙箱，不影响
//   访问网络与本地文件。
//
// 【坑 2：headless 的 UA 会被 WAF 拦】
//   --headless 模式 UA 带 `HeadlessChrome/158.0.0.0` 后缀，索尼直接返 403
//   Forbidden（页面标题就是这四个字）。所以 headless 时用真实主版本号拼一个
//   标准 macOS UA（见 chromeMajor），不做任何伪装性改写。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { cacheRoot, ensureDir, cdpPort } = require('./paths');

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const has = n => argv.includes('--' + n);

const PORT = Number(opt('port', cdpPort()));
// 默认落「我的订单」页，而不是登录页。原因（实测得出，别改回 login 页）：
//   1. 直接打 login.sonystyle.com.cn 是**纯登录页**，不含任何已登录信息；
//      未登录时它也不会自动回跳业务页，用户登完就停在登录页，流程断在那里。
//   2. my_order.html 属于业务页：未登录时前端 JS 会**自动跳转到登录页**并带上
//      回跳参数，登完自动回到订单页；已登录时直接显示用户信息。
//   所以用它当入口，两种状态都能走通，用户也不需要自己找入口。
//   这是跨域（www ↔ login），token 存在 www 的 localStorage 里，正是
//   capture.js / wait-login.js 要读的那个域。
const URL_START = opt('url', 'https://www.sonystyle.com.cn/sonyclub/my_order.html');
const CACHE = cacheRoot();
const PID_FILE = path.join(CACHE, '.browser.pid');
// 临时 profile 路径要落盘：--close 是另一个进程，拿不到启动时内存里的路径。
// 不记下来就只能靠文件名前缀去 /tmp 里扫，容易误删别人的东西。
const PROFILE_MARK = path.join(CACHE, '.browser-profile.path');
const LOG_FILE = path.join(CACHE, 'chrome-stderr.log');
const PROFILE_PREFIX = 'sony-autobuy-login-';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

function findChrome() {
  const explicit = process.env.CHROME_PATH;
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const c of CHROME_CANDIDATES) if (fs.existsSync(c)) return c;
  return null;
}

// 取 Chrome 主版本号（用于拼 UA）。取不到就返回空，调用方跳过这条参数。
function chromeMajor(bin) {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const m = /\b(\d+)\.\d+\.\d+/.exec(out);
    return m ? m[1] : '';
  } catch (e) {
    return '';
  }
}

function httpGetJson(p) {
  return new Promise(resolve => {
    const req = require('node:http').get({ host: '127.0.0.1', port: PORT, path: p, timeout: 2500 }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function isAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);   // 信号 0：只探测，不真的发信号
    return true;
  } catch (e) {
    return e.code === 'EPERM';   // 存在但没权限，仍算活着
  }
}

// ── 一次性 profile 的登记与回收 ──────────────────────────────
function newProfileDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
}

function rememberProfile(dir) {
  ensureDir(CACHE);
  try { fs.writeFileSync(PROFILE_MARK, dir, { mode: 0o600 }); } catch (e) { /* 忽略 */ }
}

function readRememberedProfile() {
  try {
    const dir = fs.readFileSync(PROFILE_MARK, 'utf8').trim();
    // 只认自己创建的前缀，防止标记文件被写脏时误删别的目录
    if (!dir || !path.basename(dir).startsWith(PROFILE_PREFIX)) return '';
    return dir;
  } catch (e) {
    return '';
  }
}

// 删掉临时 profile 目录。keepDir 用来排除「当前进程正在用的那个」。
function removeProfileDir(dir, keepDir) {
  if (!dir) return false;
  if (keepDir && path.resolve(dir) === path.resolve(keepDir)) return false;
  if (!path.basename(dir).startsWith(PROFILE_PREFIX)) return false;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.unlinkSync(PROFILE_MARK); } catch (e) { /* 忽略 */ }
    return true;
  } catch (e) {
    return false;
  }
}

function readPidFile() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || 0; } catch (e) { return 0; }
}

function clearPidFile() {
  try { fs.unlinkSync(PID_FILE); } catch (e) { /* 忽略 */ }
}

// ── 受限沙箱探测 ────────────────────────────────────────────
// 命中则 Chrome 的沙箱必然起不来（见文件头「坑 1」），必须补 --no-sandbox。
// 只认这几种明确信号，不去猜别的，避免在用户自己的终端里误加。
function inRestrictedSandbox() {
  if (process.env.SONY_AUTOBUY_NO_SANDBOX === '0') return null;   // 显式关闭
  if (process.env.SONY_AUTOBUY_NO_SANDBOX === '1') return 'env';
  if (has('no-sandbox')) return '命令行参数';
  if (process.env.CODEBUDDY_SANDBOX_BROKER_IPC_ADDRESS) return 'WorkBuddy 沙箱';
  if (process.env.CODEBUDDY_SANDBOX_CENTER_START_MODE) return 'WorkBuddy 沙箱';
  if (process.env.CODEBUDDY_SAFE_DELETE_SANDBOX) return 'WorkBuddy 沙箱';
  return null;
}

// 读崩溃日志尾部，报错时用
function tailLog(n) {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-(n || 6)).join('\n');
  } catch (e) {
    return '';
  }
}

async function close() {
  const pid = readPidFile();
  let killed = false;

  if (pid && isAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); killed = true; } catch (e) { /* 已退出 */ }
    // 等它真的退出，否则 profile 仍被占用，删目录会失败
    for (let i = 0; i < 20; i++) {
      await sleep(200);
      if (!isAlive(pid)) break;
    }
    console.log('已关闭浏览器（pid=' + pid + '）');
  } else if (pid) {
    console.log('记录的进程 pid=' + pid + ' 已不存在');
  } else {
    console.log('没有记录到由本工具启动的浏览器进程');
  }
  clearPidFile();

  // 无论上面走哪个分支，临时 profile 都要收掉——这是「用完即弃」的兑现点。
  const dir = readRememberedProfile();
  if (dir && !removeProfileDir(dir)) {
    console.error('临时目录清理失败，请手动删除：' + dir);
    return 1;
  }
  if (dir) console.log('已删除临时 profile：' + dir);
  if (!killed && !dir) console.log('没有需要清理的内容');
  return 0;
}

async function open() {
  // 已在运行则直接复用，避免多开导致端口冲突
  const ver = await httpGetJson('/json/version');
  if (ver) {
    console.log('浏览器已在运行：' + (ver.Browser || 'unknown'));
    console.log('调试端点    http://127.0.0.1:' + PORT);
    console.log('profile     ' + (readRememberedProfile() || '（本工具启动的临时目录）'));
    return 0;
  }

  const bin = findChrome();
  if (!bin) {
    console.error('找不到 Chrome/Chromium/Edge。可设置环境变量 CHROME_PATH 指定可执行文件路径。');
    return 1;
  }

  // 上一轮的临时目录如果还在（上次没走 --close，或进程被强杀），先收掉再新建，
  // 否则每次重开都在 /tmp 里多留一个几十 MB 的垃圾目录。
  const staleProfile = readRememberedProfile();
  if (staleProfile) {
    const prevPid = readPidFile();
    if (prevPid && isAlive(prevPid)) {
      console.error('上一轮启动的浏览器仍在运行（pid=' + prevPid + '），但调试端口 ' + PORT + ' 无响应。');
      console.error('请先 --close，再重新启动。');
      return 1;
    }
    if (removeProfileDir(staleProfile)) {
      console.log('清理上次遗留的临时 profile：' + staleProfile);
    }
    clearPidFile();
  }

  ensureDir(CACHE);
  const PROFILE = newProfileDir();
  rememberProfile(PROFILE);

  const args = [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    '--no-first-run',
    '--no-default-browser-check'
  ];

  if (has('headless')) {
    args.push('--headless=new', '--disable-gpu', '--disable-dev-shm-usage');
    // headless 的 UA 带 HeadlessChrome 后缀会被 WAF 返 403（见文件头「坑 2」）
    const major = chromeMajor(bin);
    if (major) {
      args.push('--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Safari/537.36');
    }
  }

  // 受限沙箱里 Chromium 自己的沙箱起不来，会 abort（见文件头「坑 1」）
  const sandbox = inRestrictedSandbox();
  if (sandbox) {
    args.push('--no-sandbox');
    if (sandbox !== '命令行参数') {
      console.log('检测到受限沙箱环境（' + sandbox + '）：已补 --no-sandbox');
      console.log('  ↳ Chromium 自带沙箱在此环境无法初始化，不关会直接崩');
    }
  }

  // 避免被判定为后台标签页而降频
  args.push('--disable-backgrounding-occluded-windows');
  args.push(URL_START);

  // stderr 落进日志文件：崩溃时这是唯一能说明原因的东西。
  // 刻意不用 pipe——本进程写完 pid 就退出，管道断开后 Chrome 再写 stderr 会
  // 收到 SIGPIPE。重定向到文件则 fd 由子进程自己持有，父进程退出毫无影响。
  let errFd = null;
  try { errFd = fs.openSync(LOG_FILE, 'w', 0o600); } catch (e) { errFd = null; }
  const child = spawn(bin, args, {
    detached: true,
    stdio: ['ignore', 'ignore', errFd === null ? 'ignore' : errFd]
  });
  child.unref();
  if (errFd !== null) { try { fs.closeSync(errFd); } catch (e) { /* 子进程已复制一份 */ } }

  try { fs.writeFileSync(PID_FILE, String(child.pid), { mode: 0o600 }); } catch (e) { /* 忽略 */ }

  console.log('正在启动浏览器…（pid=' + child.pid + '）');
  console.log('profile     ' + PROFILE);
  console.log('  ↳ 一次性目录，--close 时删除；磁盘占用不累积');

  for (let i = 0; i < 20; i++) {
    await sleep(600);
    const v = await httpGetJson('/json/version');
    if (v) {
      console.log('');
      console.log('就绪：' + (v.Browser || 'unknown'));
      console.log('调试端点  http://127.0.0.1:' + PORT);
      console.log('');
      console.log('请在弹出的窗口里登录。登录完成后 token 会写入工程目录的');
      console.log('data/.sony-accounts.json（约 1.5 KB），之后约 30 天不再需要浏览器。');
      return 0;
    }
    // 进程已经没了 → 是崩溃而非慢启动，立刻报错别让人干等 12 秒
    if (!isAlive(child.pid)) {
      console.error('');
      console.error('浏览器启动后立即退出（pid=' + child.pid + ' 已不存在）。');
      const tail = tailLog(6);
      if (tail) {
        console.error('Chrome 最后输出（' + LOG_FILE + ' 尾部）：');
        for (const line of tail.split('\n')) console.error('  ' + line.trim());
      }
      if (/Failed to initialize sandbox|Operation not permitted/i.test(tail)) {
        console.error('');
        console.error('↑ 关键信息：Chromium 的沙箱初始化被系统拒绝。这不是 Chrome 装坏了，');
        console.error('  而是当前进程继承了受限权限。解法：--no-sandbox 重试');
        console.error('  （或设 SONY_AUTOBUY_NO_SANDBOX=1），也可以直接在你自己的终端里跑。');
      } else if (/403|Forbidden/i.test(tail)) {
        console.error('');
        console.error('↑ 关键信息：被站点 WAF 拦截（403）。仅 headless 模式会出现，');
        console.error('  去掉 --headless 用桌面模式重试。');
      } else {
        console.error('');
        console.error('其它常见原因：');
        console.error('  1) 另一个 Chrome 实例正用着调试端口 ' + PORT + '（--close 或换 --port）');
        console.error('  2) 无图形环境（远程/无桌面）—— 加 --headless 重试');
        console.error('  3) 受限沙箱 —— 加 --no-sandbox 重试');
      }
      // 崩溃后别把垃圾留在 /tmp
      removeProfileDir(PROFILE);
      clearPidFile();
      return 1;
    }
  }
  console.error('浏览器启动超时（进程仍存活但调试端口无响应）。');
  console.error('若在无图形环境运行，请加 --headless 重试。');
  return 1;
}

(async () => {
  if (has('close')) process.exit(await close());
  process.exit(await open());
})();
