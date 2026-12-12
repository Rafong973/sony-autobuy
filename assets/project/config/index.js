'use strict';
// 配置加载：根据 ENV 环境变量选择商品配置，默认 prod。
// 目标商品由 config/prod.js 决定（由 Skill 的 configure.js 生成）。
// 用法：ENV=test node src/index.js --check   →  测试商品
//      ENV=prod node src/index.js --check   →  正式目标商品（默认）
const path = require('node:path');

const ENV = String(process.env.ENV || process.env.NODE_ENV || 'prod').toLowerCase();
if (!['test', 'prod'].includes(ENV)) {
  console.error('ENV 只能是 test 或 prod，收到：' + ENV);
  process.exit(2);
}
const preset = require('./' + ENV);

const CFG = Object.assign({}, preset, {
  // 凭证与日志路径：相对工程根目录，与脚本源码分离
  TOKEN_FILE: path.join(__dirname, '..', 'data', '.sony-tokens.json'),
  LOG_FILE: path.join(__dirname, '..', 'logs', 'autobuy-' + ENV + '.log'),
  // 值守心跳状态：外部（Agent / control.js state）靠它判断"还活着吗、跑到第几轮、有没有出单"
  STATE_FILE: path.join(__dirname, '..', 'data', '.runtime-' + ENV + '.json'),
  // 停止标志文件：control.js stop 写入，值守进程每轮检查、优雅退出（不依赖 pid 杀进程）
  STOP_FILE: path.join(__dirname, '..', 'data', '.stop-' + ENV + '.flag')
});

module.exports = { CFG, ENV };
