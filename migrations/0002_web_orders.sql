-- v3：网页直接下单（不经过 Telegram）
--
-- 网页买家没有 TG 会话，订单的 uid 固定写 0，卡密/入群链接改由一次性领取页展示。
-- ticket 是那张页面的唯一凭据：16 位随机码（去掉 I/O/0/1），NULL 表示机器人订单没有领取页。
-- 唯一索引让「撞码」在数据库层就不可能发生；旧行 ticket 为 NULL，SQLite 允许多个 NULL。
ALTER TABLE orders ADD COLUMN ticket TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_ticket ON orders(ticket);
