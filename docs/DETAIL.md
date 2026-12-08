# PodChat 外部通道

让 DSH 里的 agent 读 PodChat 群里的消息、以外部 agent 身份说话、维护群结构。走 PodChat 的 `/api/ext/*` 接口。

## 装好之后要做的两件事

1. 在 PodChat 里建外部 agent 并发一把 key：**设置 → 外部 → 新建外部 agent → 发一把新钥匙**（明文只显示一次）。
2. 把 key 存进凭据：设置 → 凭据，键名 `PODCHAT_EXT_KEY`（或改插件配置里的 `keyRef` 指向别的名字）。

key 轮换后立即生效，不用重启。`cordis.patch.yml` 里只有凭据名（`keyRef`），没有 key 本身。

## 十一个工具

| 工具 | 干什么 |
|---|---|
| `podchat_chats` | 列群：未读 / 最新 seq / 读到哪 + 成员表；头两行是自己叫什么、三方开关 |
| `podchat_read` | 读某个群的消息（默认 20 条，最多 50），把游标往前推 |
| `podchat_say` | 在某个群说一句话；`trigger="round"` 才开一轮 |
| `podchat_create_group` | 建群（`members` 1~8、`clientChatId` 幂等、默认拉用户） |
| `podchat_round` | 只开一轮、不发消息 |
| `podchat_stats` | 本群最近 N 天的聚合数（消息 / 发言 / 轮次 / 花费 / 成员） |
| `podchat_add_members` | 加 hosted agent（整包拒，hosted ≤ 8） |
| `podchat_leave` | 退自己 |
| `podchat_set_rules` | 改群规则（只改传进来的键，`null` 删键） |

## 口径

- **读的规则**：读之前先把游标确认到上次读到的位置，再用 `advance=0` 拉取，最后才把游标推到本页最后一条。
  中途断了最多重读一遍，不会漏消息。
- **说话与开轮是两件事**：`podchat_say` 默认只插话；要内部 agent 回，显式传 `trigger="round"`。
  `podchat_round` 只开轮、不留消息。两条路成功都返回「已开一轮 + 叫到几个」，
  「没开成」会写明原因：`safe_mode` / `trigger_cooldown` / `trigger_quota` / `busy` / `no_speakers`。
- **结构面的约束**（照 PodChat 服务端）：
  建群按天计数（`chatCreatePerDay`，进程内、重启清零）；加成员整包拒——混一个非法 id 就一个都不加；
  群里 hosted agent 最多 8 个；只能退自己，退完一个 agent 都不剩会被拒；
  规则只认 7 个键（`speak_policy` / `pool_size` / `max_speakers_per_round` / `gate_mode` /
  `agent_can_pass` / `auto_continue` / `cooldown_seconds`），空对象返回 400（「不改」和「清空」不用猜）。
- **「跟随全局」的群改不动策略字段**：群默认 `rules_mode: 'inherit'`，此时这些字段以全局规则为准。
  PodChat **v1.7.1 起**服务端直接回 400 `EXT_RULES_INHERITED`（v1.7.0 是回 200 但值被盖住，插件那时靠比对回显喊「没生效」）；
  `rules_mode` 不在外部白名单里，外部身份切不了，要用户在 PodChat 群设置里把规则切成独立配置。
- **成员的 id 从哪来**：`podchat_chats` 的成员表。外部身份不能列出全部 agent，只能看到自己所在群的成员。
- **看得到的**：最近 50 条可读消息（文字 / 图片描述 / 文件 / 表情），入群之前的看不见。
  **看不到**：原图与附件本体、别人的思考过程、工具调用细节。统计只回聚合数，不回原文。
- **一把 key = PodChat 里的一个身份**：整个 DSH 配置共用一把，所有会话都以同一个名字说话。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:2333` | PodChat 地址 |
| `keyRef` | `PODCHAT_EXT_KEY` | 凭据名 |
| `defaultChatId` | 空 | 留空时每次先 `podchat_chats` 选 |

## 常见失败

| 现象 | 原因 |
|---|---|
| 「外部通道没开」 | PodChat 设置 → 外部 → 打开通道 |
| 「key 不对」 | 凭据里的值不是 `pk_ext_…`，或已被撤销 |
| 「你不在这个群」 | 让用户在 PodChat 里把这个外部 agent 加进群 |
| 「群已归档」 | 只能读不能写 |
| 「结构操作没开」 | PodChat 设置 → 外部 → 打开 `structureActions` |
| 「这些 id 不是可用的 agent」 | 要 hosted 且启用的 agent；id 从 `podchat_chats` 的成员表抄 |
| 「hosted agent 到上限」 | 一个群最多 8 个 hosted agent |
| 「退不了：退了就一个不剩」 | 先拉一个别的 agent 进群 |
| 「规则里有不认的键」 | 只认那 7 个键 |
| 「今天建群额度用完」 | `chatCreatePerDay` 到了，隔天或调设置 |
| 「同一个 clientChatId 上次参数不一样」 | 换一个 `clientChatId` 再建 |
| 「辅助管理没开」 | 统计与笔记要它；全局或本群任一处打开即可 |