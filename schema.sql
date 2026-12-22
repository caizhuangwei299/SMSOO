-- SMS Duo 接码订单表（Cloudflare D1 / SQLite）
-- 通常不需要手动执行：函数在第一次请求时会自动建表，并自动修复旧表缺少的列。
-- 也可以在 Cloudflare 控制台 -> Storage & Databases -> D1 -> 你的数据库 -> Console 里执行：

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 管理台保存的设置（API 密钥等，仅服务端可读）
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
