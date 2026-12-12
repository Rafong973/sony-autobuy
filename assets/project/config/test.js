'use strict';
// 测试环境：固定的已知有货商品，仅用于验证链路是否可用，不是购买目标。
// 默认 WH-CH530/GZ 薄荷绿（长期有货，实付约 ¥390.63）。
// 用户如需换测试品，可用 configure.js --test-sku 修改。
module.exports = {
  ENV: 'test',
  SKU: 'P18066419',
  LABEL: 'WH-CH530',
  DESC: '测试品：WH-CH530/GZ 薄荷绿，仅验证脚本可用性',
  MODE: 'SETTLE',              // 测试永远只锁结算单；要验证真实下单见 SKILL.md 的临时 ORDER 流程
  QTY: 1,
  MAX_PAID_AMOUNT: 500,
  REQUIRE_INVOICE: false,
  INTERVAL_SEC: 2,
  REFRESH_AHEAD_SEC: 120,
  NOTIFY: true,
  ERROR_BACKOFF_SEC: 15
};
