# SonyStyle 抢单接口与鉴权（逆向自站点 JS）

这些接口来自站点 JS（`clientlib-ajax.js` / `clientlib-ajax-all.js` / `clientlib-getorder.js`），脚本直接调用，**不依赖浏览器**。

## Base URL 与公共头

```
BASE  = https://nsp-capi.sonystyle.com.cn
TOKEN = https://login.sonystyle.com.cn/api/sso/protocol/oidc/token
```

所有业务接口都要带：

```
Authorization: Bearer <id_token>
Content-Type: application/json;charset=UTF-8
sourceType: aem
x-channel-type: PC
x-lang: zh_CN
x-online-shop: OW-1
x-tenant: AJ/YIM/woRTTVyssCtpIkw==
x-site: O2_DTC
x-currency: CNY
```

**关键认知：Cookie 无效。** 站点 axios 请求 `withCredentials:false`，鉴权只看 Bearer `id_token`。抓凭证要取 localStorage 里的 token，不是浏览器 Cookie。

## OIDC 刷新

```
POST https://login.sonystyle.com.cn/api/sso/protocol/oidc/token
Content-Type: application/x-www-form-urlencoded

code=&grant_type=refresh_token
&client_id=fPc8h776g3XvHLcHrxd523g9E1do4C3093L5
&client_secret=F93EnAQ9FBz9
&redirect_uri=https://www.sonystyle.com.cn/content/sonystyle/common/idaas_oidc.html
&refresh_token=<RT-...>
```

`id_token` 有效期 3 小时，脚本提前 120 秒自动刷新；`refresh_token` 约 30 天。

## 业务接口

| 用途 | 方法 | 路径 |
|---|---|---|
| 查库存 | POST | `/o2inv/v1/inv-query/batch/shop-stock` |
| 查收货地址列表 | GET | `/o2cum/v1/bp-address` |
| 改结算单收货地址（用户选中地址后，buy-now 生成结算单即调此接口改成选中地址） | PUT | `/o2ckt/v1/order-settlements/modify-address` |
| 加购物车 | POST | `/o2cart/v1/carts/save-by-product` |
| 生成结算单（buy-now） | POST | `/o2ckt/v1/order-settlements/buy-now` |
| 查结算明细 | GET | `/o2ckt/v1/order-settlements/settlement-detail?settlementCode=` |
| 提交订单 | POST | `/o2ord-b2c/v1/order-settlements/submit-order` |
| 查订单详情 | GET | `/o2ord-b2c/v1/order-trades/detail/{platformOrderCode}` |
| 取消订单 | GET | `/o2ord-b2c/v1/order-trades/cancel-order?platformOrderCode=` |

### 查库存 payload

```json
[{"onlineShopCode":"OW-1","platformSkuList":[{"platformSkuCode":"<SKU>","skuCode":"<SKU>","skuTypeCode":"SINGLE"}]}]
```

返回里取 `r[0].platformSkuList[0]`：`available`（数量）、`stockStatusCode`、`stockStatusMeaning`。

### buy-now payload

```json
{"sourceSkuCode":"<SKU>","deliveryTypeCode":"EXPRESS_DELIVERY","skuCode":"<SKU>",
 "quantity":1,"platformSkuCode":"<SKU>","catalogVersionCode":"OW-1",
 "oyInterestsFlag":0,"isGovernmentOrder":0,"addonPurchaseGoods":[]}
```

返回 `settlementCode`。

### 结算明细的关键字段

`tempOrderInfo` 下：`paidAmount`（**实付，护栏看这个，不是 totalAmount**）、`totalAmount`、`tradeAddress.addressCode`、`tradeInvoice`、`tempOrderList[0].tempTradeOrderEntries[]`。

注意 `tradeInvoice` 在刚 buy-now 后恒为 `null`，是页面尚未加载完的中间态，**不能当作硬拦截条件**。

### 提交订单 payload

```json
{"nickName":"<账号真实昵称>","settlementCode":"<结算单号>",
 "autoRegisterFlag":false,"acceptedFlag":true,"orderRemarks":""}
```

`nickName` 必须和账号真实昵称一致，写错可能下单失败。返回数组首项的 `platformOrderCode` 即订单号。

提交成功只是生成**待支付订单**（`paidFlag:0`），脚本不会也不能代付款。

### 收货地址

查地址列表 `GET /o2cum/v1/bp-address` 直接返回地址数组。每个地址项的字段：`addressCode`、`contact`、`mobilePhone`、`streetName`、`regionCode`/`regionName`、`cityCode`/`cityName`、`districtCode`/`districtName`、**`defaultFlag`**（`1` = 默认地址）。

**默认地址判定**：`defaultFlag == 1`（脚本兼容数值 1 / 字符串 '1' / true）。

**用户选择地址（当前机制）**：选完 SKU 后由 Skill 弹对话框，逐账号列出全部地址（含 `addressCode`、脱敏收件信息），用户为每个账号挑一个地址，存到 `data/.address-selection.json`（`{账号名: addressCode}`，600）。下单时 `buy-now` 生成结算单后立刻调改地址接口把结算单地址换成用户选中的那个，再 inspect、提交。某账号没有地址 → 停止作业、引导去地址页填写后重新发起。没登记选择的账号回退到默认地址（向后兼容旧配置）。

**改地址 payload**（实测确认）：

```http
PUT /o2ckt/v1/order-settlements/modify-address
{"settlementCode":"<buy-now 返回的结算单号>","addressCode":"<选中的地址编码>"}
→ {"success":true}
```

只传 `addressCode`（不带 settlementCode）会报 `参数settlementCode 非法`，两个都要传。

**地址页**：`https://www.sonystyle.com.cn/sonyclub/address.html`（个人中心 → 地址管理）。地址是账号绑定的，多账号场景必须每个账号各自选、各自有地址。

浏览器侧检查脚本 `scripts/check-address.js` 与 `capture.js` 用同一套 token 识别逻辑，在用户登录后的页面里内联注入，返回 `hasDefault` / `count` / 脱敏地址摘要，不返回完整手机号。

## 风控

- 高频请求（间隔 0，几秒上百次）会触发阿里云 WAF `403`，甚至 IP 级封禁。
- 实测 `submit-order` 写接口更容易被 403；读接口（查库存）通常正常。
- 脚本策略：正常 2s 轮询；403/429/503 后指数退避 15s→30s→…→300s。
- **403 的致命窗口**：下单被拦后退避十几秒，货可能已被别人抢走，此时补提交结算单会返回 `product_not_enough`。
