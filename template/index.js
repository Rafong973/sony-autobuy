'use strict';
// 配置加载：根据 ENV 环境变量选择商品配置，默认 prod。
// 目标商品由 prod.js 决定（由 Skill 的 configure.js 生成）。
// 用法：ENV=test node main.js --check   →  测试商品
//      ENV=prod node main.js --check   →  正式目标商品（默认）
//
// 目录说明：本文件在实例的 config/ 下，仓库模板里是扁平的 index.js。
// 因此路径统一以「上两级」为工程根；若被扁平放在工程根（无 config/），
// 自动回退到「上一级」，两种布局都能跑。
const path = require('node:path');

const ENV = String(process.env.ENV || process.env.NODE_ENV || 'prod').toLowerCase();
if (!['test', 'prod'].includes(ENV)) {
  console.error('ENV 只能是 test 或 prod，收到：' + ENV);
  process.exit(2);
}
const preset = require('./' + ENV);

// 工程根：实例里本文件在 config/（→ 上一级即工程根）；
// 模板是扁平布局，本文件就在工程根。用目录名判定，不依赖 data/logs 是否已存在。
const ROOT = path.basename(__dirname) === 'config'
  ? path.join(__dirname, '..')
  : __dirname;

const CFG = Object.assign({}, preset, {
  // 日志路径：相对工程根目录，与脚本源码分离（凭证路径由 accounts.js 自行解析）
  LOG_FILE: path.join(ROOT, 'logs', 'autobuy-' + ENV + '.log'),
  // 值守心跳状态：外部（Agent / control.js state）靠它判断"还活着吗、跑到第几轮、有没有出单"
  STATE_FILE: path.join(ROOT, 'data', '.runtime-' + ENV + '.json'),
  // 停止标志文件：control.js stop 写入，值守进程每轮检查、优雅退出（不依赖 pid 杀进程）
  STOP_FILE: path.join(ROOT, 'data', '.stop-' + ENV + '.flag')
});

module.exports = { CFG, ENV };
