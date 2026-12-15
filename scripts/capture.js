// 浏览器端抓取脚本（SonyStyle 登录态）
//
// 用法：读取本文件全文，作为 chrome-devtools MCP `evaluate_script` 的 `function` 参数内联注入
//（不要传 sourcePath——该参数在部分工作区会被 roots 校验拒绝）。
// 强烈建议同时传 filePath，让抓取结果（含完整 token）直接写到本地临时文件，
// 这样 token 不会出现在对话上下文或日志里。
//
// 识别策略：先按 key 名匹配，再按值特征兜底（JWT 三段 / RT- 开头 / AT- 开头），
// 避免站点把 key 改名后脚本失效。昵称与客户ID 从 id_token 的 JWT payload 解出。
//
// 鉴权只需 id_token（Authorization: Bearer），不需要任何额外校验头。

() => {
  const asText = (v) => {
    if (typeof v !== 'string') return '';
    let s = v.trim();
    // 少数站点把 token 以 JSON 字符串形式存储（值外层带引号），尝试解一层
    if (s.startsWith('"') && s.endsWith('"')) {
      try { const p = JSON.parse(s); if (typeof p === 'string') s = p; } catch (e) { /* 忽略 */ }
    }
    return s;
  };

  const decodeJwtPayload = (jwt) => {
    try {
      const seg = String(jwt).split('.')[1];
      if (!seg) return null;
      const b64 = seg.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64);
      let utf8 = '';
      for (let i = 0; i < bin.length; i++) {
        utf8 += '%' + bin.charCodeAt(i).toString(16).padStart(2, '0');
      }
      const obj = JSON.parse(decodeURIComponent(utf8));
      return obj && typeof obj === 'object' ? obj : null;
    } catch (e) { return null; }
  };

  const looksJwt = (s) => /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s);
  const all = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      const v = asText(localStorage.getItem(k));
      if (v) all[k] = v;
    }
  } catch (e) { /* localStorage 不可访问时返回空结果，由上层判断 */ }

  const pick = (test) => Object.entries(all).filter(([k, v]) => test(k, v));

  let idHits = pick((k, v) => /id[_-]?token/i.test(k) && looksJwt(v));
  if (!idHits.length) idHits = pick((k, v) => {
    if (!looksJwt(v)) return false;
    const p = decodeJwtPayload(v);
    return !!(p && (p.exp || p.sub));
  });

  let rtHits = pick((k, v) => /refresh[_-]?token/i.test(k) && /^RT-/i.test(v));
  if (!rtHits.length) rtHits = pick((k, v) => /^RT-[A-Za-z0-9_-]+$/i.test(v));

  let atHits = pick((k, v) => /access[_-]?token/i.test(k) && /^AT-/i.test(v));
  if (!atHits.length) atHits = pick((k, v) => /^AT-[A-Za-z0-9_-]+$/i.test(v));

  const idToken = (idHits[0] || [])[1] || '';
  const payload = decodeJwtPayload(idToken);
  const identity = {
    nickname: String((payload && (payload.preferred_username || payload.sub)) || asText(localStorage.getItem('nickname')) || ''),
    customerID: String((payload && (payload.bpid || payload.customerID || payload.customer_id)) || asText(localStorage.getItem('customerID')) || ''),
    sub: String((payload && payload.sub) || '')
  };

  return {
    capturedAt: new Date().toISOString(),
    origin: location.origin,
    matchedKeys: Array.from(new Set([...idHits, ...rtHits, ...atHits].map((h) => h[0]))),
    tokens: {
      id_token: idToken,
      refresh_token: (rtHits[0] || [])[1] || '',
      access_token: (atHits[0] || [])[1] || '',
      token_type: 'bearer'
    },
    identity
  };
}
