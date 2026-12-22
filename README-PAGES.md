# SMS Duo 接码订单网页 — Cloudflare Pages（GitHub 仓库连接）版

这是给 **smsduo.com** 新写的一版：管理后台选应用生成订单链接，买家打开链接后点一次就购买一个号码（从 SMS Duo 余额扣费），页面每 5 秒自动查询该号码收到的短信并显示验证码。

> **建议新建一个私有 GitHub 仓库**（Private），不要复用之前泄露过密钥的公开仓库。API 密钥既可以放在 Cloudflare 的 Secret `API_KEY`，也可以登录管理台后在页面顶部的「API 密钥设置」面板里填写（页面填写会保存在服务端存储，优先级高于环境变量，买家页面看不到）。不要把密钥写进仓库任何文件。

## 一、目录结构

```
仓库根目录/
├── functions/
│   └── api/
│       └── [[path]].js     ← 后端：接管 /api/*（代理 SMS Duo + 订单存储）
├── public/
│   ├── admin.html / admin.js   ← 管理后台：选应用、建单、订单管理、余额、API 诊断
│   ├── order.html / order.js   ← 买家页：取号、每 5 秒轮询验证码、复制、再取一个
│   ├── style.css
│   └── _redirects              ← / → /admin，/o/<订单号> → 买家页
├── schema.sql              ← D1 表结构 orders + settings（可选，函数会自动建表并修复旧表）
├── .gitignore
└── README-PAGES.md
```

不需要构建命令、不需要 `npm install`、没有 node_modules。

## 二、上游接口（smsduo.com 开发者 API）

Base URL：`https://www.smsduo.com`，认证：请求头 `X-Api-Key: <API_KEY>`（API 密钥在登录后「个人资料 → API」生成，余额与网页控制台共用）。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/reseller/me` | 账户信息（名称、邮箱、余额） |
| GET | `/api/reseller/balance` | 钱包余额 |
| GET | `/api/reseller/apps?search=&cate_id=&type=` | 应用目录（app_id、cate_id、名称、国家、价格、库存）；`type` 为卡片类型筛选 |
| POST | `/api/reseller/buy` | 购买号码，Body：`app_id, app_name, cate_id, num, type`；可选 `expiry`、`prefix`、`server_id`（`type` 为卡片类型） |
| GET | `/api/reseller/orders?limit=` | 最近订单（号码 + item_id 列表） |
| GET | `/api/reseller/sms/:item_id` | 读取该号码条目收到的短信（含 OTP 提取） |

- 本网页流程：目录选应用 → 建单 → 买家点「获取手机号」调用 `buy`（扣一次余额）→ 每 5 秒调用 `sms/:item_id` 直到出现短信 → 显示验证码。
- **卡片类型（首次激活 / 重启卡 / 续期卡）**：官方接口用 `type` 参数区分（来自 SMS Duo 官网前端代码：`1` 首次激活、`2` 重启卡、`3` 续期卡）。管理台创建订单时先选卡片类型，搜索目录会带 `type` 过滤（对应 `/api/reseller/apps?type=`），买家取号时 `POST /api/reseller/buy` 请求体也会带同样的 `type`。之前旧订单默认 `type=1`（首次激活），需要重启卡/续期卡请新建订单。
- SMS Duo API **只收不发**，没有释放/拉黑接口；号码不需要释放，买家想换号就再点「再获取一个新号码」（消耗一次可用次数并再次扣费）。
- **同一个链接可多次使用（管理端设置次数）**：创建订单时在「链接使用方式」选择「可多次使用」并填写次数（1~100）即可；买家反复打开同一个链接、每次点「再获取一个新号码」都会购买一个全新号码，最多可用管理员设定的次数。用满后链接停止取号，管理员可在订单卡片的「修改次数」随时增加或减少次数（买家的同一个链接立即可继续使用，不用重新发链接）。
- **号码 180 秒有效期倒计时**：买家获取到号码后，页面显示 180 秒倒计时（号码剩余有效时间）；如果 180 秒内没有收到短信，该号码会自动停用（本系统标记为“已超时停用”并停止继续查询；SMS Duo 接口没有释放/拉黑号码的接口，所以不是上游销号）。停用后不会自动买新号，需要买家手动点击“手动获取新号码”，每次重新获取会消耗 1 次可用次数并再次从余额扣费。
- 官方建议短信轮询间隔 ≥ 5 秒；本项目买家页默认每 5 秒轮询一次，收到后即停止。
- 错误码：400 参数错误/余额不足/上游失败，401 密钥无效，403 停用/无权限，404 条目不存在，429 频繁，500 服务器错误。

## 三、推上 GitHub

1. 新建一个 **Private** 仓库（例如 `sms-duo-pages`）。
2. 把本文件夹 `sms-duo-pages/` 里的全部内容放到仓库根目录，根目录要直接看到 `functions/` 和 `public/`，不要再套一层文件夹。
   - `.dev.vars` 只用于本地测试，已被 `.gitignore` 忽略，不要提交。
3. 提交并推送。

## 四、Cloudflare Pages 配置

进入 Pages 项目（Workers & Pages → 你的项目）：

### 1. 构建配置

Settings → Builds & deployments：

| 配置项 | 值 |
|---|---|
| Framework preset | None |
| Build command | 留空 |
| Build output directory | `public` |
| Root directory | 留空（仓库根目录） |

> 关键：输出目录必须是 `public`，并且 `functions/` 在输出目录的上一级（仓库根目录），Pages 才会把它部署成 Functions。

### 2. 绑定存储（推荐沿用 D1）

- 左侧 **Storage & Databases → D1 → Create database**，名字随意，例如 `smsduo-orders`；
- 项目 **Settings → Bindings → Add → D1 database**：Variable name 填 `ORDERS`（填其他名字也能自动识别，建议就用 `ORDERS`），Database 选刚建的库；
- 表 `orders`（订单）和 `settings`（管理台保存的 API 密钥等设置）不用手动建：第一次请求会自动执行 `CREATE TABLE IF NOT EXISTS`；旧表如果缺少 `data` / `created_at` 列也会自动补列修复。也可以把根目录 `schema.sql` 的内容贴到 D1 Console 执行；
- 同时支持 KV 命名空间，代码会自动识别绑定类型（D1 优先）。

### 3. 环境变量 / Secret

**Settings → Variables and Secrets → Add**：

| 变量名 | 值 | 类型 |
|---|---|---|
| `API_KEY` | SMS Duo 后台「个人资料 → API」生成的密钥 | Secret（加密） |
| `ADMIN_PASSWORD` | 你自己设的后台密码 | Secret（加密） |
| `API_BASE` | 可不填，默认 `https://www.smsduo.com` | Text |
| `PUBLIC_BASE_URL` | 可不填，默认自动使用当前访问域名 | Text |

> 建议把 `PUBLIC_BASE_URL` 填成正式地址（如 `https://你的项目.pages.dev`），后台生成的订单链接就会统一用这个域名。
>
> **API 密钥也可以不在这里配**：登录管理台后，页面顶部有「API 密钥设置」面板，把 SMS Duo 的密钥粘贴进去点「保存密钥」即可立即生效（保存在 D1 `settings` 表 / KV `setting:api_key`），随后点「测试连接」会显示余额。面板保存的密钥优先级高于环境变量 `API_KEY`；清空面板里的密钥后会回退到环境变量。

### 4. 重新部署一次（必做）

绑定和环境变量改动只对新部署生效。到 **Deployments** 页面，对最新一次部署点 **Retry deployment**，或再推一个 commit。

## 五、验证

部署完成后打开 `https://<你的项目>.pages.dev`：

1. `/` 自动跳 `/admin`，输入 `ADMIN_PASSWORD` 登录；顶部「API 密钥设置」面板显示密钥状态，右上角「余额」显示 SMS Duo 钱包余额；
2. 如果密钥还没配置：在「API 密钥设置」面板粘贴 SMS Duo 密钥 → 点「保存密钥」→ 自动测试连接并显示余额（状态变为「已配置（已保存）」）；之后搜索应用（如 Telegram）能出结果；
3. 选择卡片类型（首次激活 / 重启卡 / 续期卡）→ 选应用 → 在「链接使用方式」选择「仅使用 1 次」或「可多次使用」并设置次数 → 生成订单链接（`https://<域名>/o/xxxxxxxx`）；订单卡片会显示「可多次使用 N 次」；
4. 手机打开链接 → 点「获取新号码」→ 显示号码并开始 180 秒倒计时、每 5 秒自动查询 → 收到后显示验证码；如果 180 秒内没收到短信，号码会自动停用，需手动点「手动获取新号码」；次数未用完时点「再获取一个新号码」会购买新号码，同一个链接可反复使用直到次数用完；管理员点订单卡片「修改次数」可随时调整；
5. 浏览器访问 `/api/health`，返回 `{"ok":true,...,"storage":"d1","apiKeyConfigured":true}` 说明 Functions 与存储正常；
6. 点右上角「API 诊断」可以查看 me / balance / apps / orders 的原始返回（不显示 Key 全文），用于核对字段。

## 六、兼容与诊断说明

SMS Duo 文档只给出了接口清单和参数，没有公布成功响应的 JSON 示例。后端做了自适应解析：

- 响应外壳：`{ok:true,data:...}`、`{code:200,data:...}`、`{success:true,...}` 或直接对象；列表兼容 `data.list`、`data` 数组、`items`、`rows`、`records` 等；
- 目录字段：`app_id/appId/id`、`cate_id/cateId/category_id`、`name/app_name/title`、`country/region`、`price/cost`、`stock/count/quantity`；
- 购买返回：`item_id/itemId/id`、`number/phone/phone_number`、`order_id`。若购买返回里没有号码或 item_id，会自动调用 `/api/reseller/orders` 对比购买前后新增条目补齐；短信轮询返回 404 时也会按号码回查 orders 纠正 item_id；
- 短信字段：`content/text/body/sms`、`code/otp/verify_code`；若没有 code 字段，会从正文提取（支持「验证码是 123456」「G-123456」「code: 123456」等格式）。

- 购买返回解析已加强：会递归（最多 6 层）在返回 JSON 里查找号码（`phone/phone_number/phone_no/mobile/number/...`，必须是 7~15 位数字，避免把 `num=1` 当号码）与条目 ID（`item_id/itemId/id/order_item_id/...`）；如果仍缺字段，会多次重试 `/api/reseller/orders`（limit=100）按购买前后差集 + 号码/条目 ID 回查补齐；
- 每次购买后会把上游原始返回（裁剪过长字段、不含 API 密钥）存为 `last_buy_debug`，在「API 诊断」的 `lastBuy` 中可以看到 request / response / parsed / foundByOrders，`orders.raw` 也能看到订单列表原始结构。

如果真实账号的返回结构与上面都不同，请点「API 诊断」把 `lastBuy` 和 `orders` 的原始返回发给开发者，按真实字段微调 `extractPurchase` / `normalizeCatalogItem` / `normalizeSmsList` 即可。

## 七、常见问题

| 现象 | 原因 / 解决 |
|---|---|
| 访问 `/admin` 404 或返回 HTML 乱页 | Build output directory 不是 `public`，或仓库根目录没有直接放 `functions/`；改完 Retry deployment |
| 接口提示“服务端未配置 API_KEY”或顶部面板显示「未配置」 | 登录管理台，在「API 密钥设置」面板粘贴 SMS Duo 密钥并点「保存密钥」；或加 `API_KEY` Secret 后重新部署 |
| 报错 `D1_ERROR: no such column: data` | 旧代码只做了 `CREATE TABLE IF NOT EXISTS`，遇到同名但缺列的旧 `orders` 表不会修复；更新到本版本后会自动检测并补齐 `data` / `created_at` 列（或结构完全不符时改名备份并重建），重新部署即可 |
| 接口提示“服务端未绑定存储” / `/api/health` 的 `storage` 为 `none` | 没绑定 D1/KV，或绑完没重新部署 |
| 搜索应用提示 401 / 密钥无效 | `API_KEY` 填错或已在 SMS Duo 后台重置，重新填 Secret 并部署 |
| 买家点获取号码提示“余额不足” | SMS Duo 钱包余额不足，去网页控制台充值（支付宝 / USDT） |
| 提示 429 或“请求过于频繁” | 触发上游限流，稍等再试；页面轮询已按官方建议设为 5 秒 |
| 买家链接是 localhost | 用 `*.pages.dev` 域名打开后台再复制，或配置 `PUBLIC_BASE_URL` |
| 取号页面提示“上游购买已返回，但无法识别号码或条目 ID” | 已扣余额但 buy 返回字段没解析出来，且 orders 回查也没找到；本版本已加递归解析和回查重试。若仍出现，点「API 诊断」把 `lastBuy`、`orders.raw` 发给开发者按真实结构微调；同时去 SMS Duo 后台看该时间是否已生成号码 |
| 取号只能首次激活，无法选重启卡/续期卡 | 旧版下单固定传 `type=1`；更新后管理台创建订单顶部可切换卡片类型（首次激活 / 重启卡 / 续期卡），搜索目录与取号都会带上对应 `type`（旧订单仍为首次激活，需新建订单） |
| 取号成功但一直不显示验证码 | 号码可能收不到码，让买家点「再获取一个新号码」换号（会再扣一次余额）；或检查诊断里 sms 接口返回 |
| 号码 180 秒倒计时结束后会怎样 | 号码自动停用并停止查询，页面提示“号码已超时停用”；不会自动买新号，需要买家手动点「手动获取新号码」（会消耗 1 次可用次数并再次扣余额）；超时记录在管理台显示为“已超时停用” |
| 买家链接能不能多次使用、每次拿新号码 | 可以：建单时「链接使用方式」选「可多次使用」并填写次数（2~100），买家在同一个链接里每点一次「再获取一个新号码」就拿一个新号码，最多用设定次数；用完后管理员在订单卡片点「修改次数」增加即可，买家原链接继续有效 |
| 买家提示“可用次数已用完”/想给同一个链接加次数 | 管理台右侧订单卡片点「修改次数」填新的总次数（不能小于已用次数，1~100），保存后买家刷新原链接即可继续获取新号码 |

## 八、本地开发（可选）

本机已装 wrangler，可配合本地模拟上游测试（不动真实余额）：

```bash
# 1. 启动本地模拟 SMS Duo 接口（监听 3199，密钥 test-duo-key）
# 2. 在 sms-duo-pages/ 目录下：
wrangler pages dev public --port 8799 --d1 ORDERS --compatibility-date 2025-10-01
```

`.dev.vars` 已放好本地测试用的 `API_KEY`、`ADMIN_PASSWORD`、`API_BASE=http://127.0.0.1:3199`（已被 git 忽略）。正式环境不要提交它，环境变量在 Pages 控制台配置。
