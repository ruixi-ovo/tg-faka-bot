-- tg-faka-bot — D1 基线表结构
--
-- 不建外键：D1 不保证 foreign_keys 开关生效，而且「删订单要连带释放卡密」这类
-- 语义本来就该由业务决定（后台删订单时卡密要保持已消耗），所以引用完整性放在代码里：
-- catalog.destroy 删商品时连带删 cards/vouchers，orders.delGo 删订单时连带删 invites/receipts。

-- ---------------------------------------------------------------- 商品

CREATE TABLE IF NOT EXISTS goods (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT    NOT NULL,
  price      REAL    NOT NULL DEFAULT 0,
  cover      TEXT    NOT NULL DEFAULT '',
  detail     TEXT    NOT NULL DEFAULT '',
  group_id   TEXT    NOT NULL DEFAULT '',            -- 拉群型必填
  mode       TEXT    NOT NULL DEFAULT 'group',       -- group | fixed_card | card_pool
  fixed_card TEXT    NOT NULL DEFAULT '',
  pay        TEXT    NOT NULL DEFAULT 'pay',         -- pay | code | both
  state      TEXT    NOT NULL DEFAULT 'off',         -- live | off
  rank       INTEGER,                                -- 空则按 id 排序（值大靠前）
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  CHECK (mode IN ('group','fixed_card','card_pool')),
  CHECK (pay IN ('pay','code','both')),
  CHECK (state IN ('live','off'))
);
CREATE INDEX IF NOT EXISTS idx_goods_state ON goods(state, rank);

-- ---------------------------------------------------------------- 卡密池

CREATE TABLE IF NOT EXISTS cards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  goods_id   INTEGER NOT NULL,
  secret     TEXT    NOT NULL,
  order_id   INTEGER,                                -- NULL = 未消耗
  used_at    INTEGER,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS idx_cards_free ON cards(goods_id, order_id);
CREATE INDEX IF NOT EXISTS idx_cards_order ON cards(order_id);

-- ---------------------------------------------------------------- 兑换码（按商品隔离，互不通用）

CREATE TABLE IF NOT EXISTS vouchers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  goods_id   INTEGER NOT NULL,                       -- 核销语句必须带上它，跨商品必然落空
  code       TEXT    NOT NULL UNIQUE,
  state      TEXT    NOT NULL DEFAULT 'new',         -- new | used | off
  batch      TEXT,                                   -- 批次号，用于成批停用/导出
  uid        INTEGER,
  order_id   INTEGER,
  used_at    INTEGER,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  CHECK (state IN ('new','used','off'))
);
CREATE INDEX IF NOT EXISTS idx_vouchers_goods ON vouchers(goods_id, state);

-- ---------------------------------------------------------------- 支付通道

CREATE TABLE IF NOT EXISTS providers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  code           TEXT    NOT NULL UNIQUE,            -- 回调路径 /hook/{code}
  label          TEXT    NOT NULL DEFAULT '',
  kind           TEXT    NOT NULL DEFAULT 'lemon',   -- lemon | usdt
  sub_type       TEXT    NOT NULL DEFAULT '',        -- 易支付 type：alipay / wxpay / qqpay
  pid            TEXT    NOT NULL DEFAULT '',        -- 商户 ID（usdt 为 merchantId）
  secret         TEXT    NOT NULL DEFAULT '',
  pay_url        TEXT    NOT NULL DEFAULT '',        -- 收银台/下单地址
  query_url      TEXT    NOT NULL DEFAULT '',        -- 查单地址
  watch_addr     TEXT    NOT NULL DEFAULT '',        -- usdt 监控收款地址
  chain          TEXT    NOT NULL DEFAULT '',        -- usdt 链：TRC20 / ERC20
  slug_mode      INTEGER NOT NULL DEFAULT 1,         -- 0 直链 1 短链 2 短链+自带二维码
  is_on          INTEGER NOT NULL DEFAULT 1,
  rank           INTEGER,
  CHECK (kind IN ('lemon','usdt'))
);
CREATE INDEX IF NOT EXISTS idx_providers_on ON providers(is_on, rank);

-- ---------------------------------------------------------------- 订单

CREATE TABLE IF NOT EXISTS orders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  uid        INTEGER NOT NULL,
  goods_id   INTEGER NOT NULL,
  amount     REAL    NOT NULL,
  provider   TEXT    NOT NULL DEFAULT '',            -- providers.code；兑换码单固定写 'code'
  state      TEXT    NOT NULL DEFAULT 'open',        -- open | paid | done | dead
  order_no   TEXT    NOT NULL UNIQUE,                -- 唯一约束是订单号重试逻辑的前提
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  paid_at    INTEGER,
  done_at    INTEGER,
  voucher_id INTEGER,
  origin     TEXT    NOT NULL DEFAULT 'pay',         -- pay | code | admin
  CHECK (state IN ('open','paid','done','dead'))
);
CREATE INDEX IF NOT EXISTS idx_orders_uid ON orders(uid, state);
CREATE INDEX IF NOT EXISTS idx_orders_state ON orders(state, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_pending ON orders(provider, state, amount);

-- ---------------------------------------------------------------- 一次性入群链接

CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL,
  uid        INTEGER NOT NULL,
  group_id   TEXT    NOT NULL,
  link       TEXT    NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  expires_at INTEGER NOT NULL,
  dead       INTEGER NOT NULL DEFAULT 0              -- 1 = 已撤销或已过期
);
CREATE INDEX IF NOT EXISTS idx_invites_live ON invites(dead, expires_at);
CREATE INDEX IF NOT EXISTS idx_invites_user ON invites(uid, dead);
CREATE INDEX IF NOT EXISTS idx_invites_order ON invites(order_id);

-- ---------------------------------------------------------------- 链上交易与网关流水

CREATE TABLE IF NOT EXISTS txs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  txid       TEXT    NOT NULL UNIQUE,                -- 同一笔链上交易只入账一次
  order_no   TEXT    NOT NULL DEFAULT '',
  from_addr  TEXT    NOT NULL DEFAULT '',
  amount     REAL    NOT NULL DEFAULT 0,
  at         INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);

CREATE TABLE IF NOT EXISTS receipts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL,
  provider   TEXT    NOT NULL DEFAULT '',
  trade_no   TEXT    NOT NULL UNIQUE,                -- 网关单号，OR IGNORE 靠这个约束
  at         INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS idx_receipts_order ON receipts(order_id);

-- ---------------------------------------------------------------- 短链

CREATE TABLE IF NOT EXISTS slugs (
  key        TEXT    PRIMARY KEY,
  target     TEXT    NOT NULL,
  order_no   TEXT    NOT NULL DEFAULT '',
  mode       INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  hits       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_slugs_created ON slugs(created_at);

-- ---------------------------------------------------------------- 运行时状态

CREATE TABLE IF NOT EXISTS options (
  k          TEXT    PRIMARY KEY,
  v          TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  uid        INTEGER NOT NULL,
  k          TEXT    NOT NULL,
  v          TEXT,
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  PRIMARY KEY (uid, k)
);
CREATE INDEX IF NOT EXISTS idx_sessions_stale ON sessions(updated_at);

CREATE TABLE IF NOT EXISTS limits (
  bucket     TEXT    PRIMARY KEY,
  hits       INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_limits_expires ON limits(expires_at);

CREATE TABLE IF NOT EXISTS cursors (
  cid  INTEGER NOT NULL,
  slot TEXT    NOT NULL,
  mid  INTEGER NOT NULL,
  PRIMARY KEY (cid, slot)
);

CREATE TABLE IF NOT EXISTS logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL,
  body       TEXT    NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS idx_logs_kind ON logs(kind, id);
