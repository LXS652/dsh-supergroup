# 能力与验证状态

本文记录当前版本「做到什么、怎么证明、还差什么」，不替代使用手册。

## 1. 能力清单

| 能力 | 状态 | 证据类型 |
| --- | --- | --- |
| 多整体并存，按整体隔离工单与可见性 | 已实现 | 自动化测试 |
| 按 `sessionId` 寻址派工 | 已实现 | 自动化测试 |
| 按 `requestId` / `source.rpcId` 回收结果 | 已实现 | 自动化测试 |
| 多整体共享事件流时，只由工单属主结算 | 已实现 | 自动化测试；真机待重启验收 |
| 同一成员同时挂多个工单，互不误判 | 已实现 | 自动化测试 |
| 人类插话转 `needs_human`，含收件箱阶段 | 已实现 | 自动化测试 |
| 持久账本、崩溃半行容错、重启恢复 | 已实现 | 自动化测试 + 子进程测试 |
| 重启后 `delivered` → `uncertain`，不自动重发 | 已实现 | 自动化测试 |
| 启动对账：有完成证据自动收敛，无证据保持 uncertain | 已实现 | 自动化测试 |
| 启动时有界等待 `sessionController` 注册 | 已实现 | 自动化测试 |
| `ms2_status` / `/ms2 panel` 触发历史对账 | 已实现 | 自动化测试 |
| 成员 `ms2_report` 主动上报，completed 先 provisional 再复核 | 已实现 | 自动化测试；真机待验收 |
| 成员 `ms2_notify` 无工单通知，单整体归属/多整体拒绝 | 已实现 | 自动化测试；真机待重启验收 |
| 唤醒限流（每成员 60 秒 6 条）与同一展示摘要 60 秒去重；`sent` 有界（1000 条 / 24 小时） | 已实现 | 自动化测试 |
| 确定性唤醒失败退还额度，超时（`maybeQueued`）仍计入 | 已实现 | 自动化测试 |
| 唤醒失败落 `wake-failed` 账本并在面板可见；成功落 `wake-sent`，`wakeSent` 可查最近 20 条 | 已实现 | 自动化测试；界面需实机目视 |
| 侧栏面板：工作区分组、空白会话折叠、三步向导 | 已实现 | 静态检查；界面需实机目视 |
| 整体改名、成员全量替换、解散 | 已实现 | 自动化测试；界面需实机目视 |
| 成员权限隔离与移除后立即生效；双角色（A 组 lead + B 组成员）按整体分别校验，B 组 deny 照常生效 | 已实现 | 自动化测试 |
| `blocked` / `failed` 上报不被同回合 `turn/end` 或重启重放翻盘；`verified completed` 是终态 | 已实现 | 自动化测试 |
| 投递失败落账，重启后仍为 `failed` 并保留错误码，不误当 `delivered` / `uncertain` | 已实现 | 自动化测试 |
| 回合中止（`turn/end(aborted)`）转 `uncertain` 并留证，可人工 `ms2_resolve` | 已实现 | 自动化测试；真实宿主退出顺序待真机 |
| 主会话转移、`previousLead` 恢复管理、无主整体 `/ms2 group claim` 认领、面板无主时显示「认领」按钮 | 已实现 | 自动化测试（按钮渲染为代码走查）；真实 `sessionQuery` 待真机 |
| 单实例锁忙 / 锁创建失败时注册最小 `ms2` 命令并给出锁说明；面板锁占用 banner | 已实现 | 自动化测试；界面需实机目视 |
| 成功唤醒写 `wake-sent` 账本；`groups[].saved` 反映 `groups.json` 真实保存状态；`ms2_status` 带 `caller`、`wakeSent`，`groups[]` 带 `previousLead`、`leadStatus`、`leadMissing` | 已实现 | 自动化测试；界面需实机目视 |
| 账本内存镜像上限 5000 条；`recentKind` 从文件尾部按 64 KiB 块倒读，正确处理半截行 | 已实现 | 自动化测试；长跑内存曲线待真机 |
| 热卸载注销事件监听；卸载后不再写日志、落账或重建数据目录 | 已实现 | 自动化测试；真机热重载待验 |
| 观测日志到上限轮转为 `.1`，失败不影响归集 | 已实现 | 自动化测试 |
| DSH 0.3.0 兼容（不再依赖 `ctx.root`；唤醒改 `mode:"queue"`） | 已实现 | 自动化测试 + 真机加载 |
| 与官方 Agent Teams 重叠时以官方为准（官方原语不被成员策略收掉） | 已实现 | 自动化测试 |

## 2. 验证方式

```bash
node --check src/plugin2.mjs
node --check client/client.js
node --test tests/*.test.mjs
```

当前目录包含 21 个测试文件（旧原生 Team 版本的 `plugin.test.mjs` 未随包发布）；最近一次全套 `node --test tests/*.test.mjs` 结果为 **230 tests / 230 pass / 0 fail**（21 个测试文件；2026-12-19 本地运行，假宿主与临时目录；真实宿主仍待复验）。其中 `tests/ledger.test.mjs` 为本次新增（9 例）。

这些测试使用假宿主与临时目录，覆盖：

- 命令解析、成员增删、策略表；
- 投递幂等、结果归集、并发与人类插话；
- 账本持久化、锁、崩溃恢复、启动对账；
- 整体创建/改名/改成员/解散；
- 成员上报状态机、唤醒投递、限流与去重、`wake-failed` 落账；
- `wake-sent` 成功回执与 `wakeSent` 视图、`onSuccess` 单次回调、失败退还额度、截断摘要去重、有界 `sent`；
- 账本内存上限、`recentKind` 尾部倒读（跨块、半截行、大文件）、`dispatch` 失败态、结算重放守卫与 `aborted` → `uncertain`；
- 主会话转移、`previousLead`、`/ms2 group claim`（位置参数、整体名与 JSON 形式）、`leadStatus` / `leadMissing`、`sessionQuery` 缺失 / `unknown` / `missing` 分支、双角色按整体校验；
- 单实例锁忙 / 锁创建失败的最小命令与锁字段、热卸载注销监听与 `disposed` 写入闸门、`groups[].saved` 真实保存状态；
- 客户端面板的宿主命令形状（命令通道按 `rawInput` 读取）。

## 3. 没有在本仓库内证明的部分

以下需要真实 DSH 宿主与真实会话才能确认，本仓库的单测不能替代：

- 侧栏图标、面板布局、三步向导、卡片编辑/解散按钮的实际视觉与交互；
- 面板「认领」按钮的显示条件与点击链路（在 `client/client.js`，仓库没有浏览器/DOM 测试，只有代码走查）；
- 客户端 bundle 重新加载后的行为；
- 宿主真实事件顺序、历史分页边界、`sessionController` 注册时机；
- 宿主 `sessionQuery.listSessions()` 的真实返回形状，以及查询服务缺失 / 失败时的 `unknown` 分支；
- 真实宿主退出时 `turn/end(aborted)` 的事件顺序，以及重启后 `uncertain` 的人工裁决体验；
- 真实宿主热卸载 / 热重载路径（`on(...)` 是否返回 disposer、重载后监听是否恢复）；
- 第二宿主锁占用 banner、成功唤醒 `wakeSent` 展示等界面效果（需实机目视）；
- 长时间运行下的真实内存曲线（单测只验证结构与上限，不测真实长跑）；
- 真实成员完成业务动作后的外部副作用。

这些应在部署后按 [使用手册](usage_manual.md) 的验收点人工检查。

## 4. 已知边界

- 对账没有后台轮询，只在启动、`ms2_status`、`/ms2 panel` 三个时机发生。
- 唤醒频控、去重与 `sent` 记录是进程内状态，重启后清零；成功唤醒会写 `wake-sent` 账本行，但 `ms2_status` / 面板的 `wakeSent` 只列最近 20 条，`wakeErrors` 内存 ring 也只留最近 20 条。
- 唤醒的 5 秒看门狗只决定何时返回失败，宿主可能仍在排队投递（`maybeQueued`）。
- 插件不提供进程、目录、网络或 `cwd` 隔离；成员共享宿主环境。
- 账本保证状态可恢复，但不保证外部副作用 exactly-once。
- 主会话可转移：`ms2_members` 的 `lead <id>`、`/ms2 group lead`、`/ms2 group claim`；宿主提供 `sessionQuery` 时目标必须存在（明确不存在才拒绝），查询不可用时按 `unknown` 放行。`previousLead` 只在当前 lead 为空或确认 `missing` 时可恢复管理；`dispatch`、裁决等跨会话投递只认当前 lead。
- 成员最多 8 个；只有当前 lead（或主会话缺失时的 `previousLead`）能编辑、解散、换主，普通成员不能。管理工具仍对所有会话可见（宿主不能按 agent 隐藏注册面），角色限制靠工具描述、guard 拒绝文案与调用时校验。
- 账本内存镜像只保留最近 5000 条；`load()` 读文件账本不受此上限影响。`wake-sent` 账本行随 append-only 账本保留，没有独立的自动清理。
- 热卸载优先用宿主 `on(...)` 返回的 disposer；不返回时若宿主提供 `off()` 会用同一 listener 反注册；两者都没有时 `disposed` 标志仍会阻止后续结算与写入，但已注册的监听无法摘除。卸载后才失败的 `onFailure` 与重复 dispose 只有代码走查，没有单独用例。
- 旧版 `registry.json` 迁移只在 `groups.json` 不存在时发生；迁移后的整体会被标记，重启后不再重复迁移。

## 5. 发布前人工确认

- MIT 版权行当前署名为 `LXS652`，发布前确认是否保持；
- README 中的安装片段是否需要补充你所用 DSH 版本的 profile 字段名；
- 是否要保留仓库内的示例名称（当前示例均为中性名称）。
