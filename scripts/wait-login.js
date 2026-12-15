#!/usr/bin/env node
'use strict';
// 轮询等待用户登录完成（无需用户回复，事件驱动自动继续）。
//
// 两种模式：
//   --browser   通过 Chrome DevTools Protocol 读 localStorage（默认）
//   --file      监听一个凭证文件的 mtime（用户从别处导入 token 时用）
//
// 用法：
//   node wait-login.js [--timeout 600] [--interval 3] [--json]
//   node wait-login.js --browser --url-pattern sonystyle
//   node wait-login.js --file /path/to/captured.json
//
// 退出码：
//   0  检测到有效登录态（stdout 输出脱敏摘要，--json 输出完整 JSON）
//   2  超时未登录
//   3  连不上浏览器（CDP 端口未开）
//
// 提权说明：本脚本只读 localStorage 的「是否存在 token 及其长度」，
// 不打印 token 明文，避免凭证进入对话上下文或日志。

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { cdpPort } = require('./paths');

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const has = n => argv.includes('--' + n);

const TIMEOUT = Math.max(10, Number(opt('timeout', 600))) * 1000;
const INTERVAL = Math.max(1, Number(opt('interval', 3))) * 1000;
const JSON_OUT = has('json');
const FILE_TARGET = opt('file', null);
const URL_PATTERN = opt('url-pattern', 'sonystyle');
const PORT = cdpPort();

const t0 = Date.now();
function elapsed() { return ((Date.now() - t0) / 1000).toFixed(0) + 's'; }
function say(msg) {
  if (!JSON_OUT) process.stderr.write('[' + elapsed() + '] ' + msg + '\n');
}

function cdpList() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/list', timeout: 4000 }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('CDP 超时')); });
  });
}

// 在目标页面执行表达式，返回 byValue 结果
function evalOn(tab, expression, timeoutMs) {
  return new Promise(resolve => {
    let ws;
    try { ws = new WebSocket(tab.webSocketDebuggerUrl); } catch (e) { return resolve(null); }
    let settled = false;
    const done = v => { if (!settled) { settled = true; try { ws.close(); } catch (e) {} resolve(v); } };
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true }
    }));
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.id === 1) done(m.result && m.result.result ? m.result.result.value : null);
    };
    ws.onerror = () => done(null);
    setTimeout(() => done(null), timeoutMs || 8000);
  });
}

// 页面内探针：返回 token 存在情况（不含明文）
const PROBE = `(() => {
  const out = { url: location.href, tokens: {}, hasUsable: false, nickname: '' };
  try {
    const keys = ['id_token', 'refresh_token', 'access_token', '__IDassToken__'];
    for (const k of keys) {
      const v = localStorage.getItem(k) || '';
      if (!v) continue;
      out.tokens[k] = v.length;
      // id_token 是 JWT（>= 200 字符），refresh/access 是 RT-/AT- 前缀
      if (k === 'id_token' && v.length > 200) out.hasUsable = true;
      if ((k === 'refresh_token' || k === 'access_token') && v.length > 20 && !out.hasUsable) {
        // 只有 refresh/access 不足以直接下单，但说明已登录，继续观察 id_token
        out.partial = true;
      }
    }
    out.nickname = localStorage.getItem('nickname') || '';
  } catch (e) { out.error = String(e && e.message || e); }
  return JSON.stringify(out);
})()`;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitByBrowser() {
  say('等待浏览器登录（CDP 端口 ' + PORT + '，超时 ' + TIMEOUT / 1000 + 's，每 ' + INTERVAL / 1000 + 's 轮询）');
  let lastHint = '';
  while (Date.now() - t0 < TIMEOUT) {
    let tabs;
    try {
      tabs = await cdpList();
    } catch (e) {
      say('连不上 CDP（' + PORT + '）：' + e.message + '。请先用 control.js 打开登录浏览器。');
      return { code: 3 };
    }
    const page = tabs.find(t => t.type === 'page' && new RegExp(URL_PATTERN, 'i').test(t.url || ''));
    if (!page) {
      if (lastHint !== 'no-page') { say('未找到匹配「' + URL_PATTERN + '」的标签页，继续等待…'); lastHint = 'no-page'; }
      await sleep(INTERVAL);
      continue;
    }
    const raw = await evalOn(page, PROBE);
    let st = null;
    try { st = raw ? JSON.parse(raw) : null; } catch (e) { st = null; }
    if (st && st.hasUsable) {
      say('检测到登录态：' + (st.nickname || '(未知昵称)') + ' · id_token len=' + (st.tokens.id_token || 0));
      return { code: 0, state: st };
    }
    const hint = st ? Object.keys(st.tokens).join(',') || '无 token' : '读取失败';
    if (hint !== lastHint) { say('页面：' + String(st && st.url || page.url).slice(0, 60) + ' · ' + hint); lastHint = hint; }
    await sleep(INTERVAL);
  }
  say('超时未检测到登录');
  return { code: 2 };
}

async function waitByFile() {
  const target = path.resolve(FILE_TARGET);
  say('等待凭证文件出现：' + target);
  let lastMtime = 0;
  while (Date.now() - t0 < TIMEOUT) {
    try {
      const st = fs.statSync(target);
      if (st.size > 0 && st.mtimeMs !== lastMtime) {
        lastMtime = st.mtimeMs;
        // 简单校验：能解析出 tokens.id_token
        try {
          const j = JSON.parse(fs.readFileSync(target, 'utf8'));
          const tok = (j && j.tokens) || j || {};
          if (tok.id_token && String(tok.id_token).length > 200) {
            say('凭证文件就绪 len=' + String(tok.id_token).length);
            return { code: 0, state: { url: target, tokens: { id_token: String(tok.id_token).length }, nickname: (j.identity && j.identity.nickname) || '' } };
          }
          say('文件存在但 id_token 不可用，继续等待…');
        } catch (e) { /* 写入中，稍后重试 */ }
      }
    } catch (e) { /* 尚未出现 */ }
    await sleep(INTERVAL);
  }
  say('超时未拿到凭证');
  return { code: 2 };
}

(async () => {
  const res = FILE_TARGET ? await waitByFile() : await waitByBrowser();
  if (JSON_OUT) {
    console.log(JSON.stringify(res.code === 0
      ? { ok: true, code: 0, state: res.state }
      : { ok: false, code: res.code }));
  }
  process.exit(res.code);
})();
