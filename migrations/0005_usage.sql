-- tg-faka-bot — 额度自记账（v5）
--
-- Workers 不让自己读账单：当日请求数、CPU 毫秒只存在于官方面板与 GraphQL API。
-- 这张表是退而求其次：Worker 在自己的三个必经出口数数（入站请求、外呼 fetch、
-- D1 语句的 meta.rows_read / rows_written），攒够一批再 UPSERT 一行进来，
-- 后台「📉 额度」页据此回答「免费额度还剩多少、什么时候该升档」。
--
-- day 用的是 UTC 日序号（Math.floor(Date.UTC/86400000)）而不是日期字符串：
-- Cloudflare 的每日额度按 UTC 午夜重置，账必须跟着它翻篇，不能按北京时间。
CREATE TABLE IF NOT EXISTS usage_daily (
  day       INTEGER PRIMARY KEY,                     -- UTC 日序号
  reqs      INTEGER NOT NULL DEFAULT 0,              -- 入站请求（fetch），含 webhook 与网页
  cron      INTEGER NOT NULL DEFAULT 0,              -- 定时任务 invocation，同样吃每日请求额度
  reads     INTEGER NOT NULL DEFAULT 0,              -- D1 行读，免费额度 5,000,000/天
  writes    INTEGER NOT NULL DEFAULT 0,              -- D1 行写，免费额度 100,000/天
  sub_max   INTEGER NOT NULL DEFAULT 0,              -- 当天最重的一次请求外呼了几次（免费上限 50）
  errs      INTEGER NOT NULL DEFAULT 0,              -- Worker 自己抛出的 500
  updated_at INTEGER NOT NULL
);
