# 排障手册（实测踩坑记录）

## 0. 值守方式：默认用 `daemon`，不是 pm2

**默认（正确）做法**：用 Agent 的 Bash 后台任务（`run_in_background: true`）跑 `control.js daemon`。它是前台常驻进程，stdio 继承、无超时：
- 输出实时进任务日志，用户看得见每一轮检查
- 任务列表里有这条任务，不是黑盒
- 进程退出 = 任务结束，语义清晰

**为什么不用 pm2 做默认**：pm2 把进程彻底 daemonize 到后台，用户看不到任何输出，也不知道它是否还在跑——这正是要避免的"完全静默"。pm2 只在「关掉对话/重启电脑后还要继续抢」这种跨会话长期值守时才有价值。

**三类命令怎么区分**：

| 需求 | 命令 | 说明 |
|---|---|---|
| 现在开始抢（默认） | `control.js daemon` | Agent 后台任务跑，可见 |
| 查还活着吗/跑到哪了 | `control.js state` | 读 `data/.runtime-<env>.json` 心跳 |
| 停 | `control.js stop` | 写 `.stop-<env>.flag`，1s 内优雅退出 |
| 跨会话长期值守 | `control.js start` | pm2，黑盒，慎用 |

**心跳判断存活的口径**：`updatedAt` 距今超过 `max(30s, 间隔秒数×3+15s)` 视为已退出/卡死。`state` 会自己算并直接给出「运行中 / 已停止 / 可能已退出」的结论，不需要人工比对时间。

**`stop` 无反应的排查**：先 `state` 看 `停止标志 已置位` 是否出现、`status` 是否变 `stopped`。若标志已置位但进程仍在（极少见，如卡在同步网络调用），再用 `ps -p <pid>` 取 `runtime.pid` 强杀。

## 1. pm2 启动即崩 / 反复 SIGTERM（WorkBuddy 环境）

**现象**：`pm2 start` 后进程起不来，`pm2 list` 每次都重新 spawn daemon，日志里有 `broker closed without a response`。

**根因**：WorkBuddy 沙箱注入的 `NODE_OPTIONS` shim 污染了 pm2 daemon，daemon 读配置文件时 broker 握手失败。

**解法**：所有 pm2 命令前摘除注入：

```bash
env -u NODE_OPTIONS pm2 list
```

本 Skill 的 `control.js` 已自动处理，不要绕过它直接手敲 pm2。

**另一坑**：`pm2 start ... | grep ...` 这类**管道操作**也会触发 SIGTERM / exit 137 带崩 daemon。启动命令不要用管道，用输出重定向到文件。

## 2. token 过期但账号没换

**判断**：`node control.js --dir <dir> token-info`，看 `expiresInMinutes`。负数即过期。

**处理**：只要 `refresh_token` 没失效，直接刷新，不用重新登录：

```bash
node control.js --dir <dir> refresh
```

`id_token` 只有 3 小时有效期，机器停机超过 3 小时后必然过期；`refresh_token` 约 30 天有效。

## 3. 刷新报 `invalid_grant`

`refresh_token` 已失效（通常放置太久或已在浏览器里刷新过）。**只能重新登录抓 token**：按 SKILL.md 的浏览器 checkpoint 流程操作，先停掉值守脚本再抓，避免互斥。

## 4. 浏览器和脚本互相踢下线

两者共用 `refresh_token`，任一方刷新都会让另一方失效。

- 抓 token 前：`control.js --dir <dir> stop`。
- 抓取后立即用 `save-account.js` 落盘，再启动脚本。
- 不要在多台机器/多个进程用同一账号同时值守。

## 5. 有货但没下单

先看日志（`logs/autobuy-prod.log` 或 `control.js logs`），按以下顺序定位：

| 日志关键字 | 含义 | 处理 |
|---|---|---|
| `BUY 检测到有货` 后无下文 | 下单链路抛错 | 看紧随的 `ERROR` 行 |
| `GUARD 结算单校验拦截` | 结算单无收货地址 / 无商品行 / 读不到实付金额 | 地址问题回到启动前预检；金额读不到通常是结算单没建好，重试通常自愈 |
| `结算单没有收货地址` | 账号没设默认地址，buy-now 带不出地址 | 跑 `control.js address` 预检，打开 `https://www.sonystyle.com.cn/sonyclub/address.html` 手动设为默认后复查（见 SKILL.md Step 3.6） |
| `address` 预检报某账号未设置默认地址 | 地址簿里没有 `defaultFlag=1` 的地址 | 浏览器登录该账号 → 地址页手动添加并勾选默认 → 重跑 `address` 复查 |
| `ERROR ⚠ 风控拦截` + `HTTP 403` | WAF 拦截下单写接口 | 退避后自动重试；无法根本避免 |
| `product_not_enough` | 结算单有效但货已被抢走 | 正常，等下一波货 |
| `login.sonystyle` / `invalid_grant` | 凭证失效 | 见第 2、3 条 |

**403 的致命窗口**：下单被 403 拦住 → 退避 15 秒 → 货被别人抢走 → 补提交结算单会报 `product_not_enough`。读接口（查库存）通常不受影响。

## 6. 结算明细的金额字段

结算明细里有 `paidAmount`（实付）和 `totalAmount`（标价）。日志里的「结算明细」优先展示 **`paidAmount`**，因为标价与实际应付可能不同（会员价通常更低）。

脚本已**不再设金额上限围栏**——价格随 SKU 由服务端决定。保留的唯一金额校验是「能读到有效 `paidAmount`」，用于判断结算单本身是否建好。

另外 `tradeInvoice` 在 buy-now 后恒为 `null`（页面未加载完的中间态），**不能当作拦截条件**，脚本不读它。

## 7. 验证真实下单时连下多单

pm2 的 `stop` 有 kill_timeout 延迟，检测到首单后再 stop 可能已经下了 2-3 单。

**精确控制 1 单的做法**：用直接 node 进程跑，外层检测到「已提交」日志立即 `kill -TERM`，比 pm2 stop 快得多。验证完记得把 MODE 改回 SETTLE。

## 8. 桌面弹窗（跨平台）收不到

`notify()` 按 `process.platform` 三分支，先跑自检确认通道：

```bash
node control.js --dir <工作目录> notify-test
```

输出会打印 `平台 xxx · 通道 xxx`。**该命令不受 NOTIFY 开关与 prod/test 限制**。

| 平台 | 实现 | 收不到的常见原因 |
|---|---|---|
| macOS | `osascript display notification` | 「系统设置 → 通知」里终端 / node 被设为"不允许"；专注模式开启 |
| Windows | PowerShell Toast（`Windows.UI.Notifications`） | 「设置 → 系统 → 通知」关闭；勿扰模式；PowerShell 被策略禁用到 WinRT（此时自动回退 `Wscript.Shell` 系统弹框，仍能显示） |
| Linux | `notify-send` | 没装 `libnotify-bin`；无桌面会话（ssh/纯 CLI） |

**Windows 实现细节**（避免踩坑）：整段 PowerShell 用 `-EncodedCommand`（base64/utf16le）传入，**绕开 cmd 引号转义问题**；标题/正文里的单引号按 PowerShell 规则翻倍处理；`$ErrorActionPreference = "Stop"` 让 toast 失败能进 catch 分支走回退。

**弹窗是异步的**：`spawn` 派发后立刻返回，不等子进程；子进程失败只吞异常。所以弹窗永远不会拖慢有货瞬间的抢单。若想确认"到底弹没弹"，看日志里的 `[NOTIFY]` 行——那行一定会写，而系统是否真的显示取决于上面的权限设置。

**与其他通知的关系**：弹窗和邮件是两条独立通道。弹窗只覆盖本机（人得在电脑旁），邮件能到手机。要人不在也能收到，配邮件（Step 4B）。

## 9. macOS 环境注意

- 没有 GNU `timeout` 命令，别在脚本里用。
- `/Applications` 不在默认 PATH，GUI 应用路径要写全。

## 10. 日志被判为二进制、grep 返回空

日志里混了 NUL 字节时 `grep` 会静默返回空。用 `grep -a` 或先 `tr -d '\000'`。

## 11. 结算单失效

结算单不是永久的：商品被抢光、时间过久、账号状态变化都会让它失效。有货时脚本会现建现用；手工补提交旧结算单大概率失败，属于正常现象。

## 12. 开发工程 vs 运行实例（发布/调试必分清）

| | Skill 开发工程 | 运行实例 |
|---|---|---|
| 路径 | 本仓库克隆目录（skills 目录 `~/.workbuddy/skills/sony-autobuy` 通常是指向它的软链接） | 任意目录，默认 `<当前目录>/sony-autobuy` |
| 内容 | `SKILL.md`、`scripts/`、`references/`、`template/`、`package.json` | `src/`、`config/`、`data/`、`logs/`，**无 SKILL.md** |
| 真实凭证 | **绝不有**，只有 `*.example.json` | 有 `.sony-tokens.json`、`.mail.json` 等 |
| 用途 | 定义 Skill、发布 npm/git、测试 | 实际跑抢购 |

`init.js` 拒绝把实例生成到开发工程内部（会污染发布包），检测到地点在工程内时自动改到 `../sony-autobuy-instance`。发布前跑 `node scripts/preflight.js` 自检。

## 13. 浏览器「一打开就崩溃 / 立即退出」

**症状**：`open-browser.js` 报「启动后立即退出」，或窗口一闪就没。

**根因：Chromium 沙箱初始化被拒。** 这是目前唯一已知的崩溃原因。

当本脚本由受沙箱约束的宿主（WorkBuddy、CI、部分 IDE 终端）拉起时，Chrome 子进程继承了受限 mach 权限，自己的 seccomp/seatbelt 沙箱起不来，直接 abort。识别特征：

```
sandbox initialization failed: Operation not permitted
aperitif: Failed to initialize sandbox          ← 反复刷
Google Chrome Helper (Aperitif): EXC_CRASH / SIGABRT
Google Chrome: EXC_BREAKPOINT / SIGTRAP（约 15 秒后）
崩溃报告 coalitionName = 宿主 App 的 bundle id
```

`aperitif` 是 macOS 的进程级能力管控 dylib，它的初始化函数 `AperitifCheckInitialized` 拿不到权限时直接 `abort()`——所以这不是「噪音」，是**崩溃本身**。旧版本文档把它写成噪音是错的。

**已修复**：脚本探测 `CODEBUDDY_SANDBOX_*` 类环境变量判断是否处于受限沙箱，命中就自动补 `--no-sandbox`，并在 stdout 打一行说明。

**手工兜底**：

```bash
# 强制补 --no-sandbox（也可设 SONY_AUTOBUY_NO_SANDBOX=1）
node scripts/open-browser.js --no-sandbox
```

`--no-sandbox` 只关掉 Chromium 自己的渲染沙箱，不影响它访问网络和本地文件，登录抓 token 的用途不受影响。**在你自己的终端里跑则不需要它**，脚本也不会自动加。

**排查用**：Chrome 的 stderr 会落到缓存目录的 `chrome-stderr.log`，崩溃时脚本会自动打印尾部几行。判断崩溃原因先看它。

**其它可能原因**：调试端口被占用（换 `--port`）；无图形环境（加 `--headless`）。

> **这类问题为什么现在少多了**：旧方案用持久 profile，进程被强杀后会残留 `SingletonLock` 等三个软链并指向已死 pid，下次启动 Chrome 见状就把请求转交给死进程然后自己退出——症状和沙箱问题一模一样，却需要另写一套 `clearStaleLocks()` 去辨认和清理。改用一次性 profile 后，每次都是全新目录，这个失败模式**从根上消失了**。

## 14. 磁盘占用 / 临时目录清理

浏览器用的是**一次性 profile**（`$TMPDIR/sony-autobuy-login-*`），`--close` 时连目录带内容删除，所以磁盘占用恒为 0，不存在「缓存越攒越大」的问题。

- 正常的 `--close` 会自动删目录，输出 `已删除临时 profile：<路径>`
- 若上次进程被强杀没走 `--close`，**下次启动会自动回收旧目录再新建**，输出 `清理上次遗留的临时 profile：<路径>`
- 环境变量 `TMPDIR` 指向的目录会被系统定期清理，即使两边都没跑到也不会永久残留

真正需要长期保留的只有工程目录里的 `data/.sony-accounts.json`（约 1.5 KB）。**它是唯一的登录态载体**——浏览器只是获取它的工具，用完即可丢弃。

**为什么这样设计**（别改回持久 profile）：抢购脚本本身不用浏览器，`main.js` 零处 CDP 引用，业务只靠 `Authorization: Bearer <id_token>`，续期直接 POST OIDC 走 `grant_type=refresh_token`。`id_token` 3 小时（脚本提前 120 秒自刷）、`refresh_token` 约 30 天 ⇒ **浏览器约一个月才用一次**。为这个频率维护持久 profile（未精简 10 MB+、且是崩溃高发源）不划算。改一次性后还顺带消灭了「脏 profile 导致下次起不来」那一整类失败（见 §13 末尾）。
