'use strict';
// 邮件通知模块：读取 data/.mail.json，封装 nodemailer。
// 设计原则：邮件是可选功能——未配置（文件缺失/字段不全/仍是占位值）时静默跳过，
//           发送失败绝不抛异常、绝不阻塞抢单主流程；所有异常内部消化并返回结果对象。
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
const MAIL_FILE = path.join(resolveDataDir(), '.mail.json');

let transporter = null;
let cfg = null;

// 返回配置对象；未配置或缺字段时返回 null（不抛错）——邮件是可选的
function loadConfig() {
  if (cfg) return cfg;
  let raw;
  try { raw = fs.readFileSync(MAIL_FILE, 'utf8'); }
  catch (e) { return null; }
  let c;
  try { c = JSON.parse(raw); }
  catch (e) { return null; }
  if (!c || !c.smtp || !c.smtp.host || !c.smtp.port || !c.smtp.auth || !c.to) return null;
  if (!c.smtp.auth.user || !c.smtp.auth.pass) return null;
  // 识别 init.js 生成的占位值，视为「未配置」——避免往假地址发邮件刷 WARN
  const placeholder = /example\.com|示例|授权码|收件邮箱|发件邮箱|请填写|smtp\.example/i;
  if (placeholder.test(String(c.to)) || placeholder.test(String(c.smtp.host)) ||
      placeholder.test(String(c.smtp.auth.user)) || placeholder.test(String(c.smtp.auth.pass))) return null;
  cfg = c;
  return cfg;
}

// 对外：邮件是否已配置
function isConfigured() { return !!loadConfig(); }

function getTransporter() {
  if (transporter) return transporter;
  const c = loadConfig();
  if (!c) return null;
  const nodemailer = require('nodemailer');
  transporter = nodemailer.createTransport({
    host: c.smtp.host,
    port: Number(c.smtp.port),
    secure: !!c.smtp.secure,
    auth: c.smtp.auth,
    pool: true,               // 复用连接，避免每封邮件都重新握手
    maxConnections: 2,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  });
  return transporter;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtTime() {
  try {
    return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  } catch (e) { return new Date().toISOString(); }
}

// rows: [[label, value], ...]
function buildHtml(title, rows, note) {
  const rowHtml = (rows || []).map(function (r) {
    return '<tr>' +
      '<td style="padding:7px 12px;color:#555;font-size:13px;white-space:nowrap;border-bottom:1px solid #eee;">' + esc(r[0]) + '</td>' +
      '<td style="padding:7px 12px;color:#111;font-size:13px;font-weight:600;border-bottom:1px solid #eee;word-break:break-all;">' + esc(r[1]) + '</td>' +
      '</tr>';
  }).join('');
  return '<div style="margin:0;padding:20px;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',sans-serif;">' +
    '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06);">' +
    '<div style="padding:18px 22px;background:#e60012;color:#fff;font-size:17px;font-weight:700;">' + esc(title) + '</div>' +
    '<div style="padding:8px 6px 4px;">' +
    '<table style="width:100%;border-collapse:collapse;">' + rowHtml + '</table>' +
    '</div>' +
    (note ? '<div style="padding:12px 22px;color:#888;font-size:12px;line-height:1.6;border-top:1px solid #f0f0f0;">' + esc(note) + '</div>' : '') +
    '<div style="padding:10px 22px;color:#aaa;font-size:11px;text-align:right;">Sony Autobuy · ' + esc(fmtTime()) + '</div>' +
    '</div></div>';
}

function buildText(title, rows, note) {
  const lines = (rows || []).map(function (r) { return r[0] + '：' + r[1]; });
  return title + '\n' + '─'.repeat(20) + '\n' + lines.join('\n') +
    (note ? '\n\n' + note : '') + '\n\nSony Autobuy · ' + fmtTime();
}

// 发送邮件；永不抛异常。返回 { ok:boolean, skipped?:boolean, messageId?, error? }
// 未配置邮件时返回 { ok:true, skipped:true } —— 静默跳过，不算失败。
// subject: 邮件主题；title: 正文大标题；rows: key-value 行；note: 底部备注
async function sendMail(subject, title, rows, note) {
  try {
    const c = loadConfig();
    if (!c) return { ok: true, skipped: true };
    const info = await getTransporter().sendMail({
      from: '"Sony Autobuy" <' + c.smtp.auth.user + '>',
      to: c.to,
      subject: subject,
      text: buildText(title, rows, note),
      html: buildHtml(title, rows, note)
    });
    return { ok: true, messageId: info && info.messageId || '' };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

module.exports = { sendMail, fmtTime, isConfigured, MAIL_FILE };
