---
name: sony-autobuy
version: 1.0.0
display_name: 索尼商城抢购助手
display_name_en: Sony Store Auto-Buy
description: 索尼商城（sonystyle.com.cn）自动抢购工程。参数化 SKU 与下单模式，浏览器手动登录抓 token，多账号并发下单，Agent 后台任务值守（进度可见、可恢复），跨平台弹窗与邮件告警，风控退避。当用户说「帮我抢购/购买/下单（索尼）这个商品」并附 sonystyle.com.cn 商品链接，或要求蹲守/自动下单索尼商品、配置抢购账号、查询或停止抢购、处理登录失效与 WAF 403 时使用；也用于「继续抢购 xxx」「恢复抢购」「我有哪些抢购任务」这类恢复/查看已有任务的场景（按登记配置找回重启，不重走选款与选址）。
description_zh: 索尼商城（sonystyle.com.cn）自动抢购工程。参数化 SKU 与下单模式，浏览器手动登录抓 token，多账号并发下单，Agent 后台任务值守（进度可见、可恢复），跨平台弹窗与邮件告警，风控退避。当用户说「帮我抢购/购买/下单（索尼）这个商品」并附 sonystyle.com.cn 商品链接，或要求蹲守/自动下单索尼商品、配置抢购账号、查询或停止抢购、处理登录失效与 WAF 403 时使用；也用于「继续抢购 xxx」「恢复抢购」「我有哪些抢购任务」这类恢复/查看已有任务的场景（按登记配置找回重启，不重走选款与选址）。
description_en: Auto-buy toolkit for Sony Store China (sonystyle.com.cn). Parameterized SKU and order mode, manual browser login to capture tokens, concurrent multi-account ordering, agent background watching with visible and resumable progress, cross-platform desktop and email alerts, and WAF backoff. Use when the user asks to snipe, buy or order a Sony product with a sonystyle.com.cn link, wants stock watching or automatic ordering, manages buy accounts, queries or stops a running job, or hits expired login and WAF 403. Also handles "resume sniping xxx" and "what buy jobs do I have" by restoring registered job configs without re-picking SKU or address.
metadata:
  short-description: 索尼商城抢购（选款/选址/并发下单/后台值守/双通道通知）
agent_created: true
---

# Sony Autobuy — 索尼商城自动抢购工程

## 核心能力

完整参数化（SKU / 名称 / 下单模式 / 轮询间隔），选款与选址必做，多账号并发下单，后台值守可见、可恢复，双通道告警。三条关键语义：

- 查库存固定用**默认账号**；有货时所有启用账号**并发下单**，不排队。
- 每工作目录独立状态与停止标志，一机可同时守多个商品。
- 403/429/5xx 指数退避：15s 起（`ERROR_BACKOFF_SEC`），逐次翻倍，上限 300s。

细节见 `references/api-endpoints.md`（接口）、`references/finding-sku.md`（抓 SKU）、`references/troubleshooting.md`（排障）。

## 安全底线（不可绕过）

1. **登录必须用户本人完成**。Skill 只打开页面、轮询检测状态、抓 token，绝不代填密码/验证码。用 `wait-login.js` **轮询**等待登录完成（事件驱动，不需用户回复），检测到有效 `id_token` 即自动继续。
2. **模式**：默认 `SETTLE`（只锁结算单，用于验证）。**直接购买**分支选定即视为授权，直接 `ORDER` 提交、不再二次确认；**抢购**分支切 `ORDER` 前仍需确认一次（会连续产生真实待支付订单）。脚本不代付。
3. **商品由 SKU 唯一定位，不设金额围栏**：目标商品的价格由服务端按 SKU 定价，脚本不做金额比对。选款时必须让用户确认到具体 SKU（含颜色/规格），这是唯一防错环节。
4. **凭证不进对话、不进 Skill 包**：抓取结果用 `evaluate_script` 的 `filePath` 落临时文件，输出只打脱敏摘要，用完即删。
5. **抓 token 前先停服**：浏览器与脚本共用 `refresh_token`，任一方刷新都会踢掉另一方。

## 入口：先判意图，再动手

| 用户说什么 | 意图 | 走哪里 |
|---|---|---|
| 「帮我抢购这个商品：<URL>」 | 新任务 | Step 1→2→3→3.6→5→6（固定顺序见下） |
| 「**继续抢购** MDR-3R」「把 xx 的抢购重开」「恢复抢购」 | 恢复已有任务 | **不重走选款与选址**，见下节 |
| 有哪些值守任务 / 存哪了 | 查看 | `jobs.js list`（含存活状态、轮数、单数） |
| 只给 token + SKU | 新任务（跳过抓 SKU） | Step 1→2→3 的 3.4 直接导入→3.6→5→6 |
| 加第二/第三个账号 | 变更 | Step 3（停服→抓取→落盘→重启）→ Step 3.6 给新账号选址 |
| 只重新选地址 | 变更 | Step 3.6 |
| 看状态 / 停 / 重启 / 查日志 | 运维 | Step 7 |
| 有货没下单、403、凭证失效 | 排障 | Step 7 + `references/troubleshooting.md` |

**新任务固定顺序**：抓全部 SKU → 用户选款 → 逐账号选地址（Step 3.6）→ 二选一定模式。顺序不可乱，不要直接开跑。

### 恢复已有值守任务（说「继续抢购 xxx」时走这里）

值守任务首次启动时已自动登记，用户不必再给链接、不必重选 SKU 与地址。

1. **按名字找**（商品名 / SKU / 任务名都可）：`node <SKILL_DIR>/scripts/jobs.js find --query "MDR-3R"`。唯一命中返回 `ok:true` 与工作目录；多个命中需让用户指定；无命中提示去登记。
2. **读回配置并向用户复述**：商品、SKU、模式、间隔、账号数、已选地址数、上次第几轮/几单。直接读 `.job.json` 与心跳，**不要重问**。
3. **已在跑就别重启**：`find` 输出 `alive:true` 时只报进度（第 N 轮、库存 X、累计 Y 单）。
4. **未运行按原配置重启**（沿用原 MODE，不擅改）：`node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod daemon`，同样用后台任务方式，按 6B 格式汇报。
5. **用户同时改条件**（如「改成 5 秒一次」）：先 `configure.js` 改，再启动，然后 `jobs.js save` 刷新登记。

登记表：全局 `~/.sony-autobuy/jobs.json`（跨目录查找），每任务完整配置在 `<工作目录>/data/.job.json`。

### 选款（两种模式都必须做）

```bash
node <SKILL_DIR>/scripts/fetch-skus.js --url "<商品URL>"   # 或 --sku P18066407
```

纯 HTTP、无需登录，返回 `{ok, productName, currentSku, skus:[{sku,name,dimension,cnName,isCur}], count}`。接口原理与兜底见 `references/finding-sku.md`。

用表格向用户展示（序号 / SKU / 名称 / 是否当前款），再用 `AskUserQuestion` 选：选项标「名称 + SKU」如「宝石蓝 P18066407」；超过 4 个时选项放 4 个，其余让用户填 SKU（表格已列全）。**不替用户默认选**；即使他提过颜色也要确认。选定后 Step 2 的 `--sku` 用它，**不是** `currentSku`——不同颜色/规格是独立 SKU、独立库存，抢错款即使有货也没用。

### 二选一（`AskUserQuestion`，不要替用户决定）

| 选项 | 含义 | 后续 |
|---|---|---|
| **直接购买** | 查一次库存，有货下一单即止，不常驻 | Step 1→2→3→3.6→5→6A（`once`） |
| **抢购** | 后台无限值守，可连续多单，直到手动停；进度可见 | Step 1→2→3→3.6→5→6B（`daemon`） |

问法：「你是想【直接购买】现在买一次（有货就下一单即止），还是【抢购】后台蹲守持续下单？」用户已在请求里明说「直接买一次」或「一直蹲着抢」时可跳过提问，但要在回复里说明你的理解。两种模式的确认要求见安全底线 #2。

## 前置条件

- Node.js ≥ 22。`nodemailer` 由 `init.js` 自动装进实例。值守默认用 Agent 后台任务，**不需要 pm2**；仅跨会话/跨重启长期值守才用。
- 浏览器能力用本机已有的 `chrome-devtools` MCP（**不要另装浏览器工具**）。
- 用户自己的 SonyStyle 账号，每个账号需至少一个收货地址（可现场添加，见 Step 3.6）。
- 可选：SMTP 授权码用于邮件通知。不配也能抢单。

## Step 1 — 初始化工程

```bash
node <SKILL_DIR>/scripts/init.js --dir <工作目录>
```

默认 `<当前目录>/sony-autobuy`。复制的模板含干净代码，创建 `data/`（700）与 `logs/`，生成邮件配置占位与实例 `.gitignore`，并装依赖。重复运行安全：代码覆盖升级，用户数据（`config/prod.js`、`config/test.js`、`instance.json`、`data/.sony-accounts.json`、`data/.mail.json`、`data/.address-selection.json`、`data/.job.json`）绝不覆盖。

> `init.js` 拒绝把实例生成到开发工程内部（自动改到 `../sony-autobuy-instance`）；发布前跑 `node scripts/preflight.js` 自检。开发工程与运行实例的区分见 `references/troubleshooting.md` §12。

## Step 2 — 配置商品

```bash
node <SKILL_DIR>/scripts/configure.js --dir <工作目录> \
  --sku P12345678 --label EXAMPLE --mode SETTLE
```

参数：`--sku`（必填，价格随 SKU 由服务端决定）、`--label`（商品名）、`--mode`（`SETTLE`/`ORDER`，默认 SETTLE）、`--interval`（秒，≥1，默认 2）、`--qty`、`--name`（pm2 实例名）。只给要改的项，其余沿用。

**先保持 SETTLE**，验证链路（Step 5）通过、用户明确要求真下单后再切 `ORDER`。

## Step 3 — 登录并抓取凭证

**3.1 停服**（正在值守时）：`node <SKILL_DIR>/scripts/control.js --dir <工作目录> stop`

**3.2 打开登录浏览器（用户手动登录，你轮询等待）**：

```bash
node <SKILL_DIR>/scripts/open-browser.js
```

启动一个**一次性配置目录**的 Chrome（不干扰用户日常浏览器），入口是 `https://www.sonystyle.com.cn/sonyclub/my_order.html`：未登录时前端会自动跳登录页，已登录则直接显示用户信息，两种状态都能走通。**不要直接打开 `login.sonystyle.com.cn`**——token 最终写在 `www` 域的 localStorage（由回调页 `idaas_oidc.html` 写入），停在登录域会导致抓不到业务 token。

`--close` 时连临时目录带内容删除，磁盘占用恒为 0；上次被强杀留下的目录会在下次启动时自动回收重建。受限沙箱下脚本自动补 `--no-sandbox`（用户自己终端里不加）。启动失败先看 `<缓存>/chrome-stderr.log`，脚本会自动打印尾部几行。设计取舍见 `references/troubleshooting.md` §14。

然后**轮询等待登录完成，不要等用户回复**：

```bash
node <SKILL_DIR>/scripts/wait-login.js --timeout 600
```

- 退出码 `0` = 已登录（stderr 有进度日志，stdout 默认只输出脱敏摘要）
- 退出码 `2` = 超时未登录 → 提示用户重新登录后重跑
- 退出码 `3` = 连不上浏览器 → 先跑 `open-browser.js`

**关键：这是事件驱动而非对话驱动。** 你只需在轮询期间告诉用户「请在打开的浏览器里登录，我会自动检测」，然后等脚本返回即可继续，**不需要用户说「登录好了」**。登录页停留再久也不会中断任务。

**3.3 抓 token**：用 `chrome-devtools` MCP 的 `evaluate_script` 读取 `scripts/capture.js` **全文**内联注入（**不要传 `sourcePath`**，部分工作区会被 roots 校验拒绝）。同时传 `filePath` 指向缓存目录下的临时文件（如 `<缓存>/capture/captured-<时间戳>.json`），让完整 token 直接落盘、不进对话。随后：

```bash
node <SKILL_DIR>/scripts/save-account.js --dir <工作目录> --input <临时文件> --set-default
```

按昵称去重（已存在则更新凭证、保留启用状态），权限 600，输出仅脱敏摘要。**用完立即删除临时文件**。抓取脚本按**值特征**识别 token（JWT / `RT-` / `AT-`），不依赖固定 key，站点改 key 也不失效。

**3.4 直接导入分支**（用户直接给 token）：跳过浏览器，自行组装成 capture 格式写入临时文件再走 `save-account.js`：

```json
{"tokens":{"id_token":"...","refresh_token":"RT-...","access_token":"AT-...","token_type":"bearer"},
 "identity":{"nickname":"账号真实昵称","customerID":"..."}}
```

`nickname` 必须是 JWT payload 的 `preferred_username`/`sub` 或向用户确认——它是提交订单的 `nickName`，填错会下单失败。

**3.5 多账号**：重复 Step 3 加下一个，**不要** `--set-default`（第一个已是默认）。管理用 `save-account.js --list` / `--disable <名>` / `--set-default <名>`。格式见 `references/accounts-and-mail.md`。

### 3.6 地址选择（选完 SKU 后必经，无地址则停止作业）

地址是账号绑定的，多账号必须**每个账号各选一个**，不能用 A 的地址给 B 下单。选中的地址会在 `buy-now` 生成结算单后通过 `modify-address` 真正用于下单。

**A. 列出全部地址**：

```bash
node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod address-list
```

逐账号调 `GET /o2cum/v1/bp-address`，输出 `{list:[{account,count,selectedCode,addresses:[{addressCode,contact,phone,region,...,isDefault}]}], missingAccounts, errorAccounts}`，手机号已打码。

**B. 弹对话框逐账号选**（`AskUserQuestion`）：选项标「收件人 / 地址尾段 / addressCode」如「张三 / 某某区…101 / 10001」；超过 4 个放前 4 个，其余让用户填 addressCode。默认地址标「（默认）」，但**不替用户默认选**，即使只有一个地址也让其确认。选完写盘：

```bash
node <SKILL_DIR>/scripts/control.js --dir <工作目录> address-set --selections '{"账号A":"10001","账号B":"10002"}'
```

**C. 任一账号没地址 → 立即停止作业**，不执行下单/值守，也不继续往下走。告诉用户：打开 `https://www.sonystyle.com.cn/sonyclub/address.html`，**登录对应账号**手动新增地址，填好后**重新发起**本次申请（从选款重走）。Skill 绝不代填收件人、电话、地址。查地址返 401 → 先 `control.js refresh`（`invalid_grant` 则回 Step 3 重新登录），再重跑 A。

结果存 `data/.address-selection.json`（600），仅账号名→addressCode 映射，不含完整收件信息。未登记的账号回退站点默认地址。

## Step 4 — 通知（两条独立通道，都可跳过）

不配也不影响抢单。只在一台机器盯着 → 弹窗够用；人不在电脑前也要收到 → 配邮件。两者可同开。

**4A 桌面弹窗**（默认开，由 `config/prod.js` 的 `NOTIFY: true` 控制）。触发：锁结算单 / 提交订单 / 结算单校验拦截 / 下单失败。**异步派发**（`spawn` 不等待），不拖慢有货瞬间的抢单。`control.js notify-test` 自检（不受 NOTIFY 与 prod/test 限制）；关闭用 `configure.js --no-notify`。macOS 需在「系统设置 → 通知」允许终端/Node 通知，各平台排障见 `references/troubleshooting.md` §8。

**4B 邮件**（可选）。`data/.mail.json` 缺失/字段不全/仍是占位值时静默跳过，不报错不刷 WARN。需通知时编辑该文件（Step 1 已生成模板），`pass` 填 SMTP **授权码**不是登录密码，用 `control.js mail-test` 验证。发送失败绝不阻塞抢单。

## Step 5 — 验证链路（不花钱）

按序跑，全通过才启动（下例省略 `node <SKILL_DIR>/scripts/control.js --dir <工作目录>` 前缀）：

```bash
--env prod check       # 查库存，验鉴权
token-info             # 凭证状态
--env prod dry-run     # 生成结算单不提交
--env test dry-run     # 测试环境（可选）
notify-test            # 通知自检（建议）
```

`check` 返回库存数字（哪怕缺货）说明 SKU 与鉴权正常。401 → 先 `refresh`；`invalid_grant` → 回 Step 3 重新登录。若漏做 Step 3.6，脚本回退站点默认地址；连默认地址都没有时结算单校验会拦截不提交，回 Step 3.6 补选。

## Step 6 — 执行（按二选一走 6A 或 6B）

两种模式真正下单前都要先 `configure.js --mode ORDER`（下面各自给了完整命令）。脚本**不代付**，支付始终由用户完成。

### 6A — 直接购买（买一次即止）

选定即授权（安全底线 #2）：直接切 `ORDER` 执行，**不再提问、不停下等确认**：

```bash
node <SKILL_DIR>/scripts/configure.js --dir <工作目录> --mode ORDER
node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod once
```

`once` 只查一次库存：有货则对**所有启用账号并发下一单**后退出；无货报缺货退出（可稍后重试或改走 6B）。它**不常驻、不自动重试**，避免单次购买变多单。执行后读日志确认结果（订单号或明确缺货），回复一句话说明即可（「已按 ORDER 模式直接提交」）。前提：Step 5 已用 SETTLE 验证通过。

### 6B — 抢购（Agent 后台任务值守，进度可见）

会连续产生真实待支付订单，切 `ORDER` 前先确认一次（安全底线 #2）。值守必须由 Agent 以后台任务方式启动——可见在跑、可查进度、可叫停，不能丢给 pm2 静默跑。

```bash
node <SKILL_DIR>/scripts/configure.js --dir <工作目录> --mode ORDER
node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod daemon   # 用 run_in_background=true
```

第 2 步**必须**用 `run_in_background: true` 跑 `daemon`，不要用 `start`。`daemon` 前台常驻、stdio 继承、无超时：输出实时进任务日志（每轮「第 N 次检查：库存 X」）、任务列表可见、退出即结束。

`daemon` 启动时会**自动登记任务**（写 `<工作目录>/data/.job.json` 与 `~/.sony-autobuy/jobs.json`），输出含 `【值守任务已登记】MDR-3R · P18067105 · 任务名 sony-mdr-3r`。若用户另有商品页 URL 诉求，启动时加 `--url "<链接>"` 一并存进配置。

**启动后立即汇报**并给任务标识，例如：

> 抢购已在后台启动（任务：sony-mdr-3r），当前第 1 轮检查，库存 0（缺货），每 2 秒轮询一次。有货会立刻下真实订单（待支付，不代付）。随时可以让我报进度，或说「停止抢购」。

**首次初始化该任务时，额外告知可加定时任务**（只说一次，后续重启不重复；用户已知或已建过则不说）：

> 这个值守任务已存成配置，可加**定时任务**长期守着，不依赖对话：比如每天 9 点自动拉起，或每小时检查存活、挂了自动重启；也可配合「继续抢购 xxx」到点按登记表找回。需要的话告诉我频率（每天几点 / 每小时 / 只提醒一次）。

**进度**：用户问「还活着吗 / 抢到没」时跑 `state`，把结果转成人话（**不要贴原始 JSON**）：

```bash
node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod state
```

输出运行时长、已查轮数、当前库存、累计单数、最近订单号、最近错误，并自判存活（运行中 / 已停止 / 可能已退出，口径见 `references/troubleshooting.md` §0）。

**停止**：

```bash
node <SKILL_DIR>/scripts/control.js --dir <工作目录> --env prod stop
```

`stop` 只写停止标志文件，进程 1 秒内优雅退出（退避等待中也立即响应），不必按 pid 杀。停完 `state` 显示 `已停止`；同时用 TaskStop 停掉那个后台任务。

仅当用户明确要求跨会话/跨重启长期值守（「关掉对话也要继续抢」「重启后自动接着抢」）才用 `start`（pm2），详见 `references/troubleshooting.md` §0。默认一律 `daemon`。

## Step 7 — 日常运维

全走 `control.js`，不要手敲 pm2（会踩 NODE_OPTIONS 与管道两个坑）。以下省略 `--dir <工作目录>`，实际调用必须带上：

```bash
# control.js 子命令
state          # 查进度（最常用）        stop           # 优雅停止
logs           # 最近 100 行日志          token-info     # 凭证状态
address-list   # 全部地址               address-set --selections '{"账号A":"10001"}'
once           # 直接购买一次            refresh        # 手动刷新 token
notify-test    # 测弹窗                  mail-test      # 测邮件
start / status / restart / stop-pm2     # 仅跨会话长期值守才用（pm2）

# jobs.js（任务登记表，跨目录）
list                              # 所有任务 + 存活状态
find --query "MDR-3R"             # 按名找任务
save --dir <工作目录> --url "<链接>"  # 手动登记/刷新
remove --query "MDR-3R"           # 只删登记，不动工程与凭证
```

出问题先读 `references/troubleshooting.md`（token 过期、403 WAF、账号互斥、补单失败等实测坑）。

## Resources

正文已给出各命令用法，这里只列**归属与分工**：

- `template/` — 可运行工程模板（**无任何真实凭证**），14 个文件平铺于二级目录（满足 Skill 包「根/二级/文件」限制），由 `init.js` 映射回 `src/`+`config/`+`data/` 布局
- `scripts/` — `init`（初始化）、`preflight`（发布前自检：实例隔离/凭证/依赖/白名单/隐私串/目录层级）、`configure`（商品策略）、`fetch-skus`（抓 SKU）、`open-browser`+`wait-login`+`capture`+`save-account`（登录抓凭证）、`control`（值守/下单/凭证/地址/通知/pm2 统一入口）、`jobs`（任务登记）
- 另有一个不常直接调用的：`scripts/paths.js`（跨平台路径解析，可 `node paths.js` 打印结果排障）
- `references/` — `api-endpoints.md`（逆向接口/鉴权头/payload/风控）、`finding-sku.md`（抓 SKU 与选款）、`accounts-and-mail.md`（账号与邮件文件格式）、`troubleshooting.md`（实测踩坑与排障）
