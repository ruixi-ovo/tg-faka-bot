# tg-faka-bot

Telegram 发卡与兑换码机器人，运行在 Cloudflare Workers + D1 上。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ruixi-ovo/tg-faka-bot)

它适合需要轻量发货、兑换码核销、网页下单和群抽奖的 Telegram 商店。项目采用无服务器架构，不依赖常驻进程、外部缓存或本地磁盘。

## 功能

- 卡密池、固定卡密、一次性入群链接三种发货方式
- 按商品隔离的兑换码：不同商品的兑换码不能混用
- 人民币网关和 USDT 网关接口
- Telegram 内的商品浏览、下单、订单查询和后台管理
- 不安装 Telegram 也能使用的网页货架、支付页、兑换页和领取页
- 群内抽奖：按钮参与、关键词参与、满人开奖、定时开奖和中奖补发
- Webhook 签名校验、支付回调验签、幂等处理和固定窗口限流
- D1 额度自记账与后台用量预估
- 卡密导入、导出、去重、兑换码批次管理和订单补发

## 运行方式

项目支持两种部署方式：

- **Cloudflare Workers + D1**：无服务器部署，适合低维护和免费档运行。
- **普通 Linux + SQLite + systemd**：仓库提供 `server/index.ts`、SQLite 适配层和 `scripts/install-linux.sh`，适合已有 VPS 的长期运行。

Linux 版本使用 Node.js 24+、SQLite WAL、systemd 和本机定时任务。它与 Workers 版本共用业务模块，但不依赖 Cloudflare D1、Cron Trigger 或常驻 Worker 运行时。

## 目录

```text
src/
  index.ts              Workers fetch / scheduled 入口
  kernel/               运行时、Telegram、持久化、限流、额度与安全工具
  trade/                商品、订单、支付、发货、兑换码和抽奖内核
  front/                Telegram 用户侧流程
  back/                 Telegram 管理后台
  web/                  网页货架、下单、回调和领取页
migrations/             D1 迁移文件
scripts/setup.mjs       Workers secret 与 webhook 配置
scripts/setup-linux.mjs Linux webhook 配置
scripts/install-linux.sh Linux 安装与 systemd 服务
scripts/smoke.mjs       本地端到端冒烟测试
server/index.ts         Linux HTTP 服务与定时任务
server/sqlite.ts        SQLite 到 D1 接口的适配层
server/migrate.ts       SQLite 迁移执行器
wrangler.jsonc          Workers 与 D1 配置模板
.dev.vars.example       本地 secret 配置示例
```

## 开始使用

### 1. 安装依赖

```bash
npm install
```

### 2. 一键部署到 Cloudflare

点击 README 顶部的 **Deploy to Cloudflare** 按钮。Cloudflare 会复制公开仓库、创建 Worker 和 D1 数据库，并运行仓库里的部署命令。

部署完成后，还需要在 Cloudflare 控制台或命令行设置两个 secret，再配置 Telegram 机器人：

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
```

一键部署适合第一次安装。已有 Worker 时，建议继续使用 GitHub 集成或 `npm run deploy` 更新。

### 3. 部署到普通 Linux

Linux 安装脚本适用于 Debian / Ubuntu。它会安装 Node.js 24、创建专用系统用户、初始化 SQLite、注册 systemd 服务，并启动 HTTP 入口。安装过程会自动下载当前仓库，不需要先手动安装 Node.js。

Telegram webhook 需要公网 HTTPS 地址。Linux 服务器前面应使用 Nginx、Caddy 或 Cloudflare 代理提供 TLS，再把请求转发到本机 `127.0.0.1:8787`。

推荐使用一条命令安装：

```bash
sudo bash <(curl -fsSL https://raw.githubusercontent.com/ruixi-ovo/tg-faka-bot/master/install.sh)
```

也可以先克隆仓库再安装：

```bash
git clone https://github.com/ruixi-ovo/tg-faka-bot.git
cd tg-faka-bot
sudo bash scripts/install-linux.sh
```

脚本会创建 `/etc/tg-faka-bot.env`。填入以下配置后重启服务：

```text
TELEGRAM_BOT_TOKEN=你的 BotFather token
WEBHOOK_SECRET=随机生成的 webhook 密钥
PUBLIC_URL=https://你的域名
ADMIN_ID=你的 Telegram 数字 ID
BOT_USERNAME=你的机器人用户名
```

```bash
sudo systemctl restart tg-faka-bot
sudo node /opt/tg-faka-bot/scripts/setup-linux.mjs --env-file /etc/tg-faka-bot.env
curl http://127.0.0.1:8787/healthz
```

服务管理：

```bash
sudo systemctl status tg-faka-bot
sudo journalctl -u tg-faka-bot -f
```

Linux 版本使用 SQLite 文件和 systemd 定时任务，不需要 D1 或 Wrangler。建议把 `/opt/tg-faka-bot/data` 纳入服务器备份。

### 4. 手动部署到 Cloudflare

```bash
npx wrangler login
npx wrangler d1 create tg-faka-bot
```

把命令返回的 `database_id` 写入 `wrangler.jsonc`，并将 `database_name` 保持为你创建的数据库名称。

### 5. 设置非机密配置

编辑 `wrangler.jsonc`：

```jsonc
{
  "vars": {
    "ADMIN_ID": "你的 Telegram 数字 ID",
    "BOT_USERNAME": "你的机器人用户名",
    "PUBLIC_URL": "https://你的域名或 workers.dev 地址",
    "WORKER_NAME": "你的 Worker 名称",
    "ORDER_TIMEOUT_SECONDS": "900",
    "TG_API_BASE": ""
  }
}
```

`ADMIN_ID` 是唯一的后台管理员 ID。不要把它留成 `0` 后直接上线，否则后台没有可用管理员。

### 6. 设置 secret

创建本地 `.dev.vars`，不要提交：

```text
TELEGRAM_BOT_TOKEN="你的 BotFather token"
WEBHOOK_SECRET="随机生成的 webhook 密钥"
```

然后执行：

```bash
npm run setup
```

脚本会通过 stdin 调用 `wrangler secret put`，设置以下两个 secret，并绑定：

- `POST /hook/tg`
- `message`
- `callback_query`
- `chat_member`
- `my_chat_member`

也可以手动执行：

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
```

不要把 secret 写进命令参数、README、`wrangler.jsonc` 或 Git 历史。

### 7. 迁移并部署

```bash
npm run deploy
```

`npm run deploy` 会先执行 `wrangler d1 migrations apply DB --remote`，再部署 Worker。这里使用的是 `DB` binding，不依赖某个账号里的数据库名称。

部署完成后，在 Telegram 里给机器人发送 `/admin`，进入自检页和商品管理页。

## 网页接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/shop` | 网页商品货架 |
| `GET` | `/buy/:id` | 选择支付方式或兑换码 |
| `POST` | `/buy/:id` | 显示付款须知 |
| `POST` | `/buy/:id/pay` | 创建网页订单 |
| `POST` | `/redeem/:id` | 网页核销兑换码 |
| `GET` | `/r/:ticket` | 网页订单领取页 |
| `GET` | `/paid/:order_no` | 付款状态页 |
| `GET` | `/go/:key` | 付款短链 |
| `GET` | `/qr.png?s=:key` | 付款二维码 |
| `GET` | `/healthz` | Worker 存活检查 |
| `POST` | `/hook/tg` | Telegram webhook |
| `POST` | `/hook/:code` | 支付通道回调 |

## 本地开发与检查

```bash
npm run migrate:local
npm run dev
npm run check
npm test
```

`npm test` 会启动本地 Worker、假 Telegram API 和本地 D1，验证支付回调、订单幂等、兑换码隔离、网页链路、抽奖流程、限流、后台权限和额度记账。

冒烟测试使用本地假数据，不代表真实支付网关或真实 Telegram 群消息已经验收。正式上线前应至少检查：

1. Telegram webhook 状态
2. 机器人在目标群中的管理员权限
3. 支付网关的真实跳转和回调
4. 商品库存和兑换码批次
5. 订单补发与领取页

## Cloudflare 免费档注意事项

- Workers 免费档每天有请求数上限，cron 也会占用固定请求。
- 单次 Worker 调用的外部子请求数量有限，抽奖发货采用分批接力。
- D1 行读、行写和数据库存储也有配额。
- 项目内的额度页是 Worker 自记账的近似值，不等同于 Cloudflare 账单。
- CPU 毫秒和被平台直接拒绝的请求，需要到 Cloudflare 控制台查看。

## 安全边界

- 支付回调只使用当前通道的密钥，并校验订单绑定的通道。
- 回调和兑换流程使用原子更新，避免重复入账和重复发货。
- 兑换码按商品隔离，核销语句同时校验商品 ID、兑换码和状态。
- HTML 输出统一转义，领取页使用随机 ticket，不把 ticket 写入订单号页面。
- Telegram webhook 要求 `WEBHOOK_SECRET`。
- 日志不记录 Bot token、支付密钥或完整兑换码。

## 许可证

本项目采用 MIT License，见 [LICENSE](LICENSE)。
