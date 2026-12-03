# robinhood-rs 系统设计

本文说明 GitHub `main` 在 `27874a2`（2026-12-02）的实现，重点覆盖 Lustre 降温、主动升温和自动升温。术语沿用仓库词汇表。[基线提交](https://github.com/JayTsu-sh/robinhood-rs/commit/27874a2b9246d2241716e7b624bbae02a4f57d4d) · [术语表](../GLOSSARY.md) · [用户手册](USER-MANUAL.md)

## 1. 进程、模块与存储

```mermaid
flowchart LR
    Lustre["Lustre 客户端与 MDT changelog"] --> Ingest["扫描 / ChangeSource / daemon 摄取"]
    Agent["JuiceFS gRPC changelog agent"] --> Ingest
    Ingest --> DB[("MariaDB rbh_entries")]
    Clients["Lustre 业务客户端或 heat-agent"] --> Heat["热度采样器"]
    Heat --> DB
    UI["控制台 / rbh CLI / REST 调用方"] --> API["Axum API"]
    API --> DB
    Wakeup["scheduler-rs 内存唤醒"] --> Worker["rbh-policy 持久运行队列"]
    Worker <--> DB
    Worker --> FFI["lustre-api 迁移与原生 HSM"]
    FFI --> Lustre
    Lustre --> Obs["Lustre 资源采集"]
    Obs --> DB
    Obs --> API
```

| 边界 | 责任 |
| --- | --- |
| `robinhood` / `rbh-daemon` | 组装数据库、运行时、监听器、热度采样、资源采集、队列唤醒与 HTTP 服务。 `robinhood heat-agent` 是业务节点上的独立采样入口。 |
| `lustre-api` / `lustre-changelog` | 封装同步 Lustre FFI、FID、条带布局、HSM 与变更记录读取。异步调用方把阻塞 FFI 放到专用阻塞路径。 |
| `rbh-fs-scan` / `rbh-change-source` / `rbh-namespace` | 生成目录基线、适配 Lustre 与 JuiceFS 的增量流，提供后端及文件系统隔离的路径、对象查询。 |
| `rbh-entry-store` / `rbh-predicate` | 持久化索引、目录边、布局、游标和基线状态。支持条件求值及 SQL 下推。 |
| `rbh-policy` | 编译 Policy 与 Selector，执行候选评估、预算检查、运行派发、Lustre 操作与对账。线上执行使用内置 Lustre 后端。 |
| `rbh-lustre-resources` / `rbh-api` | 采集挂载和容量，提供资源、目录、策略、运行接口与控制台文件。资源和策略读取各有 SSE 更新通知。 |
| `web` / `rbh-cli` / `rbh-observability` | 提供 Umi/React 控制台、命令行查询与运行入口，以及 tracing 和 Prometheus 指标。 |

MariaDB 是持久状态来源。启动检查 `rbh_schema_baseline` 的版本 1 完成标记、必需结构与锁行。部署从本版 schema 及空目录索引初始化，新表包括挂载尝试、退役文件系统 ID 和迁移告警序列记录。部署以一套 `rbh_entries` 保存索引及策略。scheduler-rs 的 `MemoryStore` 负责唤醒；重启后按数据库中的 `next_run`、运行游标和未决记录继续处理。扫描任务列表在 daemon 内存，扫描已经写入的索引批次在库中。[工作区](../Cargo.toml) · [daemon 启动](../crates/rbh-daemon/src/lib.rs) · [Schema](../crates/rbh-entry-store/schema.sql) · [Schema 检查](../crates/rbh-entry-store/src/schema.rs)

## 2. 目录索引与资源状态

### 全量扫描和增量摄取

索引使用 `(filesystem_id, object_kind, object_id)` 定位对象。Lustre 对象 ID 为 FID，JuiceFS 为 inode。目录父子关系存放在 `scoped_namespace_edges`，一份文件可关联多条目录链接；条带、删除记录和 changelog 游标同样按文件系统隔离。显式的 `/api/compat/lustre/` 保留旧的全局接口。 [目录表结构](../crates/rbh-entry-store/schema.sql) · [存储实现](../crates/rbh-entry-store/src/store.rs)

- Lustre 配置运行时对空目录索引执行基线扫描。按 MDT 和 reader ID 启动 changelog 消费，从持久游标续读。摄取显式处理创建、删除、硬链接、重命名、时间和布局变化。批次目录变更持久写入后才提交检查点；失败时由对应运行时重试，未提交批次可重放。Lustre 事件可触发增量分类，分类器使用自己的 `TriggerSpec`。 [daemon 摄取](../crates/rbh-daemon/src/changelog.rs) · [Lustre changelog](../crates/lustre-changelog/src/lib.rs)
- JuiceFS agent 对允许的卷提供 `Watch` 和 `Ack`。daemon 扫描挂载，建立 Watch 后再次补扫以覆盖扫描窗口，再追平事件并验证挂载命名空间。安静边界和独立校验通过后才发布基线就绪。事件持久应用后 ACK，保留期断档或基线校验失败会使基线失效并重扫。Agent 的持久游标属于卷，部署通过隔离的管理网络限制 gRPC 来源。 [基线与续读](../crates/rbh-daemon/src/lib.rs) · [Agent 协议](../agents/juicefs-changelog-agent/README.md)

### 资源观测与挂载生命周期

资源快照和集群成员关系按 observer 管理。资源采集定期读取挂载、池成员、OST 字节容量与 MDT inode 用量；挂载观测对外返回 `mounted` 或 `abnormal`，异常时携带原因且容量显示为「—」。对已挂载资源，界面呈现采集状态、观测时间和适用的历史样本。容量条计算 `max(totalBytes - usedBytes - availableBytes, 0)`。集群健康由成员挂载异常、文件系统采集错误和池异常汇总。挂载只读对实际迁移是不合格状态，仍可进行适用的只读评估。SSE 通过 `snapshot`、`management`、`resync` 提示重新读取资源 API。 [资源快照 ADR](adr/0003-lustre-resource-snapshots.md) · [成员关系 ADR](adr/0004-lustre-cluster-membership.md) · [健康判定](../web/src/services/resourceHealth.tsx) · [#83](https://github.com/JayTsu-sh/robinhood-rs/pull/83)

托管注册先完成来源预检，再在 MariaDB 记录目录创建意图。记录目录的设备和 inode 后才调用挂载，并验证可见挂载和解析后的来源。登记、集群成员关系和移除挂载尝试记录在同一事务提交。首次添加失败会返回原因，回收时核对挂载和目录身份。结果不确定时保留尝试记录，重启或重试时对账，身份无法确认时由运维处理。期望挂载状态与自动恢复标志决定重启是否尝试恢复。 [挂载管理](../crates/rbh-api/src/resource_management.rs) · [挂载尝试记录](../crates/rbh-api/src/resource_management/pending_registration.rs) · [#81](https://github.com/JayTsu-sh/robinhood-rs/pull/81)

卸载并移除先检查策略引用、扫描和待确认操作，持久记录移除意图并核对挂载实例，确认卸载后提交数据库清理。事务删除应用登记、索引、资源快照、游标和集群成员关系，同时记录退役 ID。Lustre 原始数据与独立的策略执行历史仍可查阅。新建池迁移策略必须绑定该 observer 下已归属集群的 Lustre 文件系统 ID，集群展示名变化不改变策略目标。 [挂载运维](../packaging/README.md#daemon-managed-lustre-mounts) · [#69](https://github.com/JayTsu-sh/robinhood-rs/pull/69)

## 3. 策略修订、候选评估与调度

- `Policy` 和 `Selector` 使用 `hsm.storage.io/v1alpha3`。当前策略有稳定 ID；保存编辑或启停会通过新的持久修订记录配置。引用的命名 Selector（含传递引用）按策略修订固定，策略修订响应在有绑定时返回 `selectorBindings`。运行保存自身的策略修订，后续修订不会改写旧运行的定义；停用或换版可取消旧修订的后续派发，已经开始的操作继续对账。策略删除在活动运行及待确认操作清空后执行，同一事务退役策略并删除关联运行、文件操作和运行控制事件。修订定义保留。 [策略存储](../crates/rbh-policy/src/store.rs) · [策略资源 ADR](adr/0002-policy-resource-api.md) · [ADR 0006](adr/0006-remove-action-contract-and-resource-bindings-api.md)
- 文件过滤先限定文件系统、源池、目录及索引属性，排除条件可按路径、文件名、归属、大小等过滤。按优先级采用首条匹配的 execute/skip 规则；较早的条件若还未确定，不能直接使用后续兜底。路径谓词从目录边追溯到已注册的挂载根，子目录扫描留下的短路径不能当成完整路径。目录范围要求所有已核实的硬链接都在范围内且未命中排除子树；链接证据不全则暂缓。 [策略编译](../crates/rbh-policy/src/policy.rs) · [路径谓词](../crates/rbh-policy/src/policy/namespace_filters.rs) · [目录范围](../crates/rbh-policy/src/policy/directory_scope.rs) · [#82](https://github.com/JayTsu-sh/robinhood-rs/pull/82)
- 预览接口即时查询目录索引，可提供候选数、逻辑字节数、样本、排除与暂缓原因。草稿预览不保存策略或运行，保存策略的预览使用当前修订与固定的 Selector。已保存的只评估策略也能通过调度或手动请求入队，记录为 `previewed`。实际执行受兼容布局、实时状态、运行预算和窗口约束。 [策略与预览 API](../crates/rbh-api/src/handlers.rs) · [范围预览](../crates/rbh-policy/src/policy/scoped_preview.rs)
- 策略唤醒约每秒一次。worker 锁协调共用同一目录库的派发器，先处理未决操作，再把到期策略入队，按 `updated_at, id` 推进一个可派发运行的有界批次。候选按 FID 或配置属性加 FID 分页。手动请求也绑定当前修订。定时按间隔生成到期时间，池使用率触发还需执行时读取源池实际容量。 [队列与调度](../crates/rbh-policy/src/store/policy_execution.rs) · [唤醒任务](../crates/rbh-policy/src/task.rs)

## 4. 降温与主动升温

| 环节 | 降温 `hot → cold` | 主动升温 `cold → hot` |
| --- | --- | --- |
| 选择候选 | 从热池选择低活动文件，如限定目录后按距上次修改或访问判断。大小、归属及路径可缩小候选范围。 | 以即将运行的作业所需数据为范围，从冷池选出目标目录或文件。可显式迁移其余匹配候选。 |
| 触发 | 可手动、定时或按热池高低水位调度。到期先入队，初评前检查源池使用率。低于高水位则记为暂缓；派发中达到或低于低水位便停止增加新文件操作。 | 通常由操作方或作业在读取前手动发起，使用已保存修订的规则、范围和预算。 |
| 驻留与容量 | 在热池的 `minResidence` 为刚升温的文件预留复用时间。用目标池剩余比例和预算约束冷池压力。 | 可配置在冷池的最短驻留时间及热池剩余比例。业务启动前核对所需文件的实际热池布局。 |

驻留起点 `pool_entered_at` 来自首次确认该池或观测到池变更的时间。重复看到同一池时保留起点，所以扫描和重启不会重新计算同池驻留。候选必须满足 `pool_entered_at ≤ 当前时间 − minResidence`。对于依赖最后访问时间的降温，执行前发现实时 atime 与索引不同会暂缓该候选。实时 atime 更新、且索引中的 mtime 和 ctime 仍与核实的版本相符时，才将索引 atime 更新为实时值。客户端实际支持的 atime 行为决定哪些读取可见。源池使用率为各成员 OST 的已用字节之和除以总字节之和。池使用率运行若取不到完整容量则暂缓。手动请求按文件、运行预算和目标池等条件复核。 [池迁移配置](../README.md#lustre-pool-migration) · [驻留表达式](../crates/rbh-policy/src/policy.rs) · [源池水位检查](../crates/rbh-policy/src/store/policy_execution.rs) · [#70](https://github.com/JayTsu-sh/robinhood-rs/pull/70)

降温和两种升温共用下述[单文件迁移路径](#6-单文件迁移路径)。池对、候选条件和触发方式按方向配置，文件身份、布局校验和结果记录遵循同一套规则。

## 5. 自动升温判断

### 5.1 采集哪些信号

自动升温的常用部署是一个启用的定时 `cold → hot` 策略。它比较的是业务客户端的 Lustre **读取次数热度** `lustre.heat.readsample` 或 **读取字节热度** `lustre.heat.readbyte`。两者来自 Lustre 客户端 inode 的 `OBD_HEAT_READSAMPLE` / `OBD_HEAT_READBYTE` 衰减计数。业务读取改变客户端计数；daemon 按 FID 只打开文件句柄调用 `llapi_heat_get`，不读取内容。分数随客户端设置的周期和百分比衰减，inode 从客户端缓存淘汰时也可能重置。阈值应通过代表性业务读负载验证。 [Lustre 采样调用](../crates/lustre-api/src/heat.rs) · [采样配置](../README.md#lustre-read-heat)

采样源由 daemon 的 `read_heat` 配置指定。每个 profile 可配置 1–32 个客户端、每批 1–256 个 FID，`max_age_seconds` 至少等于采样间隔。它可以使用本地业务挂载，也可以通过带 bearer token 的 HTTP 采样请求调用 `robinhood heat-agent`，远端使用 HTTPS，明文 HTTP 限于回环。每个源必须与执行器属于同一个 Lustre 源，并且是独立的客户端实例。采样通过 Lustre 源、客户端实例和宿主启动标识验证身份，拒绝复用执行器或彼此重复的实例。bind mount 不会产生独立实例。远端响应须与请求的 FID 数和顺序一致。采样时间允许偏离请求窗口前后各 2 秒，验证后收敛到该窗口。 [采样配置与身份核对](../crates/rbh-policy/src/policy/heat.rs) · [远程采样协议](../crates/rbh-policy/src/policy/heat/agent.rs) · [Agent 入口](../crates/rbh-daemon/src/heat_agent.rs)

### 5.2 后台采样如何选文件

1. daemon 每秒检查配置了 `read_heat` 的文件系统是否存在启用且依赖读取热度的策略。保存、启用只评估策略也能启动采样。最后一条符合条件的策略停用或删除后，采样任务停止。
2. 每个文件系统按 `interval_seconds` 采样，每次选一条热度策略，按策略 ID 轮转。同一策略用 FID 游标读最多 `batch_size` 个对象，末尾回到开头，修订变化时从头开始。选择查询把热度视为未知（SQL `NULL`），取策略表达式结果仍为 `NULL` 的对象。查询应用源池、驻留与可求值的文件谓词。向导的 `directoryScope` 由预览与实时准入另行检查，因此采样可能包括目录范围外的文件，以及其他条件也未确定的文件。
3. 同一批 FID 发往所有业务客户端。每个文件系统的后台采样和派发前即时采样共享采样槽。结果按文件系统、FID 和客户端保存到 `lustre_read_heat`，包含采样时间、两个分数、衰减参数或失败状态。新结果覆盖旧结果；配置指纹隔离更换客户端或执行器挂载前的样本。
4. 比较 `max_age_seconds` 与实际轮转时间。粗略估算时，对每条策略用采样查询的文件数除以批大小并向上取整，再计入同文件系统的策略轮转、采样耗时与可能跳过的 tick。目录范围内的预览候选数可能低估采样规模。结合实际样本更新时间和预览中的过期分布校准参数。

[采样任务](../crates/rbh-daemon/src/heat_sampling.rs) · [策略与 FID 轮转](../crates/rbh-policy/src/store/read_heat.rs) · [采样事务](../crates/rbh-policy/src/policy/heat.rs)

### 5.3 如何从多个样本得出迁移决策

对某个 FID，所有配置客户端都须有当前配置下的成功样本，样本含两个计数和完整衰减参数，时间位于 `[now - max_age_seconds, now]`，衰减周期与百分比符合配置。通过后分别对两个计数取最大值：

```text
读取次数热度 = max(各业务客户端的读取次数衰减分数)
读取字节热度 = max(各业务客户端的读取字节衰减分数)
```

两个最大值可能来自不同客户端。观测为零是有效值。举例，两个客户端的读取次数分数分别为 3 和 22，阈值为 `>= 20`，热度条件成立。如果分数为 22 的客户端没有有效样本，或即使分数为 3 的客户端样本过期，该文件热度仍是未知。计数不按客户端求和，也不从应用 I/O 日志推算。 [热度聚合 SQL](../crates/rbh-policy/src/policy/heat.rs)

| 聚合状态 | 对依赖该热度的判断 |
| --- | --- |
| 所有样本有效且阈值命中 | 继续其他候选条件与首条匹配判断。 |
| 所有样本有效但未命中 | 按该条件为假继续评估其余规则，结果可能是保留。 |
| `heat_client_unavailable` / `heat_sample_missing` | 客户端连接或挂载不可用，或有效分数不齐。热度未知。 |
| `heat_sample_stale` / `heat_decay_mismatch` | 样本过期、时间超前或衰减参数不一致。热度未知。 |
| `heat_not_configured` | 未配采样，热度未知；启用依赖热度的实际迁移要求配置采样。 |

未知值参与三值逻辑。已知条件足以排除时，文件仍可确定排除。若未知值影响策略范围或首条匹配，预览报告暂缓，不越过一个可能胜出的未知规则走后续兜底。组合了时间边界或命名空间条件时，每种计数最多取 16 个代表分数，组合后运行同一套条件。存在一个能让结果确定的组合，才把热度不可用列为该未定结果的原因；否则保留一般的条件未定。实际迁移的所有 execute 路径必须受热度约束，可由策略范围、迁移规则自身或前置热度 skip 规则提供。配置还必须指定正数 `minResidence`。 [首条匹配与编译校验](../crates/rbh-policy/src/policy.rs) · [热度诊断](../crates/rbh-policy/src/policy/heat.rs) · [范围预览](../crates/rbh-policy/src/policy/scoped_preview.rs)

### 5.4 何时真正执行

```mermaid
flowchart TD
    Start["调度冷池到热池策略"] --> Catalog["索引筛选、冷池驻留与缓存热度"]
    Catalog -->|命中迁移规则| Live["按 FID 校验实时源布局与目录链接"]
    Catalog -->|不符合或无法判断| NoCopy["跳过或暂缓"]
    Live --> Refresh["向各业务客户端即时刷新单 FID 热度"]
    Refresh -->|采样槽忙或超时| NoCopy
    Refresh --> Recheck["持久预留后锁定索引行，复算范围与原规则分支"]
    Recheck -->|变更或未知| NoCopy
    Recheck -->|仍匹配| Swap["迁移并重新打开原 FID 核验热池布局"]
```

本轮先用目录索引和缓存样本计算候选。实时源布局检查后，派发前即时重采该 FID。等待采样槽最多 1 秒，采集与写入最多等待 6 秒；若底层阻塞任务仍在运行，它继续持有采样槽。采集结果写入后释放采样槽。执行阶段锁定候选索引行，使用当时数据库中最新且有效的样本，重新检查原迁移分支和驻留时间。期间若后台采样写入了更新的结果，以较新样本为准。分数跌破、客户端不可用或文件状态改变都可使文件在当轮暂缓。热度在派发准入时复核；复制后交换布局前的检查覆盖窗口、文件和链接状态等条件。配置的采样间隔和策略的调度间隔是两件事，业务读取本身不会直接触发布局交换。 [热度即时刷新](../crates/rbh-policy/src/policy/heat.rs) · [迁移预留与复查](../crates/rbh-policy/src/store/policy_execution/migration.rs) · [自动升温验收](../tests/README.md#automatic-warming)

例如，定时策略每 5 分钟评估 `/team` 的冷池文件，要求驻留至少 24 小时、读取次数热度 ≥ 20。某个已驻留 30 小时的 FID 上一次采样得分为 3 和 22，它可以进入本轮候选。即时采样若返回 2 和 21，且实时检查仍通过，就尝试迁入热池。若返回 2 和 19，原规则已不匹配，记录本轮跳过。若第二个业务客户端不可达，则按热度不可用暂缓。确认进入热池后，目录索引更新该文件的池及驻留起点，后续降温再按热池的驻留要求计算。 [驻留检查](../crates/rbh-policy/src/policy.rs) · [布局写回](../crates/rbh-entry-store/src/store.rs)

## 6. 单文件迁移路径

1. **评估与实时准入。** 目录查询限定源池、策略范围、驻留与首条规则。按 FID 打开源文件，检查版本、实际条带池、目录链接以及 HSM 状态。调度中的低水位、窗口、单轮操作数/尝试数/逻辑字节/时长预算和单文件上限可提前停止或暂缓。运行内失败率达到条件可暂停。并发度受策略 `maxConcurrency` 和 daemon 数据库连接池任务上限共同约束。
2. **持久预留与再检查。** `policy_operations` 先持久写入 `submitting`、目标布局计划、文件版本、已观测路径和迁移租约，再发起 Lustre 修改。同一运行同一 FID 的记录唯一，数据库对同一文件系统内的未决 FID 有唯一性约束。执行阶段再锁定当前策略修订、操作和候选行，复核规则、目录证据与数据库同步提交条件。进程内按 Lustre 文件系统和 FID 保持迁移所有权。
3. **锁定源文件并准备目标。** 固定客户端挂载，按原 FID 打开源文件并取 Lustre group lock。当前支持已分配、单组件 RAID0 的在线普通文件；活动 HSM 操作、受管理 HSM 状态、加密文件、源池变化或不支持的布局会挡住迁移。校验目标池 OST 数和容量，容量检查依据可用字节并扣除本次文件大小，并发预检还考虑同目标池的待迁移字节。在源 MDT 创建使用目标池条带的临时 volatile 文件。
4. **复制与交换。** 用稀疏区间复制保留空洞，应用速率和阶段期限，维护目标临时文件时间并同步，再验证其布局。交换前复核实时源文件版本、适用的 atime、HSM、目录链接与准入窗口。调用 `llapi_fswap_layouts_grouplock`，携带源数据版本检查；原 inode 和目录链接继续指向同一 FID，其布局换入目标条带。group lock 与数据版本保护文件 I/O，最后一次目录检查与 swap 之间仍存在其他客户端重命名的竞态。
5. **确认并持久化。** 关闭持有旧条带的临时文件，重新按原 FID 打开，核对池、具体 OST 和条带几何。更新目录索引，记下 `completionEvidence`（来源 `lustre_layout`，含观测时间、池、OST、条带数和大小）后记为 `completed`。Lustre 空间统计可稍晚反映旧条带回收。
6. **失败与对账。** 交换前可确定失败按受限策略重试，最终记录 `failed`；前置条件不成立记录 `deferred`。交换结果不确定、阻塞超时或布局索引更新待定时记为 `unknown`。底层阻塞仍存续时保留所有权，待操作退出、租约与记录允许后按 FID 读取实际布局。目标布局可证实则补写完成，仍在源池或 FID 确认消失可记录对应暂缓，无法判断则保留待确认。对账读取实际状态，避免因客户端超时而直接重复交换。

[派发与预算](../crates/rbh-policy/src/store/policy_execution.rs) · [迁移和恢复](../crates/rbh-policy/src/store/policy_execution/migration.rs) · [Lustre 布局交换](../crates/lustre-api/src/migration.rs) · [目录并发边界及验收](../tests/README.md#scoped-pool-migration) · [在线分层 ADR](adr/0001-lustre-online-pool-tiering.md)

原生 Lustre HSM 共享持久运行与操作记录，执行动作是归档、释放、恢复。请求受理记为 `submitted`，只在 FID 和对应文件版本的 Lustre 实时 HSM 状态符合时记为 `completed`。运行可先结束派发，文件操作继续对账。原生 HSM 有每文件系统的待确认数量限制，独立于每轮预算。 [原生 HSM 准入](../crates/rbh-policy/src/store/policy_execution/native_admission.rs) · [原生 HSM 对账](../crates/rbh-policy/src/store/policy_execution/native_recovery.rs)

## 7. 乒乓风险与实际告警

**配置风险。** 控制台比较当前策略与同文件系统上池对方向相反的启用实际迁移策略。两边必须是自动触发，至少一边没有源池最短驻留时间，目录范围可能重叠才提示。判断考虑递归和排除子树，文件级条件可能仍让两条策略互斥。提示供配置检查。 [配置检查](../web/src/domain/migrationAlerts.ts)

**实际告警。** `GET /api/policies/migration-alerts` 使用最近 24 小时的布局观测窗口。按文件系统和 FID、操作 ID 顺序检查相邻迁移。两条记录须属于不同策略、均为 `scheduled`、源和目标池互换；确认依据包括 `completed` 状态、实际落在计划目标池、存在 OST 列表及有效观测时间。符合查询范围的手动或未决迁移会中断序列。删除策略时，近期完成的迁移留下匿名的序列占位，避免删除中间操作后把前后两次误判成相邻往返。删除提交后清除缓存，独立后台任务分批清理已过期的占位。第二次连续反转且仍为同一策略对和池对，计入反复迁移。告警按文件系统、无方向池对和策略对聚合，返回去重文件数及最近运行，供两条策略显示。daemon 复用查询结果最多 15 秒，查询强制使用 `(action, state, finished_at)` 历史索引。 [告警查询](../crates/rbh-policy/src/store/migration_alerts.rs) · [#84](https://github.com/JayTsu-sh/robinhood-rs/pull/84)

## 8. 控制面、运行历史与验证依据

- 策略、Selector 写入、运行控制和挂载管理由 `PolicyWriters` 默认拒绝，部署可配置 bearer 摘要或受信网关。网关将允许的路由转发到私有 Unix socket，配置来源网段和 Host/Origin 检查，daemon 在此模式的 TCP 回环监听只接受 GET/HEAD。修订条件用带引号的 `If-Match`。当前执行模型以策略激活和运行保护为准，旧治理和 ActionContract 接口已退役。 [授权实现](../crates/rbh-api/src/policy_auth.rs) · [网关配置](../packaging/docker/console.conf.template) · [治理 ADR](adr/0005-remove-policy-governance-and-approval.md) · [资源 API ADR](adr/0006-remove-action-contract-and-resource-bindings-api.md)
- 运行与文件操作存放于 `policy_runs`、`policy_operations`，暂停/恢复/取消记录在 `policy_run_controls`。运行和操作列表分别按方向使用游标，精确 ID 与字节数可用十进制字符串。报告固定一次读取快照，使用同一份运行、汇总和匹配操作。SSE 的策略、运行和重同步事件供控制台重新读取状态。 [历史 API](../crates/rbh-api/src/run_history.rs) · [历史与报告实现](../crates/rbh-policy/src/store/policy_execution/history/reports.rs) · [用户手册](USER-MANUAL.md#4-分层策略修订与执行记录)

| GitHub 变更 | 与当前设计相关的结果 |
| --- | --- |
| [#53](https://github.com/JayTsu-sh/robinhood-rs/pull/53)、[#69](https://github.com/JayTsu-sh/robinhood-rs/pull/69)、[#83](https://github.com/JayTsu-sh/robinhood-rs/pull/83) | 资源巡检、成员归属、托管移除与 OST 不可用容量。 |
| [#63](https://github.com/JayTsu-sh/robinhood-rs/pull/63)、[#74](https://github.com/JayTsu-sh/robinhood-rs/pull/74)、[#80](https://github.com/JayTsu-sh/robinhood-rs/pull/80) | 精简执行治理、重建数据库初始化基线、公开策略资源收敛到 Policy 和 Selector。历史 PR 中的 schema 版本反映当时的实现。 |
| [#77](https://github.com/JayTsu-sh/robinhood-rs/pull/77)、[#82](https://github.com/JayTsu-sh/robinhood-rs/pull/82)、[#84](https://github.com/JayTsu-sh/robinhood-rs/pull/84) | 历史修订下拉和统一执行记录入口、文件筛选与冷热规则分步、迁移往返告警。#82 和 #84 提供真实 Lustre 迁移验收记录。 |
| [#81](https://github.com/JayTsu-sh/robinhood-rs/pull/81) | 托管注册先验证实际挂载，卸载确认后清理登记和目录索引，策略删除同步清理执行历史。迁移告警保留短期序列占位。 |

回归入口包括 Rust 工作区门禁、MariaDB API 测试、控制台 Playwright 以及真实 Lustre 容器验收。目录范围场景核验硬链接与排除目录；业务读取热度场景核验缺失和过期样本、驻留、目标池及 OST、FID、硬链接和文件内容；主动升温场景核验指定文件回到热池、范围外文件留在冷池。 [测试说明](../tests/README.md) · [Runtime CI](../.github/workflows/rust.yml)
