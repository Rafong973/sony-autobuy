'use strict';
// 正式环境商品配置 —— 由 scripts/configure.js 生成，请勿手工修改（会被覆盖）
//
// 必填项说明：
//   SKU             商品 8D 编码（P 开头，如 P12345678）。获取方式见 references/finding-sku.md
//                   价格由服务端按 SKU 定价，脚本不设金额围栏。
//   MODE            SETTLE=只锁结算单（安全，默认）；ORDER=自动提交待支付订单（真下单）。
//                   建议先用 SETTLE 验证，确认无误后再切 ORDER。
module.exports = {
  ENV: 'prod',
  SKU: '',                     // ← 必填：目标商品 SKU（价格随 SKU 由服务端决定）
  LABEL: 'TARGET',             // ← 商品名，用于日志和邮件主题
  MODE: 'SETTLE',              // SETTLE | ORDER
  QTY: 1,
  INTERVAL_SEC: 2,             // 轮询间隔（秒）。0 或过小会触发 WAF 403，不要低于 1
  REFRESH_AHEAD_SEC: 120,
  NOTIFY: true,
  ERROR_BACKOFF_SEC: 15        // 403/5xx 后指数退避基数，上限 300s
};
