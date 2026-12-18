# dsh-supergroup · DSH 超级代理部署

dsh-supergroup 是 DeepSeek Harness 的一组会话编排插件。它把一个主会话和若干执行会话组成一个「整体」：主会话负责拆解与派工，执行会话各干各的，结果按投递时生成的 `rpcId` 精确回到主会话，不会把别人的输出误当成自己的结果。

侧栏面板可以创建、改名、增删成员、解散整体，并在主会话缺失时「认领」无主整体；换主会话用 `ms2_members` 的 `lead <id>` 或 `/ms2 group lead`。名单与工单账本都落盘，宿主重启后会在启动时自动对账，把「投递了但没等到结算」的工单按历史证据收敛，从不自动重发——因为外部副作用可能已经发生了。被中止的回合（`turn/end` 为 `aborted`）不会伪装成失败，而是留在 `uncertain` 等主会话裁决。

安装方式见下方；v1.1 起推荐作为 profile 的 bundle 安装，无外部依赖。当前版本 **1.5.0**，issue #2 的 13 项修复见 [docs/V1.5-FIXES.md](docs/V1.5-FIXES.md)。

## 能力

- **多整体**：一个 DSH profile 里可以同时存在多个整体，每个整体有独立的主会话、成员名单和工单账本视图。
- **按会话寻址派工**：工单投给确定的 `sessionId`，不依赖标题、昵称或当前选中会话。
- **按 rpcId 回收**：投递时生成的 `requestId` 会随消息进入会话历史；结果按这个 id 精确匹配，不靠“猜下一条回复”。
- **快速结算 + 拉取对账**：`session/event` 能收到的结果走快路径；收不到时，在启动、`ms2_status`、`/ms2 panel` 三个时机读取会话历史补结算。
- **重启自愈**：启动时先恢复账本，再对 `delivered` / `uncertain` 工单做历史对账；有完整 `turn/end` 证据就收敛，没有就留给人裁决。
- **侧栏面板**：会话按工作区分组；创建整体三步向导；整体卡片支持改名、成员增删、解散，主会话缺失时显示「认领」按钮（面板没有独立的「换主会话」按钮，换主用工具或命令）；空白会话可以选进整体。
- **成员权限隔离**：成员不能调用 `ms2_*` 协调工具（例外只有 `ms2_report` 与 `ms2_notify`，前者只能上报自己名下的在途工单，后者只能通知自己所在整体的主会话），也不能用跨会话工具；业务工具照常可用。主会话（lead）才拥有派工、裁决、改名、改成员、解散权限。同一会话同时是 A 组 lead 与 B 组成员时，lead 身份只豁免自己领导的整体，B 组的成员工具策略照常生效。
- **成员主动上报 + 唤醒主会话**：成员在自己的回合里调用 `ms2_report` 上报结果，账本秒级落一行 `report`；插件随即向该整体 lead 投一条固定格式的排队消息（DSH 0.3 的 `mode: "queue"`；旧版 `followup` 已随 DSH 0.3 移除），主会话自己开一个回合处理，不需要再靠轮询才“发现”结果。唤醒不打断主会话正在跑的回合，只在边界排队；失败写 `wake-failed` 账本行并记入 `wakeErrors`，不影响上报；成功投递写一行 `wake-sent`，可审计。
- **无工单通知**：成员可以调用 `ms2_notify` 给所在整体的 lead 发一条短通知；去重按**实际展示给 lead 的摘要**（200 码点）计算，同一展示摘要 60 秒内只唤醒一次，每成员每分钟最多 6 条。失败与限流写入 `wake-failed` 账本，成功写 `wake-sent`；失败记录在面板「通知与唤醒失败」里显示，成功记录不混进失败区块。确定性失败（没有可用控制器、`prompt` 抛错或被拒）会退还本次额度，超时（可能已排队）仍计入额度。
- **绝不自动重发**：对账只读历史、只改状态，不会为了“催结果”再发一条消息。

## 安装

v1.1 起推荐把本包作为 profile 的 bundle 安装。只有不装包、临时试用时，才走手写 `insert`。

### 路 A：作为包安装（推荐）

1. 在 DSH 宿主完全退出后，用绝对路径安装：

   ```powershell
   dsh plugin --profile <你的 profile> add "file:<绝对路径>/dsh-supergroup"
   ```

   等价做法：在 profile 目录执行 `pnpm add "file:<绝对路径>/dsh-supergroup"`。

2. 从 1.1 起，必须同时满足以下两条，否则设置 → 插件列表不会显示，或标题退化成一整条 `file://` 路径：

   - profile 的 `package.json` 的 `dependencies` 里有 `dsh-supergroup`；
   - 同一个 `package.json` 的 `dsh.profile.bundles` 数组里有 `dsh-supergroup`。

   `dsh plugin add` 从 1.1.0 起实测会自动写入 bundles；若你的 DSH 版本没有写入，手工追加一项。

3. 确认 `node_modules/dsh-supergroup` 存在；必要时在 profile 目录执行 `pnpm install`。

4. 重启 DSH。设置 → 插件列表应出现「超级代理部署」，侧栏面板应能打开；`ms2_status` 应可用。

5. 数据默认落在 `$DSH_HOME/supergroup`。从 1.0.x 升级时，首次启动会按文件冷迁移旧数据，旧目录保留不动。

### 路 B：手写 insert（不装包，仅临时试用）

1. 把本目录放到固定位置，确认入口文件存在：`<你的工作区>/dsh-supergroup/src/plugin2.mjs`。
2. 打开 `~/.dsh/profiles/<profile>/cordis.patch.yml`，在**文件末尾追加**：

```yaml
- insert:
    - id: dsh-supergroup
      name: file:///<你的工作区>/dsh-supergroup/src/plugin2.mjs
      config:
        registryFile: '<你的 DSH_HOME>\supergroup\registry.json'
        groupsFile: '<你的 DSH_HOME>\supergroup\groups.json'
        ledgerFile: '<你的 DSH_HOME>\supergroup\tasks.jsonl'
```

3. 重启 DSH。侧栏应出现「超级代理部署」图标，`ms2_status` 应可用。
4. `name` 必须是**绝对路径**的 `file:///` 形式，并指向**入口文件**；Windows 路径把反斜杠写成 `/`。

> 这条路不会出现在设置 → 插件列表的“已安装插件”里，而且标题会显示整条 `file://` 路径。要可升级、可卸载、有可读标题，请走上面的包安装。

### 不要这样写

- **不要用 `plugin:` 字段**。rc.5 的 patch 结构是 `{ id, insert?, name?, ...overrides }`，`plugin:` 不是入口字段。
- **不要裸写 `- id: dsh-supergroup` 而不包在 `insert:` 里**。没有对应的已有条目时，它会被当成覆盖，宿主只记一条 `patch: entry ... not found` 然后静默跳过。
- **路 B 的 `name` 不要指向目录**，必须指向入口文件 `src/plugin2.mjs`（`file:///` 形式）。

### 从 1.0.x 升级到 1.1.0+

1. 数据目录迁到 `$DSH_HOME/supergroup`；首次启动按文件冷迁移 `groups.json`、`tasks.jsonl`、`registry.json`，旧目录保留不动。
2. `$DSH_HOME/supergroup/plugin.log` 会记录启动、单实例锁回收等事件。
3. 删除 profile 里旧的手写 insert 整块（从 `- insert:` 到该块结束），再按路 A 安装。
4. 从 1.2.x 升到 1.3.0 只需更新包并重启；数据目录、账本和 `groups.json` 格式向后兼容，`ms2_notify` 是新增工具。

### 从 1.4.x 升级到 1.5.0

1. 完全退出 DSH 宿主，更新包（或重新执行 `dsh plugin --profile <你的 profile> add "file:<绝对路径>/dsh-supergroup"`）并重启；确认 `node_modules/dsh-supergroup/package.json` 的 `version` 是 `1.5.0`。
2. 数据格式向后兼容：`groups.json` 仅新增可选字段 `previousLead`（旧文件无此字段可正常加载）；账本新增 `wake-sent` 行与投递失败行（`kind:"dispatch"` 带 `state:"failed"`），旧账本行按原语义解释。
3. 行为与接口变化：被中止的回合（`turn/end(aborted)`）不再结算为 `failed`，而是 `uncertain`（`reason:"turn-aborted"`），由主会话用 `ms2_resolve` 裁决；`groups[].saved` 现在反映 `groups.json` 的真实保存状态（不再是恒 `false`）；`ms2_status` 新增 `caller` 与 `wakeSent`，`groups[]` 新增 `previousLead`、`leadStatus`（`exists` / `missing` / `unknown`）、`leadMissing`。主会话缺失或无主时面板卡片显示「认领」按钮；换主仍用 `ms2_members` 的 `lead <id>` 或 `/ms2 group lead`。
4. 逐项问题、根因、改法与给报告人的复验步骤见 [docs/V1.5-FIXES.md](docs/V1.5-FIXES.md)。

### 装完没反应怎么查

1. 包安装时，先确认 `dependencies` 与 `dsh.profile.bundles` 同时含 `dsh-supergroup`，且 `node_modules/dsh-supergroup` 存在。
2. 用 `dsh --dump-config` 看最终配置。Desktop 的 profile 可能被 Electron 独占，先复制一份再对副本 dump：

   ```bash
   cp -al ~/.dsh/profiles/<profile> ~/.dsh/profiles/<profile>-probe
   ```

   然后按你的 DSH 版本支持的方式让 CLI 使用 `<profile>-probe`，执行 `dsh --dump-config 2> dump.err`。
3. `grep dsh-supergroup` 检查 dump 输出；若 stderr 出现 `patch: entry ... not found`，说明路 B 的条目没有进入 `insert:`，或 id 写错。
4. 仍无图标时，确认入口文件存在；路 B 的 `name` 是 `file:///` 文件 URL；并且 DSH 已完全重启（客户端 bundle 不热更）。

`groupsFile` 省略时会跟着 `registryFile` 走，落在同一目录的 `groups.json`；`eventsLogFile` 省略时落在账本同目录的 `session-events.log`。

可选配置：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `startupReconcileAttempts` | 50 | 启动时等待 `sessionController` 注册的最大轮数，夹在 1..50 |
| `startupReconcileIntervalMs` | 200 | 每轮等待毫秒数，夹在 1..200 |
| `bootstrapGroups` | 无 | 首次启动时预置整体，数组项为 `{name, lead, members}` |
| `startupReport` | `false` | 启动时把恢复摘要写到日志 |
| `selfTest` | 无 | 传入对象时运行内置自检 |

## 面板

- 左栏按工作区分组列出会话；「折叠批量会话」「折叠空白会话」两个勾选互相独立。
- 点「创建一个整体」进入三步向导：选主会话 → 选执行会话（可多选，空白会话也可选）→ 填整体名。
- 每张整体卡片显示主会话、成员、工单数与在途数；卡片内可以：
  - 「编辑」：改名、全量替换成员；
  - 「解散」：二次确认后只删除 `groups.json` 里的整体登记，不删除任何会话、历史或账本。
- 当前主会话为空、经 `sessionQuery` 确认缺失（`leadMissing: true`），或查看者是上一任主会话（`previousLead`）时，卡片显示「认领」按钮；点击后由命令层核验是否真的无主。面板**没有**独立的「换主会话」按钮，换主请用 `ms2_members` 的 `lead <sessionId>` 或 `/ms2 group lead {"group":"...","lead":"..."}`。
- 有在途工单（`delivered` / `uncertain`）时，解散或移除对应成员会被拒绝，并返回具体 `requestId`。
- 整体卡片的 `saved` 反映 `groups.json` 是否已保存（内存有未保存改动时为 `false`）；`previousLead` 为上一任主会话（没有时为 `null`）；`leadStatus` 为 `exists` / `missing` / `unknown`（宿主没有会话查询时为 `unknown`），`leadMissing` 仅在确认缺失时为 `true`。
- 「已有整体」下方有「通知与唤醒失败」区块；整体卡片会显示「唤醒失败 N」，来源是账本里的 `wake-failed` 行，重启后仍可见。成功唤醒不在这里显示，而是写入 `wake-sent` 账本行，并出现在 `ms2_status` / `/ms2 panel` 的 `wakeSent` 中。
- 同一 `DSH_HOME` 已有另一个宿主运行时，第二个窗口抢不到单实例锁：面板顶部会显示锁占用提示（含持有锁的 pid 或「未知」与说明），整体区显示「本窗口未加载整体」并禁用建组；本窗口不注册工具、不写数据、不影响第一个宿主。确认并关闭多余宿主后重启即可。

## 工具

除 `ms2_report` 与 `ms2_notify` 外，其余工具均为管理工具，默认**仅主会话可用**；成员调用会被拒绝，拒绝文案会提示改用 `ms2_report` / `ms2_notify`。管理工具描述里也标明了这一点。例外是 `ms2_members`：当前主会话为空或经 `sessionQuery` 确认不存在时，上一任主会话（`previousLead`）可以进入它，完成换主或恢复管理；换主成功后的 `lead` 权限仍以当前主会话为准。

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ms2_status` | 留空或 `list` | 查看当前调用者可见的整体、成员、工单、恢复项、对账统计；顶层含 `caller` 与 `wakeSent`（最近 20 条成功唤醒）；`groups[]` 含 `saved`、`previousLead`、`leadStatus`、`leadMissing` |
| `ms2_group` | `{"action":"create","name":"...","lead":"可省略，默认调用者","members":["session-..."]}` | 创建整体；`list` 列出可见整体。工具通道的显式 `lead` 必须等于调用者，省略即默认调用者 |
| `ms2_members` | `{"group":"整体名或 id","request":"list\|add <id>\|remove <id>\|lead <id>"}` | 查看或增删成员；`lead <id>` 换主会话：目标须存在（宿主提供会话查询时），旧主记入 `previousLead` |
| `ms2_dispatch` | `{"group":"整体名或 id","memberId":"session-...","text":"..."}` | 把一张工单投给成员；投递失败会记入账本并在重启后保留 `failed` 状态 |
| `ms2_resolve` | `{"requestId":"...","action":"accept\|fail"}` | 主会话裁决一条等待人工的工单（`needs_human`，或 `uncertain` / `turn-aborted`） |
| `ms2_report` | `{"status":"completed\|blocked\|failed","summary":"...","detail":{},"requestId":"可选"}` | 成员上报自己名下在途工单；completed 先标未核实，等对账/turn-end 复核 |
| `ms2_notify` | `{"summary":"...","detail":"可选"}` | 成员向所在整体 lead 发短通知；同一展示摘要（截断后的 200 码点）60 秒一次，每分钟最多 6 条 |

## 命令

命令由客户端面板通过 `ctx.remote.commands.execute` 投到目标会话；命令后的内容是 `rawInput`（不含 `/ms2 ` 前缀）。

```text
/ms2 panel
/ms2 create {"name":"...","members":["session-..."]}          # lead 省略时默认当前会话
/ms2 create {"name":"...","lead":"session-...","members":["session-..."]}
/ms2 dissolve <groupId>
/ms2 group rename {"group":"g-...","name":"..."}
/ms2 group members {"group":"g-...","members":["session-..."]}
/ms2 group claim <groupId|整体名>                            # 认领无主整体（当前主会话为空或已确认不存在）；也接受 {"group":"g-..."}
/ms2 group lead {"group":"g-...","lead":"session-..."}        # 换主会话；目标须存在，旧主记入 previousLead
```

限制：

- 只有整体 lead 能解散、改名、改成员；当前主会话为空或经 `sessionQuery` 确认不存在时，`previousLead` 可恢复管理，其他会话可用 `/ms2 group claim` 认领无主整体；仍有有效主会话或无法确认主会话是否存在的整体不能被认领；
- 成员名单是全量覆盖，最多 8 个，lead 不能出现在成员里；
- 被移除成员若有 `delivered` / `uncertain` 工单，整次修改拒绝。

## 结算与恢复

1. `ms2_dispatch` 生成 `requestId`，消息进入成员会话，账本写 `dispatch`，工单进入 `delivered`。若投递失败（没有可用控制器、`prompt` 抛错等），账本写一条带 `state:"failed"` 的 `dispatch` 行并记录错误码，工单直接是 `failed`，重启重建后仍是 `failed` 且不会自动重发。
2. 成员可以调用 `ms2_report` 主动上报 `completed`：先记为 `completed` + `provisional: true`（未核实），账本写 `kind:"report"`；随后 `turn/end` 快路径或历史对账拿到完成证据，才升级为 `verified`。`blocked` 直接转人工（`needs_human`），`failed` 直接失败；这两种定论会放弃跟踪，同回合的 `turn/end` 或重启重放都不会把它们改写成 `completed`。
3. 结果回收有两条路：
   - `session/event` 快路径：收到带同一 `rpcId` 的 `user/message` 后，跟随该回合到 `turn/end`；
   - 历史对账：在启动、`ms2_status`、`/ms2 panel` 时读取会话历史，按 `rpcId` 精确锚定。
4. 宿主重启时，`delivered` 会先变成 `uncertain`（不知道结果是否已经产生）。启动对账会继续查历史：
   - 找到 `turn/end` 且 `completed`：结算为 `completed`，保留 `reason: "restart"` 作为证据，`source` 标为 `history-reconcile-after-restart`；
   - 找不到证据：保持 `uncertain`，原因写进 `observeStats`。
5. 回合被中止（`turn/end` 的 `reason` 为 `aborted`，例如宿主优雅退出）时，在途工单转 `uncertain`（`reason: "turn-aborted"`），不写 `failed`；启动对账或历史对账遇到已落账的 `aborted` 也只降为 `uncertain` 并留证，不按成员失败结算。重启后仍是 `uncertain`，不自动重发。`uncertain` 可以由主会话用 `ms2_resolve` 人工 `accept` / `fail`；其他失败原因（`error`、`max-tokens`、`interrupted` 等）仍按 `failed` 结算。能自动证明完成的才自动收敛。

## 已知边界

- **对账触发时机**：启动、`ms2_status`、`/ms2 panel`。没有后台轮询；不调用这三个入口就不会主动结算。
- **成员共享文件系统、网络和 `cwd`**：插件只做会话编排，不提供进程、目录或网络隔离。
- **没有外部效果的 exactly-once**：账本保证工单状态可恢复，但成员在完成前执行的副作用（发消息、改文件、调外部 API）无法由本插件回滚；重试前请自行确认幂等性。
- **不自动重发**：对账与恢复只读历史、改状态，不会重投工单。
- **会话必须存在**：派工只按 `sessionId` 投递，不探测该会话是否仍有效；失效会话会在历史对账时表现为找不到锚点。
- **主会话转移**：可用 `ms2_members` 的 `lead <id>` 或 `/ms2 group lead` 换主；宿主提供 `sessionQuery` 时目标会话必须存在（`LEAD_SESSION_NOT_FOUND`），查询服务不可用时放行。旧主记入 `previousLead`，在当前主会话被确认不存在时可恢复管理；无主整体可由其他会话经 `/ms2 group claim` 认领（确认不了主会话是否还存在时拒绝认领）。
- **账本内存镜像**：运行中 `recentKind` 等查询走内存镜像，超过 5000 条只保留最近记录；`load()` 读文件不受此限，工单恢复仍以磁盘账本为准。
- **热卸载**：宿主提供 `ctx.effect` 时，卸载会摘掉 `session/event` 监听并停止后续账本/事件日志写入；在途唤醒在卸载后不再落账。客户端页面不随插件热更，面板更新仍需刷新或重启。
- **真机与单测**：仓库内 `node --test` 用假宿主与临时目录覆盖逻辑；真实宿主的事件顺序、会话查询与热重载行为仍需真机复验，见 [docs/V1.5-FIXES.md](docs/V1.5-FIXES.md)。

## 开发与测试

```bash
node --check src/plugin2.mjs
node --check client/client.js
node --test tests/*.test.mjs
```

测试使用临时目录，不会读写你的真实 `groups.json` / `tasks.jsonl`。当前仓库共 21 个测试文件、230 个用例；2026-12-19 本机实跑 `node --test tests/*.test.mjs` 为 **230 pass / 0 fail**（Node ≥ 22.19，假宿主与临时目录）。其中 `tests/ledger.test.mjs` 为本次新增（9 例）。

## License

MIT。见 [LICENSE](LICENSE)。

---

本项目早期内部名 `dsh-big-fat-fish`，配置条目 `id` 可自行命名，不影响功能。
