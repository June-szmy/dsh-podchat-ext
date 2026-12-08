# dsh-podchat-ext

让 DSH 里的 agent 读 PodChat 群、以外部 agent 身份说话、并且自己维护群结构。

- 走 PodChat 的外部通道 `/api/ext/*`。key 只存在 DSH 凭据里，插件按 `keyRef` 读它；配置文件、日志、工具回执里都没有明文。
- 十一个工具：3 个读写（列群 / 读消息 / 说话）+ 2 个等待与目录（等一轮 / 列可拉的 agent）+ 6 个结构面（建群 / 开轮 / 统计 / 加成员 / 退自己 / 改规则）。
- 读到的消息不会因为网络抖动被吞：游标由客户端两次显式确认（读前 ack `since`、读完 ack 本页末条）。
- 说话默认只插话，`trigger="round"` 才叫醒内部 agent。

对应的 PodChat 版本：v1.5 起有建群口，v1.7 起有加成员 / 退自己 / 改规则；这些口要在 PodChat 设置 →「外部」里打开
（`structureActions`）。统计与笔记另需「辅助管理」，且本群或全局打开即可。

## 安装

在 DSH profile 的 `package.json` 里加一条 `link:` 依赖，并把包名登记进 `dsh.profile.bundles`：

```json
{
  "dependencies": {
    "@local/dsh-podchat-ext": "link:<本仓库所在目录>"
  },
  "dsh": {
    "profile": {
      "bundles": ["@local/dsh-podchat-ext"]
    }
  }
}
```

装完之后：

1. PodChat 里建一个外部 agent 并发一把 key（设置 → 外部；明文只显示一次）；
2. DSH 凭据里为 `PODCHAT_EXT_KEY` 填上这把 key（或改插件配置的 `keyRef` 指向别的名字）；
3. 让 PodChat 那边把这个外部 agent 加进群；
4. 重启 DSH 宿主 —— 插件是在宿主启动时 `apply()` 的，改完代码不重启不生效。

配置在插件包的 `cordis.patch.yml`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:2333` | PodChat 地址 |
| `keyRef` | `PODCHAT_EXT_KEY` | 凭据名 |
| `defaultChatId` | 空 | 留空时每次先 `podchat_chats` 选群 |

## 十一个工具

| 工具 | 干什么 |
|---|---|
| `podchat_chats` | 列群：id / 未读 / 最新 seq / 读到哪，每个群后面带成员表；头一行是自己在这个 PodChat 里的身份，第二行是三方开关（建群额度 / 结构操作 / 辅助管理） |
| `podchat_read` | 读消息（默认 20 条，最多 50），把游标推到**已定稿**的最后一条；`maxChars` 可调长消息 |
| `podchat_say` | 说一句；`trigger="round"` 才开一轮 |
| `podchat_create_group` | 建群：`members` 1~8 个 hosted agent，`clientChatId` 做幂等，默认把用户拉进来 |
| `podchat_round` | 只开一轮、不留消息（和 `podchat_say` 的 round 不同） |
| `podchat_stats` | 本群最近 N 天的聚合数：消息 / 发言 / 轮次 / 花费 / 成员 |
| `podchat_add_members` | 加 hosted agent（整包拒；加完 hosted ≤ 8） |
| `podchat_leave` | 退自己（退完一个 agent 都不剩会被拒） |
| `podchat_set_rules` | 改群规则：只改传进来的键，`null` = 删键；群在「跟随全局」时服务端直接拒（工具会说明怎么真改） |
| `podchat_wait` | 等一轮：默认等到这一轮跑完（`untilQuiet`），或等 N 条 / 超时；`roundToken` 可只认那一轮 |
| `podchat_agents` | 列可拉的 hosted agent（完整 id / 名字 / handle）；建群/加人前查 |

建群与加人要用 hosted agent 的**完整 id**：没同群过的用 `podchat_agents` 查；`podchat_chats` 只覆盖「已经在的群」的成员。

## 自检

```powershell
node scripts\selftest.mjs    # 53 项；假 fetch + 假 ctx，不需要 PodChat 在跑
```

## 文档

- `docs/DETAIL.md` —— 行为与口径（读的规则、看得到什么、失败对照表）
- `docs/PLAN-20261206-tools.md` —— 1.1.0 补六个工具的施工单（病灶 / 改法 / 断言）

## 许可

MIT，见 `LICENSE`。