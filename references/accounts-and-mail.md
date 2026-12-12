# 账号与邮件配置格式

所有敏感文件都放在工作目录的 `data/` 下，权限 600，已加入 .gitignore，不进 Skill 包、不进对话。

## 账号文件 `data/.sony-accounts.json`

```json
{
  "defaultAccount": "账号A",
  "accounts": [
    {
      "name": "账号A",
      "enabled": true,
      "nickname": "账号真实昵称",
      "customerID": "0011223344",
      "id_token": "eyJ...",
      "refresh_token": "RT-...",
      "access_token": "AT-...",
      "token_type": "bearer"
    },
    {
      "name": "账号B",
      "enabled": true,
      "nickname": "另一个账号昵称",
      "refresh_token": "RT-...",
      "id_token": ""
    }
  ]
}
```

字段规则：

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 账号唯一标识，日志、告警、`--account` 都用它。抓取时默认取昵称 |
| `enabled` | 否 | `false` = 停用，不参与下单；默认 `true` |
| `nickname` | **是** | 提交订单的 `nickName`，**必须和站点真实昵称一致**，填错会下单失败 |
| `customerID` | 否 | 客户 ID，抓 token 时从 JWT 的 `bpid` 自动解出 |
| `id_token` | 否 | 可留空，脚本首次运行会自动刷新补齐 |
| `refresh_token` | **是** | 登录态核心，失效需重新登录抓取 |
| `access_token` | 否 | 脚本主要用 id_token |

**多账号行为**：
- 查库存：每轮只请求一次，固定走 `defaultAccount`（避免无意义轮询）。
- 下单：查到有货后，所有 `enabled !== false` 的账号**同时**发起完整链路（各自建结算单、各自核对、各自提交），`Promise.allSettled` 并发，互不排队。
- 某账号失败（403/库存不足）不影响其他账号；任一账号命中风控会让下一轮整体退避。

**凭证互斥警告（务必让用户知道）**：浏览器页面与脚本共用 `refresh_token`。任一方刷新都会让另一方失效。所以：
- 抓 token 时先停掉正在值守的脚本。
- 不要同时运行两个共用同一账号的脚本实例（比如本地和云端）。
- 凭证失效会发告警邮件，恢复后发恢复邮件。

## 邮件文件 `data/.mail.json`（可选）

**邮件是可选功能**。文件缺失、字段不全，或仍是 `init.js` 生成的占位值（`example.com` / `授权码` / `收件邮箱` 等），脚本都会静默跳过所有邮件——不报错、不刷 WARN、不影响抢单。想收通知才需要填真实值。

```json
{
  "to": "收件邮箱@example.com",
  "smtp": {
    "host": "smtp.example.com",
    "port": 465,
    "secure": true,
    "auth": {
      "user": "发件邮箱@example.com",
      "pass": "SMTP 授权码"
    }
  }
}
```

- 每个账号需要在索尼商城地址簿里**至少有一个收货地址**。选完 SKU 后 Skill 会列出让你挑（见下方「收货地址」节），选中的地址真正用于下单；没地址的账号会停止作业、引导去地址页填写。
- `pass` 是 **SMTP 授权码**，不是邮箱登录密码。
- 常见：`smtp.exmail.qq.com:465 secure:true`、`smtp.qq.com:465 secure:true`。
- 可用 `control.js --dir <dir> mail-test` 发测试邮件验证连通。
- 邮件发送失败只会记日志，绝不阻塞抢单。

## 通知一览

| 通知 | 触发时机 | 环境 |
|---|---|---|
| 服务启动 | 每个值守进程启动 1 次 | test + prod |
| 登录态失效 / 恢复 | 凭证失效首次、恢复各 1 次，按账号独立去重 | test + prod |
| 库存更新 | 库存状态/数量变化（首次建基线不发，无变化不重复） | 仅 prod |
| 下单成功 | 加购 / 锁结算单 / 提交订单成功 | 仅 prod |
| 下单失败 | 护栏拦截 / 风控 403 / 业务失败（60s 同类型去重） | 仅 prod |

发货通知等系统邮件由 Sony 自行发送，与脚本无关。以上全部通知在未配置邮件时静默跳过。

## 收货地址（选完 SKU 后由用户选，真正用于下单）

地址是账号绑定的，**每个账号各选一个**，用户选中的地址会真正作为下单地址：脚本在 `buy-now` 生成结算单后调 `PUT /o2ckt/v1/order-settlements/modify-address`（payload `{settlementCode, addressCode}`）把地址改成选中的那个，再提交。

**操作流程**：

1. `control.js --dir <dir> address-list` —— 逐账号调 `GET /o2cum/v1/bp-address`，输出全部地址（`addressCode`、收件人、**打码手机号**、截断至 60 字的地址、`isDefault`、`selectedCode`），并给出 `missingAccounts` / `errorAccounts`。
2. Skill 弹对话框，逐账号让用户挑一个地址。
3. `control.js --dir <dir> address-set --selections '{"账号A":"10001"}'` —— 保存到 `data/.address-selection.json`（600，账号名→addressCode）。

| 检查结果 | 处理 |
|---|---|
| 每个账号都选好地址 | 可以下单/启动值守 |
| 某账号没有任何地址（`count=0`） | **停止作业**，引导用户打开 `https://www.sonystyle.com.cn/sonyclub/address.html` 登录后手动新增，填好后重新发起购买/抢购申请 |
| 查地址接口 401 | 登录态过期，先 `refresh`（`invalid_grant` 则重新登录抓 token）再重查 |
| 没登记选择的账号 | 回退用站点默认地址（向后兼容旧配置）；连默认都没有则护栏拦截不提交 |

浏览器侧辅助脚本 `scripts/check-address.js`：在用户已登录的页面内联注入，返回 `hasDefault` / `count` / 脱敏地址摘要，供 Skill 判断是否需要引导用户去地址页填写。
