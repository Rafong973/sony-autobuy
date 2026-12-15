# 如何拿到并选好目标商品的 SKU

SKU 是 SonyStyle 内部的 **8D 编码**（`P` 开头，例如 `P18067105`）。脚本所有接口都用它，不能用商品页 URL 里的英文名（如 `mdr_3r`）代替。**同一个商品链接常有多个颜色/规格变体，各自是独立 SKU、独立库存**，所以拿到链接后要先列出全部 SKU 让用户选，而不是默认用页面打开的那一个。

## 收到链接的标准动作

用户常说「帮我抢购/购买这个商品：<URL>」。收到链接先做：

1. **脚本抓全部 SKU**（纯接口、无需浏览器/登录）：

   ```bash
   node <SKILL_DIR>/scripts/fetch-skus.js --url "<商品URL>"
   # 用户直接给了 SKU 时：
   node <SKILL_DIR>/scripts/fetch-skus.js --sku P18066407
   ```

   返回 `{ ok, productName, currentSku, skus:[{sku,name,dimension,cnName,isCur}], count }`。
2. **弹列表让用户选**：渲染成表格（序号 / SKU / 名称 / 是否当前款式），用 AskUserQuestion 让用户选要抢的 SKU。用户选定的 SKU 才传给 `configure.js --sku`。
3. **价格由 SKU 决定，无需另填金额**：服务端按 SKU 定价，脚本不设金额围栏。因此选款这一步是**唯一的防错环节**——务必让用户确认到具体 SKU（含颜色/规格），选错就会买到错的商品。

## 脚本用的接口（推荐，无需浏览器/登录）

`fetch-skus.js` 用两个索尼公开接口，都不需要 Cookie，Node 原生 fetch 即可：

| 步骤 | 接口 | 作用 |
|---|---|---|
| 1（给 URL 时） | `GET <商品页URL>` | 从 HTML 里正则取 `currentEightd = "P18066407"`，得到当前 SKU。用户直接给 `--sku` 时跳过。 |
| 2 | `GET https://www.sonystyle.com.cn/services/sonystyle/pdpDetail?sku=<当前SKU>` | 返回 `{code:200, data:[{children:[{sku,name,cnName,title,isCur}, ...]}]}`，`children` 就是全部颜色/规格变体，与商品页 Vue 的 `skuData` 一致。 |

- 输出按「当前 SKU 优先」排序，`sku` 形如 `P18066407`，`name` 是颜色/规格短名，`dimension` 通常是「颜色」，`isCur:true` 是页面默认打开的款式——**用户想抢的可能是别的颜色，务必让其确认**。
- 仅读取，不触碰登录态或下单接口；传 `--sku` 时无需商品 URL。
- 站点若改了接口路径/字段，`fetch-skus.js` 会返回 `ok:false` 和具体错误，此时用下面方法兜底。

实测示例：WH-CH530 一次抓到 6 个 SKU —— 黑 `P18066405`、白 `P18066406`、宝石蓝 `P18066407`、活力红 `P18066408`、粉红 `P18066409`、薄荷绿 `P18066419`；MDR-3R 只有 1 个 `P18067105`（银）。

## 方法二：浏览器 Network 抓（脚本失败时手动兜底）

1. 用 Chrome 打开目标商品详情页，F12 → Network → 勾选 `Preserve log`，刷新。
2. 找 `pdpDetail?sku=` 或 `/o2inv/v1/inv-query/batch/shop-stock` / `/o2ckt/v1/order-settlements/buy-now`。
3. `pdpDetail` 响应 `data[].children` 即全部变体；库存/下单接口的 Request Payload 里 `platformSkuCode` / `skuCode` / `sourceSkuCode` 是当前 SKU。
4. 例：`{"platformSkuList":[{"platformSkuCode":"P12345678",...}]}` → SKU = `P12345678`。

## 方法三：页面源码里搜

商品页 HTML 或 Elements 里全局搜 `currentEightd` / `P180`（SKU 基本都以 `P180` 开头）/ `skuCode`。注意**页面 HTML 通常只含当前 SKU**，全部变体是接口注入的——所以优先用 `fetch-skus.js`。

## 方法四：用户直接提供

用户给了明确 SKU 就跳过抓取，直接用它配置。若用户只说颜色（如"要白色"），用 `fetch-skus.js` 抓列表、对上名称后再确认编码。

## 校验 SKU 是否有效

拿到 SKU 后用脚本真实查一次库存（只读、不下单、不花钱）：

```bash
node <skill>/scripts/control.js --dir <工作目录> --env prod check
```

或先用测试商品熟悉流程：

```bash
node <skill>/scripts/control.js --dir <工作目录> --env test check
```

- 返回库存数量/状态（哪怕是缺货 `STOCK_OUT`）→ SKU 有效。
- 报错 401 → 凭证问题，见 `troubleshooting.md`。
- 报错业务失败或查不到 → SKU 可能不对，重新抓取确认。

## 关于价格

`pdpDetail` 接口只返回变体的 SKU / 名称 / 尺寸维度，**不返回价格**，所以无法在选款阶段自动带出金额。

这也正是取消金额围栏的原因：既然价格只能通过结算单才拿得到，而目标商品又已经由 SKU 唯一确定，再让用户手工填一个上限就只是重复劳动，还容易填错（填低了有货也被拦，填高了等于没保护）。脚本现在的做法是：

- 下单完全依赖 `CFG.SKU`
- 结算单生成后只校验「能读到有效实付金额」（读不到说明结算单本身没建好）
- 不再与任何上限比对

**代价**：选了贵价款不会有任何提醒。所以 SKU 必须确认清楚。想先看实际要付多少，用 `SETTLE` 模式跑一次，日志里的 `结算明细` 会打印 `paidAmount`。
