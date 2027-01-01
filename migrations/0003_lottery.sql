-- tg-faka-bot — 群内抽奖（v3）
--
-- 一场抽奖 = 群里的一条消息 + 一批参与者 + 若干份奖品。奖品直接绑站内商品，
-- 所以不需要「奖池」这种独立概念：发货走 orders + fulfill.ship，卡密池扣卡、
-- 拉群发一次性链接，跟单买完全同一条链路，后台统计也看得见（金额记 0）。
--
-- 沿用 0001 的做法：不建外键，引用完整性由业务代码保证；枚举用 CHECK 钉死。

-- ---------------------------------------------------------------- 抽奖场次

CREATE TABLE IF NOT EXISTS lotteries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id   TEXT    NOT NULL,                       -- -100… 或 @名字，跟 goods.group_id 同形态
  goods_id   INTEGER NOT NULL,                       -- 奖品是哪件商品
  prize      INTEGER NOT NULL DEFAULT 1,             -- 份数，上限 8：单次调用只 50 个子请求，太多得跨多次
  keyword    TEXT    NOT NULL DEFAULT '',            -- 群内参与关键词，空 = 只认按钮
  cap        INTEGER NOT NULL DEFAULT 0,             -- 满 N 人自动开奖，0 = 不按人数
  draw_at    INTEGER NOT NULL DEFAULT 0,             -- 到点开（epoch 秒），0 = 不按时间
  note       TEXT    NOT NULL DEFAULT '',            -- 站长补充说明，原样贴进群消息
  state      TEXT    NOT NULL DEFAULT 'live',        -- live 进行中 | drawing 发货中 | drawn 已开奖 | off 已取消
  msg_id     INTEGER NOT NULL DEFAULT 0,             -- 群里那条抽奖帖，开奖时就地改这条
  created_by INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  drawn_at   INTEGER,
  CHECK (state IN ('live','drawing','drawn','off')),
  CHECK (prize BETWEEN 1 AND 8)
);
CREATE INDEX IF NOT EXISTS idx_lot_due ON lotteries(state, draw_at);   -- 定时兜底：drawing 续跑 + 到点未开
CREATE INDEX IF NOT EXISTS idx_lot_group ON lotteries(group_id, state);

-- ---------------------------------------------------------------- 参与记录

-- 复合主键就是「一人一次」：重复点按钮走 INSERT OR IGNORE，既不报错也不用先查再写。
CREATE TABLE IF NOT EXISTS entries (
  lottery_id INTEGER NOT NULL,
  uid        INTEGER NOT NULL,
  handle     TEXT    NOT NULL DEFAULT '',            -- @username，开奖公告里点名用
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (lottery_id, uid)
);
CREATE INDEX IF NOT EXISTS idx_entry_lot ON entries(lottery_id, joined_at);

-- ---------------------------------------------------------------- 中奖名单
--
-- held = 已摇中但货还没到手。分两种原因：没私聊过机器人（发不出私信）、
-- 商品临时缺货。用户之后私聊机器人时按这张表补发，所以库存不会被白扣。

CREATE TABLE IF NOT EXISTS prizes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  lottery_id INTEGER NOT NULL,
  uid        INTEGER NOT NULL,
  goods_id   INTEGER NOT NULL,
  state      TEXT    NOT NULL DEFAULT 'held',        -- held 待发货 | shipped 已发货 | void 已作废
  order_id   INTEGER,                                -- 已经建过的单复用它，重试不会堆单
  created_at INTEGER NOT NULL,
  shipped_at INTEGER,
  UNIQUE (lottery_id, uid),
  CHECK (state IN ('held','shipped','void'))
);
CREATE INDEX IF NOT EXISTS idx_prize_claim ON prizes(uid, state);      -- /start 领取：只按人捞 held
CREATE INDEX IF NOT EXISTS idx_prize_lot ON prizes(lottery_id, state);
