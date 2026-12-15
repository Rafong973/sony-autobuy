# sony-autobuy

索尼商城（sonystyle.com.cn）抢购工程 —— **接口直连、不依赖浏览器常驻**，支持多账号并发下单、Agent 后台值守（进度可见）、任务配置持久化、跨平台桌面通知与邮件告警。

一套可被 AI Agent 直接读取执行的 Skill（`SKILL.md`）+ 一套可直接运行的抢购工程模板（`template/`）。

<p>  
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js\&logoColor=white">  
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue">  
  <img alt="platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey">  
  <img alt="npm" src="https://img.shields.io/npm/v/@rafong/sony-autobuy">  
</p>

> [!WARNING]  
> 本工具仅用于个人购买自己需要的商品。请遵守索尼商城服务条款及当地法律法规，**请勿用于黄牛倒卖、批量囤货或任何扰乱市场秩序的行为**。使用风险自负。

---

## 目录

- [安装 Skill（推荐）](#安装-skill推荐)
- [核心能力](#核心能力)
- [环境要求](#环境要求)
- [脱离 Skill 单独使用](#脱离-skill-单独使用)
- [命令参考](#命令参考)
- [两种下单模式](#两种下单模式)
- [文件与目录](#文件与目录)
- [通知](#通知)
- [安全与隐私](#安全与隐私)
- [常见问题](#常见问题)
- [免责声明](#免责声明)

---

## 安装 Skill（推荐）

**本项目本质是一个 Skill，不是一个 npm 库。** 正确的用法是把它装进 AI Agent，让 Agent 读 [`SKILL.md`](./SKILL.md) 并按里面的工作流替你执行——而不是自己一条条敲命令。

装好之后你只需要说一句话：

> 「帮我抢购这个商品：https://www.sonystyle.com.cn/products/headphone/mdr_3r/mdr_3r_l.html」

Agent 会自动完成：抓全部 SKU → 弹列表让你选款 → 登录抓 token → 逐账号让你选收货地址 → 问你要直接购买还是抢购 → 按你的选择执行、汇报进度、有货了通知你。

### 安装方式

**方式 A：克隆到 skills 目录**

```bash
git clone https://github.com/Rafong973/sony-autobuy.git \
  ~/.workbuddy/skills/sony-autobuy
```

**方式 B：已在别处有仓库，建软链接**

```bash
ln -s /path/to/sony-autobuy ~/.workbuddy/skills/sony-autobuy
```

两种方式等价，目录结构必须是：

```
~/.workbuddy/skills/sony-autobuy/
├── SKILL.md          ← 入口，Agent 读它
├── scripts/          ← 可执行脚本
├── references/       ← 接口与排障文档
└── template/         ← 工程模板（init 时展开）
```

> **注**：`template/` 内部**只有文件、没有子目录**。WorkBuddy 的 Skill 包只允许「根目录 / 二级目录 / 文件」——即文件最多出现在根下的一级子目录里，所以模板的 14 个文件全部平铺在 `template/`，由 `init.js` 在生成实例时映射回 `src/`、`config/`、`data/` 的标准布局（**运行实例在 Skill 包外，不受此限制**）。
>
> 早期版本曾把模板放在 `assets/project/`，那是三级嵌套（`assets` → `project` → 文件），会被 WorkBuddy 以「目录层级超限」拒绝安装，现已改为 `template/`。升级时把旧的 `assets/` 整个删掉即可。

装完重启 WorkBuddy 或新开一个会话，Agent 就能识别到这个 Skill。

### 装好后怎么触发

直接说需求即可，不用记命令。以下说法都能命中：

| 你说 | Agent 做什么 |
|---|---|
| 「帮我抢购这个商品：<链接>」 | 走完整新任务流程（选款 → 选址 → 二选一 → 执行） |
| 「继续抢购 MDR-3R」 | 从任务登记表找回原配置，按原样重启，不重选款与地址 |
| 「我有哪些抢购任务」 | 列出所有登记任务 + 存活状态、轮数、单数 |
| 「抢到没 / 现在什么情况」 | 读心跳转成人话汇报进度 |
| 「停止抢购」 | 写停止标志，进程 1 秒内优雅退出 |

### 它凭什么能自动做这些

因为 [`SKILL.md`](./SKILL.md) 里写了只有 Agent 才需要遵循的**执行纪律**，这些不在 README 里重复：

- **意图分流**：判断「继续抢购 xxx」属于恢复任务而非新购，跳过选款与选址
- **强制交互顺序**：抓 SKU → 弹列表选款 → 逐账号选址 → 二选一，四步不可跳
- **无地址即停工**：任一账号没有收货地址时立即停止，引导去地址页填写后重来，绝不代填
- **确认门禁**：直接购买选定即授权直接 `ORDER`；抢购切 `ORDER` 前必须再确认
- **值守方式**：必须用 Agent 后台任务跑 `daemon`，不得静默丢给 pm2
- **话术要求**：启动后立即汇报、首次初始化时告知可加定时任务、`state` 结果转人话
- **安全红线**：登录必须用户本人完成，绝不代填账号密码或验证码

读 [`SKILL.md`](./SKILL.md) 时按 Step 顺序：`1 初始化` → `2 配置` → `3 登录凭证`（含 `3.6 地址选择`）→ `4 通知` → `5 验证` → `6 执行`（`6A` 直接购买 / `6B` 值守）→ `7 运维`。前置的「入口：先判意图」与「安全底线」两节决定整体走向，别跳。

---

## 核心能力

| 能力         | 说明                                              |
| ---------- | ----------------------------------------------- |
| **接口直连**   | 逆向站点 OIDC + 业务接口，纯 HTTP 调用，不需要浏览器常驻             |
| **SKU 选择** | 一条命令列出商品全部颜色/规格变体（无需登录），供你选择                    |
| **多账号并发**  | 查库存用默认账号，有货时所有启用账号**同时**发起下单，互不排队               |
| **地址选择**   | 逐账号列出收货地址让你选，选中地址**真正用于下单**（`modify-address`）   |
| **后台值守**   | Agent 后台任务方式运行，输出实时可见，`state` 随时查进度，`stop` 优雅退出 |
| **任务持久化**  | 值守任务存成配置，说「继续抢购 xxx」即可按原配置找回重启                  |
| **双通道通知**  | 桌面弹窗（macOS / Windows / Linux）+ 邮件（可选），异步派发不拖慢抢单 |
| **风控退避**   | 403 / 429 / 5xx 自动指数退避，15s 起、连续错误逐次翻倍，上限 300s |
| **多任务隔离**  | 每个工作目录独立状态与停止标志，一台机器可同时守多个商品                    |

## 环境要求

- **Node.js ≥ 22**
- 一个有效的 SonyStyle 账号（每个账号需至少一个收货地址）
- 可选：SMTP 邮箱授权码（用于邮件通知，不配也能抢单）

> 值守默认用 Agent 后台任务，**不需要 pm2**。仅当你要求「关掉对话也要继续抢」「重启电脑后自动接着抢」这类跨会话长期值守时，才需要 pm2。

## 脱离 Skill 单独使用

不想装 Skill、想自己手动控制每一步时，用下面两种方式。**这也是二次开发或集成到自己系统里的入口。**

**方式一：npm 全局安装**

```bash
npm i -g @rafong/sony-autobuy
```

安装后获得 5 个命令：`sony-autobuy-init` / `sony-autobuy-skus` / `sony-autobuy-configure` / `sony-autobuy-control` / `sony-autobuy-jobs`。

**方式二：直接用仓库里的脚本**

```bash
git clone https://github.com/Rafong973/sony-autobuy.git
cd sony-autobuy
node scripts/init.js --dir ~/sony-run
```

用这种方式时，把下文的 `sony-autobuy-xxx` 替换成 `node scripts/xxx.js`。

### 手动操作最短路径

```bash
# 1. 初始化运行实例（复制模板到你指定的目录）
sony-autobuy-init --dir ~/sony-run

# 2. 查商品全部 SKU（纯接口，无需登录）
sony-autobuy-skus --url "https://www.sonystyle.com.cn/products/headphone/mdr_3r/mdr_3r_l.html"
#    或已知 SKU 直接用
sony-autobuy-skus --sku P18067105

# 3. 配置目标商品（价格随 SKU 由服务端决定，无需填金额）
sony-autobuy-configure --dir ~/sony-run \
  --sku P18067105 --label MDR-3R --mode SETTLE

# 4. 获取登录凭证（二选一）
#    4a. 推荐：开浏览器手动登录，脚本轮询等待（不需要你回复"好了"）
sony-autobuy-open-browser                      # 一次性 profile，登录后 token 存进工程目录
sony-autobuy-wait-login --timeout 600          # 检测到登录就自动返回，退出码 0
#    4b. 或手填：把 data/.sony-accounts.example.json 复制为
#        ~/sony-run/data/.sony-accounts.json 再填真实值

# 5. 验证链路（不花钱，SETTLE 模式只锁单不提交）
sony-autobuy-control --dir ~/sony-run --env prod check
sony-autobuy-control --dir ~/sony-run token-info
sony-autobuy-control --dir ~/sony-run --env prod dry-run

# 6. 执行（ORDER 模式才真下单，切之前先跑通 SETTLE 验证）
sony-autobuy-control --dir ~/sony-run --env prod once     # 买一次
sony-autobuy-control --dir ~/sony-run --env prod daemon   # 或长期值守
sony-autobuy-control --dir ~/sony-run --env prod state    # 查进度
sony-autobuy-control --dir ~/sony-run --env prod stop     # 优雅停止
```

`--dir` 省略时默认用当前目录下的 `sony-autobuy/`。
`--env` 取 `prod`（真实商品）或 `test`（固定测试品 WH-CH530，通常有货，用于验证链路）。

> [!IMPORTANT]
> 手动操作**不会自动帮你做选款与选址**——这两步要靠你自己调 `sony-autobuy-skus` 和 `address-list` / `address-set`。想让它们按正确顺序自动跑完（含「无地址就停工」等判断），装 Skill 让 Agent 读 [`SKILL.md`](./SKILL.md) 更省事。详见[安装 Skill](#安装-skill推荐)。

完整工作流见 [`SKILL.md`](./SKILL.md)，接口逆向细节见 [`references/api-endpoints.md`](./references/api-endpoints.md)。

## 命令参考

### `sony-autobuy-init` — 初始化工程

| 参数             | 说明                            |
| -------------- | ----------------------------- |
| `--dir <路径>`   | 目标目录，默认 `<当前目录>/sony-autobuy` |
| `--no-install` | 跳过 `npm install`（已有依赖时用）      |

重复运行安全：代码类文件覆盖升级，用户数据（`config/prod.js`、`config/test.js`、`instance.json`、`data/.sony-accounts.json`、`data/.mail.json`、`data/.address-selection.json`、`data/.job.json`）**绝不覆盖**。实例的 `.gitignore` 由 init 自动生成（凭证文件绝不入库）。

### `sony-autobuy-skus` — 查 SKU

| 参数             | 说明                      |
| -------------- | ----------------------- |
| `--url <商品链接>` | 从商品页解析，自动取当前 SKU 再拉全部变体 |
| `--sku <SKU>`  | 已知 SKU 时直接查             |

纯 HTTP、无需 Cookie 与登录，返回 JSON：`{ok, productName, currentSku, skus:[{sku,name,dimension,cnName,isCur}], count}`。

### `sony-autobuy-configure` — 配置商品

| 参数                  | 说明                                      |
| ------------------- | --------------------------------------- |
| `--dir <路径>`        | 工程目录                                    |
| `--sku <SKU>`       | **必填**，目标商品 8D 编码（P 开头）。价格随 SKU 由服务端定价    |
| `--label <名称>`      | 商品名，用于日志与邮件主题                           |
| `--mode <模式>`       | `SETTLE` / `ORDER`，默认 `SETTLE` |
| `--interval <秒>`    | 轮询间隔，默认 2，不要低于 1（会触发 WAF 403）           |
| `--qty <数量>`        | 购买数量，默认 1                               |
| `--no-notify`       | 关闭桌面弹窗                                  |
| `--show`            | 只显示当前配置，不修改                             |
| `--test-sku <SKU>`  | 修改测试环境商品                                |
| `--test-label <名称>` | 测试商品名（配合 `--test-sku`）              |
| `--name <名称>`     | pm2 实例名，默认由商品名自动生成                    |

只给要改的项，其余沿用原值。

### `sony-autobuy-control` — 运行控制

| 命令                                           | 作用                                   |
| -------------------------------------------- | ------------------------------------ |
| `daemon`                                     | **前台常驻值守**（推荐，由 Agent 后台任务启动，输出实时可见） |
| `state`                                      | 查进度：运行时长、轮数、库存、累计单数、最近订单号、最近错误       |
| `stop`                                       | 写停止标志，进程 1 秒内优雅退出（不必按 pid 杀）         |
| `once`                                       | 只查一次库存，有货则并发下一单后退出（单次购买用）            |
| `check`                                      | 查库存，验证 SKU 与鉴权                       |
| `dry-run`                                    | 走 buy-now 生成结算单但不提交，验证下单前半段          |
| `token-info`                                 | 查看凭证状态与是否需刷新                         |
| `refresh`                                    | 手动刷新 token                           |
| `address-list`                               | 列出每个账号的全部收货地址（手机号脱敏）                 |
| `address-set --selections '{"账号A":"10001"}'` | 保存地址选择                               |
| `address`                                    | 启动前预检：各账号是否设默认收货地址（脱敏、只读）         |
| `jobs` / `find --query "<名>"`                | 任务登记列表 / 查找（等价 `sony-autobuy-jobs list` / `find`） |
| `logs`                                       | 读最近 100 行日志                          |
| `notify-test`                                | 测试桌面弹窗通道（不受 NOTIFY 开关限制）             |
| `mail-test`                                  | 测试邮件通道                               |
| `start` / `status` / `restart` / `stop-pm2`  | pm2 系命令，仅跨会话长期值守用                    |

### `sony-autobuy-jobs` — 任务登记

| 命令                             | 作用                  |
| ------------------------------ | ------------------- |
| `save --dir <路径> [--url <链接>]` | 手动登记 / 刷新任务配置       |
| `list`                         | 列出所有任务 + 存活状态、轮数、单数 |
| `find --query "<商品名/SKU>"`     | 按名字找任务（返回工程目录与是否在跑） |
| `remove --query "<商品名>"`       | 只删登记，不动工程与凭证        |
| `paths`                        | 打印登记表路径             |

登记表：全局 `~/.sony-autobuy/jobs.json`（跨目录查找），每任务完整配置在 `<工程目录>/data/.job.json`。`SONY_AUTOBUY_HOME` 可覆盖全局目录。

### `sony-autobuy-open-browser` — 打开登录浏览器

| 参数 | 说明 |
|---|---|
| `--url <起始页>` | 默认 `https://login.sonystyle.com.cn/login/`（直接落登录页，省掉从首页点「登录」一步） |
| `--port <端口>` | CDP 调试端口，默认 `9222` |
| `--headless` | 无头模式（无图形环境时用）；GPU 禁用参数与 UA 纠正只在此模式下加 |
| `--no-sandbox` | 关掉 Chromium 自带沙箱。**受沙箱约束的宿主下需要**，脚本会按环境变量自动判断 |
| `--close` | 关闭浏览器并**删除一次性 profile 目录** |

每次调用都用 `mkdtemp` 建一个临时配置目录，`--close` 时连目录带内容一并删除，**磁盘占用恒为 0**。已在运行时会直接复用，不会多开。

**为什么不留 profile。** 抢购脚本本身**完全不用浏览器**——`main.js` 里零处 puppeteer/CDP 引用，业务请求只靠 `Authorization: Bearer <id_token>`，token 续期直接 POST OIDC 端点走 `grant_type=refresh_token`。浏览器唯一作用是「让用户手动登录一次」，好让 `capture.js` 从 `localStorage` 把 token 读出来写进工程目录。

而 token 有效期决定了这件事的频率：`id_token` 3 小时（脚本提前 120 秒自动刷）、`refresh_token` 约 30 天。**约 30 天才需要一次浏览器**。为此维护持久 profile（未精简 10 MB+、且是崩溃高发源）不划算——真正跑一个月所需的是工程目录里那个 **1.5 KB** 的 `data/.sony-accounts.json`。

对比：

| | 体积 | 说明 |
|---|---|---|
| 凭证文件 `data/.sony-accounts.json` | **1.5 KB** | 真正跑抢购所需，含 `id_token` + `refresh_token` |
| 持久 profile（精简后） | ~340 KB | 旧方案的残留，现已废弃 |
| 持久 profile（未精简） | 10 MB+ | 旧方案的常态 |

**失败重开能自愈。** 若上次浏览器被强杀、没走 `--close`，遗留的临时目录会在下次启动时自动回收并重建。因为每次都是全新目录，所以不存在「脏 profile 导致下次起不来」这类问题（那曾是本工具最难查的一类 BUG）。

**Chromium 沙箱初始化被拒时自动补 `--no-sandbox`。** 当本命令由受沙箱约束的宿主（WorkBuddy / CI / 部分 IDE 终端）拉起时，Chrome 继承受限权限，自带沙箱起不来会直接 abort，症状是「一打开就崩溃」。脚本会探测环境自动补参数并打印说明；也可显式传参或设 `SONY_AUTOBUY_NO_SANDBOX=1`。在你自己的终端里跑不需要它。

Chrome 的 stderr 会落盘到缓存目录的 `chrome-stderr.log`，启动失败时脚本自动打印尾部几行——判断崩溃原因先看它。

### `sony-autobuy-wait-login` — 轮询等待登录

| 参数 | 说明 |
|---|---|
| `--timeout <秒>` | 超时时间，默认 600 |
| `--interval <秒>` | 轮询间隔，默认 3 |
| `--json` | 输出 JSON（只含长度，不含 token 明文） |
| `--file <路径>` | 改为监听凭证文件，而非浏览器 |
| `--url-pattern <正则>` | 匹配标签页 URL，默认 `sonystyle` |

退出码：`0` 已登录 / `2` 超时 / `3` 连不上浏览器。**事件驱动，不需要用户回复"登录好了"。**

### `sony-autobuy-paths` — 打印路径解析结果

无需参数，输出缓存根目录、Chrome 配置目录、抓取中转目录、CDP 端口与默认工作目录（含是否被改道）。排障时先用它确认路径。

## 两种下单模式

| 模式       | 行为            | 风险          |
| -------- | ------------- | ----------- |
| `SETTLE` | 锁定结算单，**不提交** | 无           |
| `ORDER`  | 提交真实待支付订单     | **会产生真实订单** |

**脚本不会也无法代付款**，支付始终由你本人完成。

建议流程：先用 `SETTLE` 跑通 `check` → `dry-run`，确认结算单能正常生成、地址与商品行无误，再切 `ORDER`。

## 文件与目录

### 开发工程 vs 运行实例

这是两个**完全独立**的目录，别混用：

|              | 开发工程（本仓库）                                             | 运行实例（init 生成）                    |
| ------------ | ----------------------------------------------------- | -------------------------------- |
| 内容           | `SKILL.md`、`scripts/`、`references/`、`template/` | `src/`、`config/`、`data/`、`logs/` |
| 有 `SKILL.md` | 有                                                     | 无                                |
| 有真实凭证        | 无（只有 `*.example.json`）                                | 有                                |
| 用途           | 定义 Skill、发布 npm/git                                   | 实际跑抢购                            |

`init.js` 默认把实例建在**当前目录**下的 `sony-autobuy/`；若检测到目标位于本仓库内部，会自动改到仓库同级并拒绝污染开发工程。

### 运行实例的目录结构

```
<工作目录>/
├── src/                    # 核心代码（index.js 主循环、accounts、addresses、mail）
├── config/
│   ├── index.js            # 配置加载器
│   ├── prod.js             # 正式环境配置（SKU / 模式 / 间隔）
│   └── test.js             # 测试环境配置
├── data/                   # 600 权限，存放凭证与状态
│   ├── .sony-accounts.json      # 账号凭证（自行填写）
│   ├── .sony-tokens.json        # 登录态缓存
│   ├── .mail.json               # SMTP 配置（可选）
│   ├── .address-selection.json  # 地址选择
│   ├── .job.json                # 值守任务配置
│   └── .runtime-<env>.json      # 运行时心跳
├── logs/                   # 运行日志
├── ecosystem.config.js     # pm2 配置（可选）
├── instance.json           # 实例名
└── .gitignore              # 凭证忽略规则（init 自动生成）
```

### 缓存目录（与实例分离）

登录用的浏览器配置、token 抓取中转文件都写入**系统缓存目录**，不落在 Skill 目录，也不写进实例：

| 平台 | 默认缓存目录 |
|---|---|
| macOS | `~/Library/Caches/sony-autobuy` |
| Windows | `%LOCALAPPDATA%\sony-autobuy\Cache` |
| Linux | `$XDG_CACHE_HOME/sony-autobuy`（默认 `~/.cache/sony-autobuy`） |

```
~/Library/Caches/sony-autobuy/
├── capture/            # 抓取结果中转（token 明文短暂存放，用完即删）
├── chrome-stderr.log   # 最近一次 Chrome 的 stderr，排障用
├── instance/           # 在 Skill 目录内跑 init 时的自动改道目标
├── .browser.pid        # 由本工具启动的浏览器进程号
└── .browser-profile.path  # 当前一次性 profile 的临时目录路径
```

**这里不再有 `chrome-profile/` 了。** 浏览器每次启动都用系统临时目录下的一次性配置（`$TMPDIR/sony-autobuy-login-*`），`--close` 时连目录带内容删除。所以缓存目录里不会长期堆着 Chrome 的 GPUCache、History 那些东西——它们随进程生灭，磁盘占用恒为 0。

覆盖方式：`--cache <dir>` 或环境变量 `SONY_AUTOBUY_CACHE`。
查看解析结果：`node <SKILL_DIR>/scripts/paths.js`。

**为什么这样分**：Skill 目录是只读语义，写进去升级时会残留脏数据；而账号凭证（`data/.sony-accounts.json`，约 1.5 KB）跟随实例，方便整体备份与迁移。`preflight.js` 第 7 项会检查 Skill 目录内没有 `data/` `logs/` `node_modules/` 等运行时产物。

**模板 → 实例的映射规则**（`init.js` 的 `toDestName()`）：`template/` 是扁平模板，生成实例时按下表还原：

| 模板文件                         | 实例内位置                     | 说明                     |
| ---------------------------- | ------------------------- | ---------------------- |
| `main.js`                    | `src/index.js`            | 脚本主体                   |
| `index.js` / `prod.js` / `test.js` | `config/` 下同名           | 配置加载器与两套环境配置        |
| `accounts.js` / `addresses.js` / `mail.js` | 工程根            | 与 `src/index.js` 同级解析  |
| `_gitignore`                 | `.gitignore`              | 点开头文件会被 npm 剔除，故用 `_` 前缀 |
| `_mail.example.json`         | `data/.mail.json`         | 直接生成配置占位（600 权限）      |
| `_sony-accounts.example.json`    | `data/.sony-accounts.example.json` | 供参照填写的样例      |
| `_address-selection.example.json` | `data/.address-selection.example.json` | 同上          |
| `instance.json` / `ecosystem.config.js` / `package.json` | 工程根 | —                     |

## 通知

两条**独立通道**，互不依赖，都不配也能抢单。

**桌面弹窗**（默认开，由 `config/prod.js` 的 `NOTIFY: true` 控制）

| 平台      | 实现                                          | 注意                           |
| ------- | ------------------------------------------- | ---------------------------- |
| macOS   | `osascript display notification` + `afplay` | 需在「系统设置 → 通知」允许终端 / Node     |
| Windows | PowerShell Toast（Win10/11）                  | 失败自动回退 `Wscript.Shell` 弹框    |
| Linux   | `notify-send` + `paplay`                    | 需装 `libnotify-bin`；无桌面环境静默跳过 |

触发场景：锁定结算单 / 提交订单 / 结算单校验拦截 / 下单失败。弹窗**异步派发**（`spawn` 不等待），不会拖慢有货瞬间的抢单。

**邮件**（可选）：编辑 `data/.mail.json`，`pass` 填 SMTP **授权码**（不是登录密码）。未配置时全部静默跳过。

验证通道：`sony-autobuy-control --dir <目录> notify-test` / `mail-test`。

## 安全与隐私

### 绝不提交或发布的文件

已在 `.gitignore` / `.npmignore` / `package.json#files` **三重拦截**：

```
data/.sony-tokens.json          账号 token
data/.sony-accounts.json        账号凭证
data/.mail.json                 SMTP 授权码
data/.address-selection.json    收货地址选择
data/.job.json                  值守任务配置
data/.runtime-*.json            运行时心跳
data/.stop-*.flag               停止标志
logs/                           运行日志（含账号昵称、订单号）
```

仓库里只保留 `*.example.json` **占位模板**，不含任何真实数据。

### 发布前自检

```bash
node scripts/preflight.js
```

检查 5 项：实例目录是否已移出仓库、有无真实凭证文件、`scripts/` 是否只依赖 Node 内置模块、`files` 白名单是否完整、全树隐私串（JWT / 手机号 / 邮箱 / 真实 addressCode）是否零命中。

### 凭证安全设计

- 抓取 token 时通过 `filePath` 落到临时文件，**不进对话上下文**，用完即删
- `data/` 目录 700 权限，凭证文件 600 权限
- 日志与 `token-info` 输出只打**脱敏摘要**
- 抓 token 前必须停服 —— 浏览器与脚本共用 `refresh_token`，任一方刷新都会踢掉另一方

## 常见问题

<details>

<summary>**启动后一直缺货，正常吗？**</summary>

正常。`state` 里的 `lastStock` 是实时库存，`checks` 是已轮询次数。脚本会一直等到有货才下单，403/5xx 会自动退避重试。

</details>

<details>

<summary>**401 / invalid_grant 怎么办？**</summary>

401 表示 id_token 过期（鉴权只看 Bearer id_token），先跑 `refresh`。若返回 `invalid_grant`（refresh_token 也失效），需要重新登录抓 token。

</details>

<details>

<summary>**一直 403，被 WAF 拦了？**</summary>

轮询间隔太低。`--interval` 调到 3 秒以上，或让脚本自然退避（上限 300s）。详见 [`references/troubleshooting.md`](./references/troubleshooting.md)。

</details>

<details>

<summary>**下单失败，提示昵称不对？**</summary>

`.sony-accounts.json` 的 `nickname` 必须与站点真实昵称完全一致，它是提交订单时的 `nickName`。从 JWT payload 的 `preferred_username` 解出。

</details>

<details>

<summary>**两个账号互相踢下线？**</summary>

同一个账号不要同时在浏览器和脚本里刷新 token。多账号用不同账号，不要同一账号开两份。

</details>

<details>

<summary>**为什么不用 pm2？**</summary>

`daemon` 由 Agent 后台任务启动，输出实时可见、状态可查、能优雅停止。pm2 是黑盒，用户看不到进度。仅跨会话 / 跨重启长期值守才用 pm2。

</details>

更多实测坑见 [`references/troubleshooting.md`](./references/troubleshooting.md)。

## 参考文档

| 文件 | 内容 | 给谁看 |
|---|---|---|
| [`SKILL.md`](./SKILL.md) | **Agent 执行入口**：意图分流、工作流七步、强制交互顺序、失败分支、汇报话术 | Agent / 想深究流程的人 |
| [`references/finding-sku.md`](./references/finding-sku.md) | 如何抓取全部 SKU、选择与确认具体款式 | 人 |
| [`references/api-endpoints.md`](./references/api-endpoints.md) | 逆向出的接口、鉴权头、payload、风控特征 | 人 / 二次开发 |
| [`references/accounts-and-mail.md`](./references/accounts-and-mail.md) | 账号 / 邮件文件格式与通知策略 | 人 |
| [`references/troubleshooting.md`](./references/troubleshooting.md) | 实测踩坑与排障步骤 | 人 |

> 只关心「怎么用」→ 本 README 足够。关心「Agent 怎么一步步执行、某步失败了怎么办」→ 读 [`SKILL.md`](./SKILL.md)。

## 免责声明

本项目仅供**技术学习与个人使用**，是个人开源项目，**与索尼 / SonyStyle 官方无任何关联**，不代表任何官方立场。

作者不对使用本工具产生的任何后果负责，包括但不限于：账号被封禁或限制、订单异常、经济损失、违反平台服务条款导致的任何处罚。

使用前请自行评估风险，确认你的行为符合当地法律法规与平台服务条款。**请勿用于商业倒卖、黄牛抢购或任何扰乱市场秩序的行为。**

## License

[MIT](./LICENSE)
