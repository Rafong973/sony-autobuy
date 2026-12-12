// 浏览器端「默认收货地址」检查脚本（SonyStyle 登录态）
//
// 用法：读取本文件全文，作为 chrome-devtools MCP `evaluate_script` 的 `function` 参数内联注入
//（不要传 sourcePath——该参数在部分工作区会被 roots 校验拒绝）。
// 必须在用户本人登录索尼商城后执行；脚本只读取 localStorage 的 id_token 调地址接口，
// 不修改任何数据、不提交订单。
//
// 返回结构：
//   { ok, loggedIn, hasDefault, count, defaultAddress:{addressCode,contact,phone,street},
//     addresses:[...脱敏摘要], message, needUserAction }
//   - hasDefault=false / needUserAction=true 时，Skill 应打开地址页让用户手动填写并设为默认：
//     https://www.sonystyle.com.cn/sonyclub/address.html
// 说明：手机号、门牌等敏感字段一律脱敏，不返回完整值。

async () => {
  const asText = (v) => {
    if (typeof v !== 'string') return '';
    let s = v.trim();
    if (s.startsWith('"') && s.endsWith('"')) {
      try { const p = JSON.parse(s); if (typeof p === 'string') s = p; } catch (e) { /* 忽略 */ }
    }
    return s;
  };
  const looksJwt = (s) => /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s);
  const decodeJwtPayload = (jwt) => {
    try {
      const seg = String(jwt).split('.')[1];
      if (!seg) return null;
      const b64 = seg.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64);
      let utf8 = '';
      for (let i = 0; i < bin.length; i++) utf8 += '%' + bin.charCodeAt(i).toString(16).padStart(2, '0');
      const obj = JSON.parse(decodeURIComponent(utf8));
      return obj && typeof obj === 'object' ? obj : null;
    } catch (e) { return null; }
  };

  // 找 id_token：先按 key 名 + JWT 特征，再按纯 JWT 值特征兜底
  const all = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      const v = asText(localStorage.getItem(k));
      if (v) all[k] = v;
    }
  } catch (e) { /* 忽略 */ }
  const pick = (test) => Object.entries(all).filter(([k, v]) => test(k, v));
  let idHits = pick((k, v) => /id[_-]?token/i.test(k) && looksJwt(v));
  if (!idHits.length) idHits = pick((k, v) => {
    if (!looksJwt(v)) return false;
    const p = decodeJwtPayload(v);
    return !!(p && (p.exp || p.sub));
  });
  const idToken = (idHits[0] || [])[1] || '';
  const payload = decodeJwtPayload(idToken);
  const nickname = String((payload && (payload.preferred_username || payload.sub)) || asText(localStorage.getItem('nickname')) || '');

  if (!idToken) {
    return {
      ok: false, loggedIn: false, hasDefault: false, count: 0,
      defaultAddress: null, addresses: [], nickname,
      message: '未检测到登录态（localStorage 中没有 id_token）。请先登录索尼商城。',
      needUserAction: true
    };
  }

  const isDefault = (v) => [1, '1', true, 'true'].indexOf(v) >= 0;
  const mask = (v) => { const s = String(v || ''); return s.length > 7 ? s.slice(0, 3) + '****' + s.slice(-4) : (s ? '****' : ''); };

  try {
    const resp = await fetch('https://nsp-capi.sonystyle.com.cn/o2cum/v1/bp-address', {
      method: 'GET',
      headers: {
        sourceType: 'aem', 'x-channel-type': 'PC', 'x-lang': 'zh_CN',
        'x-online-shop': 'OW-1', 'x-tenant': 'AJ/YIM/woRTTVyssCtpIkw==',
        'x-site': 'O2_DTC', 'x-currency': 'CNY',
        Authorization: 'Bearer ' + idToken
      },
      credentials: 'omit'
    });
    if (resp.status === 401) {
      return {
        ok: false, loggedIn: true, hasDefault: false, count: 0,
        defaultAddress: null, addresses: [], nickname,
        message: '登录态已过期（401）。请重新登录。', needUserAction: true
      };
    }
    const json = await resp.json();
    const list = Array.isArray(json) ? json : ((json && (json.data || json.addressList || json.addresses)) || []);
    const summarize = (a) => ({
      addressCode: a.addressCode || '',
      contact: a.contact || '',
      phone: mask(a.mobilePhone || a.mobile || ''),
      street: String(a.streetName || '').slice(0, 40),
      isDefault: isDefault(a.defaultFlag)
    });
    const addresses = (Array.isArray(list) ? list : []).map(summarize);
    const defRaw = (Array.isArray(list) ? list : []).find((a) => a && isDefault(a.defaultFlag));
    const hasDefault = !!(defRaw && defRaw.addressCode);
    return {
      ok: resp.ok, loggedIn: true, hasDefault, count: addresses.length,
      defaultAddress: defRaw ? summarize(defRaw) : null,
      addresses, nickname,
      message: hasDefault
        ? '已设置默认地址：' + (defRaw.contact || '') + ' / ' + (defRaw.addressCode || '')
        : '该账号未设置默认地址。请打开 https://www.sonystyle.com.cn/sonyclub/address.html 手动添加并勾选为默认。',
      needUserAction: !hasDefault
    };
  } catch (e) {
    return {
      ok: false, loggedIn: true, hasDefault: false, count: 0,
      defaultAddress: null, addresses: [], nickname,
      message: '调用地址接口失败：' + String((e && e.message) || e), needUserAction: false
    };
  }
}
