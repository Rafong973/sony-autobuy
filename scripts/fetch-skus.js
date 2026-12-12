#!/usr/bin/env node
'use strict';
// 纯接口获取商品的全部 SKU（不打开浏览器、不需要登录）。
//
// 用法：
//   node fetch-skus.js --url <商品详情页 URL>
//   node fetch-skus.js --sku P18066407
//
// 原理（两条索尼公开接口，均无需 Cookie）：
//   1) 商品页 HTML 里有 `currentEightd = "P18066407"` → 拿到当前 SKU。
//      若用户直接给 --sku，跳过这步。
//   2) GET https://www.sonystyle.com.cn/services/sonystyle/pdpDetail?sku=<当前SKU>
//      返回 { code:200, data:[{children:[{sku,name,cnName,title,isCur,...}, ...]}] }
//      children 就是该商品全部颜色/规格变体（与商品页 Vue $data.skuData 一致）。
//
// 输出 JSON（写到 stdout）：
//   { ok, url, productName, currentSku, skus:[{sku,name,dimension,cnName,isCur}], count, message }
//   - skus 按当前 SKU 优先排序；每项 sku 形如 P18066407。
//   - 只读取，不涉及任何登录态/下单接口。

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const URL_ARG = opt('url', '');
const SKU_ARG = opt('sku', '').toUpperCase();
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const SKU_RE = /^P\d{8}$/;

function fail(msg) {
  console.log(JSON.stringify({ ok: false, skus: [], count: 0, message: msg }, null, 2));
  process.exit(1);
}

async function httpGet(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
  return r;
}

// 从商品页 HTML 提取当前 SKU（8D 编码）
async function currentSkuFromUrl(productUrl) {
  let u;
  try { u = new URL(productUrl); }
  catch (e) { throw new Error('商品 URL 无效：' + productUrl); }
  if (!/sonystyle\.com\.cn$/.test(u.hostname)) throw new Error('不是索尼商城链接：' + u.hostname);
  const html = await (await httpGet(productUrl)).text();
  const m = html.match(/currentEightd\s*=\s*["'](P\d{8})["']/) ||
            html.match(/name=["']sku["']\s+value=["'](P\d{8})["']/);
  if (!m) throw new Error('商品页里找不到 currentEightd，请确认是 product 详情页而非列表页');
  return m[1].toUpperCase();
}

// 用 pdpDetail 接口取全部变体
async function variantsFromPdp(currentSku) {
  const r = await httpGet('https://www.sonystyle.com.cn/services/sonystyle/pdpDetail?sku=' + encodeURIComponent(currentSku));
  const json = await r.json();
  if (json && json.code !== 200) throw new Error('pdpDetail 业务失败：code=' + json.code);
  const groups = Array.isArray(json && json.data) ? json.data : [];
  const seen = new Map();
  const add = (c, dim) => {
    const sku = String((c && c.sku) || '').toUpperCase();
    if (!SKU_RE.test(sku) || seen.has(sku)) return;
    seen.set(sku, {
      sku,
      name: String((c && c.name) || '').trim(),
      dimension: String((c && c.title) || dim || '').trim(),
      cnName: String((c && c.cnName) || '').trim(),
      isCur: !!(c && (c.isCur === true || c.isCur === 'true' || c.isCur === 1 || sku === currentSku))
    });
  };
  groups.forEach(g => {
    const children = Array.isArray(g && g.children) ? g.children : [];
    children.forEach(c => add(c, g && g.title));
    // 有的分组只给逗号串（无 children）
    if (!children.length && g && typeof g.sku === 'string') {
      String(g.sku).split(/[,，\s]+/).forEach(s => add({ sku: s, title: g.title }, g.title));
    }
  });
  if (seen.has(currentSku)) seen.get(currentSku).isCur = true;
  else add({ sku: currentSku, name: '当前款式' }, '');
  const skus = Array.from(seen.values());
  skus.sort((a, b) => (b.isCur ? 1 : 0) - (a.isCur ? 1 : 0));
  return skus;
}

async function main() {
  if (!URL_ARG && !SKU_ARG) fail('缺少参数：--url <商品URL> 或 --sku <SKU>');
  let currentSku = SKU_ARG;
  let productUrl = URL_ARG;
  try {
    if (!currentSku && URL_ARG) currentSku = await currentSkuFromUrl(URL_ARG);
    if (!SKU_RE.test(currentSku)) fail('无法得到有效的当前 SKU（应形如 P18066407）');
    const skus = await variantsFromPdp(currentSku);
    if (!skus.length) fail('pdpDetail 未返回任何变体，SKU 可能已下架');
    const first = skus.find(s => s.isCur) || skus[0];
    const productName = String((first.cnName || '').split(' ')[0] || '').trim();
    console.log(JSON.stringify({
      ok: true,
      url: productUrl,
      productName,
      currentSku,
      skus,
      count: skus.length,
      message: '获取成功：' + (productName || '该商品') + ' 共 ' + skus.length + ' 个 SKU（当前 ' + currentSku + '）。'
    }, null, 2));
  } catch (e) {
    fail('获取失败：' + ((e && e.message) || String(e)));
  }
}

main();
