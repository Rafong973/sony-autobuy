'use strict';
// 正式环境商品配置 —— 由 scripts/configure.js 生成，请勿手工修改（会被覆盖）
//
// 必填项说明：
//   SKU             商品 8D 编码（P 开头，如 P12345678）。获取方式见 references/finding-sku.md
//   MAX_PAID_AMOUNT 实付金额上限（元）。脚本会核对结算单实付，超过上限拒绝提交——
//                   这是防止「抢错商品/价格异常」的最后一道护栏，务必填目标商品的实际价格。
//   MODE            SETTLE=只锁结算单（安全，默认）；ORDER=自动提交待支付订单（真下单）。
//                   建议先用 SETTLE 验证，确认无误后再切 ORDER。
module.exports = {
  ENV: 'prod',
  SKU: '',                     // ← 必填：目标商品 SKU
  LABEL: 'TARGET',             // ← 商品名，用于日志和邮件主题
  DESC: '',                    // 备注，仅说明用，脚本不读取
  MODE: 'SETTLE',              // CART | SETTLE | ORDER
  QTY: 1,
  MAX_PAID_AMOUNT: 0,          // ← 必填：实付上限（元）。0 = 未配置，护栏会拦截所有下单
  REQUIRE_INVOICE: false,
  INTERVAL_SEC: 2,             // 轮询间隔（秒）。0 或过小会触发 WAF 403，不要低于 1
  REFRESH_AHEAD_SEC: 120,
  NOTIFY: true,
  ERROR_BACKOFF_SEC: 15        // 403/5xx 后指数退避基数，上限 300s
};
