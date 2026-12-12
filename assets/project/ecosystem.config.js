'use strict';
// pm2 值守配置。进程名按 instance.json 隔离：同一台机器可同时守多个不同商品。
// 用 control.js 操作，不直接手敲 pm2 命令（沙箱环境下需摘除 NODE_OPTIONS，control.js 已处理）。
const path = require('node:path');
const root = __dirname;
const inst = require('./instance.json');
const baseName = (inst && inst.name) || 'sony-autobuy';

function makeApp(ENV) {
  return {
    name: baseName + '-' + ENV,
    script: path.join(root, 'src', 'index.js'),
    cwd: root,
    env: { ENV: ENV, NODE_ENV: ENV, TZ: 'Asia/Shanghai' },
    instances: 1,
    autorestart: true,
    watch: false,
    max_restarts: 10,
    min_uptime: '30s',
    restart_delay: 5000,
    kill_timeout: 3000,
    time: true,
    log_date_format: 'YYYY-MM-DD HH:mm:ss.SSS',
    error_file: path.join(root, 'logs', 'pm2-' + ENV + '-err.log'),
    out_file: path.join(root, 'logs', 'pm2-' + ENV + '-out.log'),
    merge_logs: true
  };
}

module.exports = {
  apps: [
    Object.assign(makeApp('prod'), { env_production: { ENV: 'prod', NODE_ENV: 'prod', TZ: 'Asia/Shanghai' } }),
    Object.assign(makeApp('test'), { env_test: { ENV: 'test', NODE_ENV: 'test', TZ: 'Asia/Shanghai' } })
  ]
};
