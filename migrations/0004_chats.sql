-- 机器人认识的群。
--
-- Telegram 没有「列出机器人所在群」的接口，所以这份名单只能自己攒：收到群消息、
-- 被拉进群或被踢出群（my_chat_member）时更新一行。建抽奖时靠它把群名做成可点的按钮，
-- 也靠它回答「我到底在不在群里」——没这张表就得让站长去复制 -100 开头的数字。
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'group',
  -- 被踢/退群后置 0：名单里留一个点不开的群比没有群名更让人困惑
  alive INTEGER NOT NULL DEFAULT 1,
  seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_alive ON chats(alive, updated_at DESC);
