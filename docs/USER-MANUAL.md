# robinhood-rs 用户手册

本文适用于部署人员和 Lustre 分层运维人员。功能基线为 GitHub `main` 的 `27874a2`（2026-12-02）。[基线提交](https://github.com/JayTsu-sh/robinhood-rs/commit/27874a2b9246d2241716e7b624bbae02a4f57d4d) · [系统设计](DESIGN.md)

## 1. 选择部署方式

| 场景 | 使用方式 |
| --- | --- |
| 无 Lustre 集群，体验目录索引和原生 HSM 策略预览 | 启动开发 Compose。它包含 daemon、控制台、MariaDB 和监控组件。[开发环境](../dev/compose/README.md) |
| 由控制台接入并管理真实 Lustre 挂载 | 在已配置 LNet 的 Linux x86-64 Lustre 客户端上使用 rootful Docker Compose。宿主机需要加载 Lustre 和 LNet 模块、提供 `/dev/lnet`，并能用 `lctl ping <MGS-NID>` 到达 MGS。[部署步骤](../README.md#deploy-a-container-that-mounts-lustre) |
| 使用已有 Lustre 挂载 | 在客户端运行 daemon 或 systemd 服务，使用 `RBH_FILESYSTEMS_JSON` 声明挂载。构建依赖 Rust、C 工具链、Clang/libclang、Lustre 客户端头文件和库，控制台使用 Node.js 22。[客户端部署](../README.md#deploy-on-a-lustre-client) · [systemd 配置](../packaging/README.md#first-time-install) |
| 维护已有的线上 Compose 部署 | 使用发布脚本构建候选镜像、预检、备份、切换和验证。适用于按本版 schema 初始化的部署。切换前核对数据库索引，安排无活动任务的窗口。[线上切换与回退](../packaging/live/README.md) |

开发环境可从仓库根目录启动：

```bash
docker compose -f dev/compose/docker-compose.yml up -d --build
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:8080/api/health
docker compose -f dev/compose/docker-compose.yml exec rbh-daemon rbh --filesystem lustre status
```

打开 `http://127.0.0.1:8080/console/`。需要示例文件或策略时，按[开发环境说明](../dev/compose/README.md)导入样本。连接真实 Lustre 时，按生产部署步骤准备 MariaDB、挂载和存储池。

### 数据库与访问权限

- 新部署将 [schema.sql](../crates/rbh-entry-store/schema.sql) 导入一个空数据库。daemon 账户需要对该数据库执行 `SELECT`、`INSERT`、`UPDATE` 和 `DELETE`。实际执行要求持久化数据库卷和 `innodb_flush_log_at_trx_commit=1`。本版支持以空目录索引全新安装。已有库的版本标记即使同为 1，也需要本版表结构。迁移告警查询依赖迁移历史索引，初始化脚本中包含该索引。[数据库配置](../README.md#database-and-policy-configuration)
- 直连 daemon 的策略和挂载管理写操作使用 bearer token。服务器通过 `RBH_POLICY_WRITERS_FILE` 加载由写入者名称到 SHA-256 摘要的映射。操作者保管原始令牌，用回环连接或 HTTPS 提交。CLI 可用 `RBH_POLICY_TOKEN_FILE` 指向原始令牌文件。[令牌配置](../README.md#3-configure-and-start-the-daemon)
- 受信网关模式通过私有 Unix socket 转发允许的操作，由网关限制来源网络和同源请求。浏览器按配置的私有主机名访问 `/console/`，可直接提交允许的写操作。使用网关时，配置 daemon 回环监听，并保持 `RBH_CONSOLE_OBSERVER_ID` 与数据库稳定，以便重建容器后恢复托管挂载。[网关配置](../packaging/README.md#build-and-serve-the-web-console)

## 2. 接入 Lustre 并检查目录索引

1. 打开 **存储资源 → Lustre 集群 → 添加文件系统**。选择已有集群或输入新集群名称。填写 Lustre 文件系统名称（1–8 位英文字母、数字、下划线或连字符）、MGS NID 和可选挂载参数。先点 **测试连接**，再点 **添加**。系统在确认实际挂载与请求来源一致后提交注册，再返回稳定的文件系统 ID 和挂载路径 `<RBH_LUSTRE_MANAGED_ROOT>/lustre-<uuid>`。容器默认根目录为 `/mnt`。
2. 添加失败时，表单会保留输入并显示原因。检查 MGS NID、LNet、挂载参数及 daemon 日志，再从表单重试。已注册的托管挂载若变为异常，可用 **重试挂载** 恢复。托管挂载启用自动挂载且仍期望处于挂载状态时，daemon 重启会尝试恢复。如果日志提示挂载尝试待核实，按部署指南核对挂载命名空间和记录。注册或移除的数据库提交结果因 MariaDB 不可用而无法确认时，先恢复 MariaDB，再以原 observer ID 重启 daemon，随后重试。部署管理的挂载由部署侧负责，可用 `lustre_cluster_name` 声明集群归属。 [挂载恢复](../packaging/README.md#daemon-managed-lustre-mounts)
3. 打开文件系统详情，检查挂载可写性、采集时间、源池与目标池、OST 容量和 MDT inode 用量。新建分层策略需要明确的集群归属及可选的一对存储池。处于挂载异常状态时，页面的容量显示为「—」。有容量样本时，池和 OST 的不可用容量按 `max(总量 − 已用 − 可用, 0)` 显示。快照过期或指标缺失时，结合采集状态和时间判断。
4. 新挂载的空目录索引需要完成基线扫描。控制台创建的托管登记会建立初始索引。后续需要刷新文件索引时，可选择该文件系统 ID，补扫挂载下的实际目录。需要持续摄取变更时，使用部署配置管理 Lustre 挂载。部署侧可为每个 MDT 在 MDS 上配置 changelog reader，然后将 MDT 与 reader ID 配对写入 `lustre_changelog`，启用 `capabilities.changelog`。掩码包含 `LYOUT` 时，布局变更事件可刷新索引里的池和条带信息。[运行时配置](../README.md#configuration) · [资源详情](https://github.com/JayTsu-sh/robinhood-rs/pull/53) · [OST 容量](https://github.com/JayTsu-sh/robinhood-rs/pull/83)

下面的 CLI 示例适用于开发 Compose 或直连 daemon 的部署。将 `lustre` 改成实际文件系统 ID，并将扫描路径改成 daemon 所见的挂载路径。受信网关只代理列入允许列表的控制台接口。该模式下，`status` 可在 daemon 所在网络命名空间通过其 TCP 回环地址读取；依赖 POST 的 `find` 和 `scan` 示例需使用直连部署。 [网关部署](../packaging/README.md#build-and-serve-the-web-console)

```bash
export RBH_API_URL=http://127.0.0.1:8080
rbh --filesystem lustre status
rbh --filesystem lustre find --size +1M --sort size --desc
rbh --filesystem lustre report fs-info
rbh --filesystem lustre scan --root /mnt/lustre/team
```

`find` 和 `report` 查询目录索引。文件布局有疑问时，使用客户端的 `lfs getstripe -p <path>` 查看实际池。CLI 目录查询需要 `--filesystem` 或 `RBH_FILESYSTEM`。[CLI 命令参考](../README.md#commands)

## 3. 从预览到第一次降温

在 **数据分层 → 分层策略 → 新建策略** 中配置一个小范围的手动策略。以下示例把 `/team/demo` 中至少 1 MiB、超过 7 天未修改的文件从 `hot` 迁到 `cold`。目录路径从注册的 Lustre 根开始，例如 `/mnt/lustre/team/demo` 对应 `/team/demo`。

| 向导步骤 | 示例输入及核对项 |
| --- | --- |
| 基本信息 | 输入策略名称和说明，选择 Lustre 集群、成员文件系统、源池 `hot` 和目标池 `cold`。 |
| 文件筛选策略 | 指定目录 `/team/demo`，按需要递归，可排除 `/team/demo/archive`。添加文件大小 ≥ 1 MiB。也可以用文件名、文件系统内路径、UID 或 GID 限定范围。 |
| 冷热分层策略 | 新建 **按条件匹配** 的迁移规则，设 **距上次修改** 超过 7 天。规则按顺序采用首条匹配结果。只有明确要处理其余候选时才选择 **匹配前面规则尚未命中的候选文件**。 |
| 触发策略 | 首次使用手动触发。需要自动降温时，可改成定时，或用源池使用率高低水位触发。到期即入队，随后检查源池使用率。低于高水位的运行显示为已暂缓；已开始派发的运行达到低水位时停止安排新迁移。 |
| 执行参数 | 先选 **只评估**。为实际迁移配置对象数、提交次数、逻辑字节数和时长上限，按需求设置窗口、并发、目标池最低剩余比例、源池最短驻留时间。 |
| 确认与预览 | 点 **预览匹配结果**，核对候选总数、逻辑字节数、文件样本、排除与暂缓原因。预览使用当前目录索引，实际派发还会复核 Lustre 实时状态。 |

预览满足预期后保存，并确认策略是否启用。准备迁移时，先确认 daemon 对执行器挂载有写权限。使用打包的 systemd 服务时，通过 drop-in 把对应挂载加入 `ReadWritePaths`。然后从列表行编辑策略，选择 **实际迁移**，保存后通过 **运行一次** 发起手动运行。已启用的定时或池用量策略保存为实际迁移后，会按配置投入调度。目录范围针对文件选择，目录默认条带布局沿用 Lustre 的现有设置。目录范围内文件如有硬链接指向范围外或排除目录，会被排除。索引无法核实全部链接时会暂缓。[策略向导变更](https://github.com/JayTsu-sh/robinhood-rs/pull/82) · [池迁移参数](../README.md#lustre-pool-migration) · [systemd 写权限](../packaging/README.md#enable-pool-migration-under-systemd)

### 主动升温

为即将启动的业务作业创建一个 `cold → hot` 的手动策略，按数据集设置目录和文件筛选规则。如需整批回迁，在确认范围后显式添加匹配剩余候选的迁移规则。预览预计数量与逻辑字节数，确认热池空间，切换到实际迁移并运行。启动业务之前，核对必需文件的实际池。对未生成迁移记录的文件，也可以用 `lfs getstripe -p <path>` 核对。文件迁移完成后保留原 FID 和目录链接。[升温操作说明](../README.md#warm-cold-data-back-into-the-hot-pool)

### 自动升温

1. 自动升温需要部署管理的执行器挂载。接入时使用本手册的已有挂载部署方式，在 `RBH_FILESYSTEMS_JSON` 中声明挂载，设置集群归属 `lustre_cluster_name` 和 `read_heat`，并重启 daemon。控制台创建的托管登记与部署登记使用不同来源。请为部署运行时使用独立 ID，避免复用托管登记的 ID 导致 daemon 拒绝启动。采样使用业务真正读取的客户端挂载，且必须与执行器的 Lustre 客户端实例隔离。可以填写本地业务挂载，也可以在业务节点启动 `robinhood heat-agent`。在业务客户端启用 `file_heat`，统一衰减周期与百分比，远程采样时同步时钟。 [部署和参数示例](../README.md#lustre-read-heat)
2. 创建定时的 `cold → hot` 策略，在 **冷热分层策略** 配置 **读取次数热度** 或 **读取字节热度**。在 **执行参数** 填写 **源池最短驻留时间**，设置合理的热池空间保留和单轮预算。
3. 保存并启用只评估策略，让 daemon 启动采样。在业务挂载上进行有代表性的重复读取，再预览。样本必须覆盖所有配置客户端并处于有效期。阈值比较采用各客户端衰减分数的最大值。遇到样本缺失、过期、客户端不可用或衰减配置不一致时，先查采样状态。
4. 结果符合预期后切换到实际迁移。通过 **执行记录** 核对文件实际到达的池和 OST。升温的最短驻留时间约束文件在冷池的停留时间。也可在降温策略为热池设定最短驻留时间，为刚升温的文件留出复用窗口。[自动升温判断与复核](DESIGN.md#5-自动升温判断)

策略列表和当前详情会显示最近 24 小时已有证据的自动迁移往返。黄色表示检测到往返，红色表示至少有一个文件发生连续反复迁移。详情给出受影响文件数、关联策略及最近迁移记录。启用或编辑时的 **乒乓风险** 提示根据反向自动策略的目录范围估算。出现提示时检查两条策略的文件条件，以及各自的源池最短驻留时间。 [迁移告警](https://github.com/JayTsu-sh/robinhood-rs/pull/84)

## 4. 分层策略、修订与执行记录

### 4.1 策略的配置如何生效

一条分层策略定义同一 Lustre 文件系统上的一个迁移方向。创建反向升温时另建 `cold → hot` 策略，这样两边的候选范围、启动时机、运行预算和驻留时间可独立调整。

| 配置 | 作用与读法 |
| --- | --- |
| 目标与池对 | 目标保存为文件系统 ID。集群归属用于选择和展示，改名后仍指向同一文件系统。源池限定候选的当前布局，目标池指定要核验的落点。 |
| 目录范围、纳入和排除 | 范围约束全部硬链接，取消「包含子目录」后，仅纳入起始目录直接包含的文件。纳入与排除组可使用全部或任一条件，排除优先。纳入组留空时不再加属性限制。 |
| 冷热分层规则 | 从上往下取首条匹配。**迁移** 进入后续准入，**保留** 或没有匹配则不安排迁移。匹配模式为按条件，或显式匹配尚未被前面规则命中的候选。若前面的条件仍未确定，会保留未定结果供排查。 |
| 手动、定时和池使用率 | 手动由操作员请求。定时按间隔检查，可指定首次时间和时区；池使用率按间隔检查启动和停止水位。**运行一次** 代表该轮来源是手动，采用当时保存的规则和预算。 |
| 启用状态与执行模式 | 已启用允许手动及配置的自动运行。停用阻止后续派发；已开始的文件操作仍可能完成。只评估和实际迁移是独立的执行模式，新建向导默认保存为启用、只评估。 |
| 迁移时间窗口 | 按 IANA 时区解释开始与结束时刻，开始晚于结束表示跨午夜。窗口约束迁移准入和布局交换；到达窗口外时，即使文件已经选出也可能暂缓。 |
| 单轮预算 | 文件数、尝试次数（含初次）、候选文件逻辑字节数上限及执行时长。执行时长从评估完成起算，暂停时长不计入。预算限制本轮安排的工作，预览仍显示评估所得候选总量。 |
| 单文件限额和调度顺序 | 单文件大小上限、每文件重试上限、源池最短驻留、目标池最低剩余比例、文件系统并发、带宽上限。可按 FID、访问或修改时间、文件大小排序后处理。 |
| 失败率暂停 | 当本轮已记录的失败达到最少失败数，且失败在成功与失败之中的比例达到阈值时，停止继续派发并暂停本轮。恢复后按恢复点之后的结果继续计算。 |

策略页的近 24 小时完成对象是全局统计。要检查某条策略的实际运行，从该列表行点 **执行记录**。超出向导可表达范围的 API 策略仍可查看历史定义；编辑时使用策略 API。 [向导配置](../web/src/components/PolicyWizardFields.tsx) · [策略文档生成](../web/src/domain/tieringPolicy.ts)

### 4.2 修订固定配置，运行固定修订

| 标识 | 指向的内容 |
| --- | --- |
| 策略 ID（`policyIdExact`） | 同一策略的稳定编号。修改名称、规则、执行模式或启停仍沿用此 ID。 |
| 修订号（`revisionExact`） | 此策略的一份已保存定义。新建从修订 1 开始，成功保存编辑或启停动作创建下一修订。只预览及运行一次不会递增修订。历史修订可用于追溯，编辑入口针对当前策略。 |
| 运行 ID（`idExact`） | 一次已入队的评估或执行。入队固定策略 ID 与修订。执行记录显示保存于该修订中的名称和模式，策略后来改名也可用旧名称查询该次运行。 |
| 文件操作 ID（操作记录的 `idExact`） | 本轮对某个 FID 的一条持久记录，可随处理和对账更新状态。同一策略的不同运行可以对同一 FID 分别记录结果。定位文件同时使用文件系统 ID 与 FID。 |

在分层策略列表点击名称查看 **策略概览**，标题区显示当前修订。当前概览显示下次调度、当前或最近运行，以及按策略 ID 汇总的历次运行数、已完成文件数、失败数、完成逻辑大小。用 **查看历史修订** 选择更早版本。当详情来自历史运行链接时，抽屉显示该运行所用的修订，可点 **查看当前修订** 返回。旧修订记录保存时的配置及绑定的 Selector 修订。策略删除后，可按原策略 ID 与修订号直接通过 API 读取已保存的修订。需要追溯某轮执行时，在删除前下载报告。 [策略详情](../web/src/components/PolicyDetailDrawer.tsx) · [历史修订接口](../README.md#policy-resources)

例如，策略 #12 的修订 1 为「只评估」，点 **运行一次** 产生运行 #53，记录匹配数量。将策略改成实际迁移并保存后产生修订 2，下一次运行 #54 固定修订 2。查 #53 时仍会看到修订 1 和只评估结果；查 #54 时，按文件查看是否迁移到目标池。若活动运行所用的修订被停用或换版，后续派发会停止，已开始或待确认的操作仍按原记录完成或对账。

| 操作 | 对修订和执行记录的影响 |
| --- | --- |
| 向导里的预览 / `POST /api/policies/preview` | 对当前草稿查询候选。没有新修订或运行 ID。 |
| 已保存策略的预览 / `POST /api/policies/{id}/preview` | 读取当前修订，立即返回索引评估结果。没有新运行。 |
| 保存为只评估并点击 **运行一次** | 入队并返回运行 ID，完成时状态为 `previewed`，可查评估记录。 |
| 保存为实际迁移并触发 | 经调度或手动请求创建运行，随后按准入检查逐文件记录。 |
| 停用、修改或删除 | 停用和修改生成新修订；删除退出当前列表并解除策略关联。活动运行或待确认文件操作会阻止删除。删除成功后，运行、文件操作及暂停、恢复、取消记录会一并清除，保存过的策略修订可通过 API 查询。 |

API 可用 `GET /api/policies/{id}/revisions/{revision}` 取修订元数据，或在路径尾加 `/definition` 获取保存的策略定义。客户端写入时可发送形如 `If-Match: "2"` 的修订条件，收到 409 时先查看最新修订和冲突原因。 [策略接口](../crates/rbh-api/src/handlers.rs) · [#77](https://github.com/JayTsu-sh/robinhood-rs/pull/77)

### 4.3 执行记录列表与总览

从 **数据分层 → 执行记录** 查看全局运行，从策略行的 **执行记录** 查看该策略的运行。可按策略 ID、执行时的策略名称、运行 ID 查询，并用表头筛选运行状态或执行模式。列表从新到旧排列；顶部的处理中、已暂停、已结束、有异常是全局运行统计。「有失败、跳过或待确认」按含至少一个对应文件结果的运行计数，与当前列表筛选是两种口径。点击运行 ID 打开抽屉。 [列表与统计](../web/src/pages/Runs.tsx) · [运行查询](../crates/rbh-api/src/run_history.rs)

| 列表或总览信息 | 如何理解 |
| --- | --- |
| 执行时的策略 | 运行固定的策略名称、ID 和修订。点击详情页顶部的修订链接可核对当时的池对和规则。 |
| 触发 / 模式 | `triggerSource` 为 `manual` 或 `scheduled`；`activationMode` 为 `preview` 或 `enforced`。运行信息还可能显示一次性或持续运行的 `policyMode`，它描述策略生命周期。一次手动触发可以来自持续运行策略。 |
| 运行原因（`reason`） | 是运行或派发层面的解释，例如未达源池高水位、达到低水位、达到预算、窗口关闭、失败率暂停或等待布局对账。文件各自的原因在逐文件明细。 |
| 已排队（`createdAt`） | 运行写入队列的时间。 |
| 评估完成（`startedAt`） | 首次候选求值完成的时间。留空时运行尚未完成评估，或在评估前暂缓、取消。 |
| 运行结束（`finishedAt`） | 运行到达调度终态的时间。若还有待确认的文件结果，文件的最后核实可能发生在该时间之后。 |
| 评估结果（`candidateCount`、`estimatedBytesExact`） | 初始评估的匹配 FID 数和逻辑字节数，计算时尚未应用单轮派发预算。空值表示尚无评估结果；0 表示已评估且无匹配。目录范围初评另列范围外、排除子树和证据不全的数量。 |
| 文件结果（`operationResults`） | `matchedCount` 是记录条数，`byState` 是按状态统计，`pendingCount` 含处理中、Lustre 已接收和结果待确认。派发会基于更新后的目录状态重选文件，也会记录部分不通过检查的文件。文件结果数可能少于或多于初评候选数。热度初评或分页评估的暂缓数可在 API 的 `heatDeferredByReason` 查看（存在时）。 |
| 已迁移文件总大小（`completedLogicalBytes`） | 只累加已确认完成文件的逻辑字节数。容量单位经格式化，悬停或聚焦可查精确字节。稀疏文件、条带布局与回收时机都会影响物理空间。 |
| 时间线与每分钟平均完成速度 | 显示排队、评估完成、暂停/恢复/取消与结束事件。耗时是评估完成至结束的墙钟跨度。图表把该分钟确认完成的逻辑文件大小除以 60 秒和 MiB 单位，最多取最近 30 个有完成记录的分钟桶。迁移的实时 I/O 速率需要从客户端或存储监控查看。 |

例如，初评 100 个文件，逐文件明细有 8 个已迁移、2 个失败和 2 个本轮跳过。失败数为 2，应从运行原因检查是否达到预算，再分别查看失败与跳过的文件原因。初评与派发时的文件集合可能不同，仅凭这两个数字无法计算剩余符合条件的文件数。 [执行总览](../web/src/components/RunOverview.tsx) · [运行时间线](../web/src/components/RunTelemetry.tsx)

### 4.4 运行状态与控制

| 运行状态 | 含义 |
| --- | --- |
| `queued` 排队中 | 已有运行 ID，等待 worker 评估或继续。 |
| `running` 正在处理文件 | 可处于复核、派发、等待并发槽或确认结果阶段。页面按运行原因显示具体阶段。 |
| `paused` 已暂停 | 受操作员或失败率条件触发。当前修订仍有效时，「恢复」继续剩余处理或重新排队。 |
| `previewed` 评估完成 | 保存的只评估策略完成本轮索引评估。 |
| `finished` 本轮已结束 | 本轮新工作派发结束。结合预算或水位原因、`hasPendingOperations` 和逐文件状态判断进度。 |
| `deferred` 已暂缓 | 运行条件不满足，例如源池使用率不够、挂载不符或不在窗口。检查运行原因后再安排。 |
| `cancelled` 已取消 | 操作员取消或策略修订不再有效，调度停止后续派发。 |

在 **执行总览** 使用 **暂停**、**恢复** 或 **取消本轮**。它们针对这条运行。策略启用状态在分层策略页管理。已开始的操作可能继续完成；取消也不会逆向迁移已确认落到目标池的文件。活动或还有待确认文件的运行详情可以自动刷新。 [运行控制](../web/src/components/RunControls.tsx) · [状态映射](../web/src/components/ExecutionStatus.tsx)

### 4.5 逐文件明细和异常明细

**逐文件明细** 可按处理结果、完整 FID、记录路径子串和原因子串过滤。路径过滤仅匹配该次操作已保存的路径。找不到路径时可改用完整 FID 查询。「查看文件结果」打开单文件证据。**异常明细** 固定在失败、跳过和待确认三类，并显示原因汇总。目录范围初评是单独的汇总；它可能包含没有生成操作记录的文件。 [明细界面](../web/src/components/RunOperations.tsx)

| 文件状态 | 含义与排查 |
| --- | --- |
| `submitting` 处理中 | 已有预留或正在尝试操作，继续观察。 |
| `submitted` Lustre 已接收 | 主要用于原生 HSM，Lustre 已受理请求，仍需检查实时状态。 |
| `unknown` 结果待确认 | 可能遇到超时、实时布局或目录索引更新待定。查看最后检查时间及原 FID 的布局，等待对账。 |
| `completed` 已迁移 / 已完成 | 池迁移已核实原 FID 的目标布局；原生 HSM 已核实与预期相符的状态。 |
| `failed` 失败 | 操作记录有确定失败，查原因、尝试次数和 daemon 日志。 |
| `deferred` 本轮跳过 | 实时前置条件未满足或对账发现无需标记为完成。检查源池、索引版本、访问时间、目录链接、目标池容量、有效热度和窗口等原因。 |

| 单文件字段 | 如何理解 |
| --- | --- |
| 文件系统、FID、检查时记录的路径 | FID 是按文件系统理解的稳定身份。路径可能是多个硬链接的检查快照，也可能为空。采用目录范围的池迁移最多保存 32 条相对注册根的路径。需要当前路径时按 FID 向 Lustre 核实。 |
| 处理方式、原因、技术详情 | 处理方式标识池迁移或 HSM 归档、释放、恢复。原因可能以可读文案显示，技术详情和报告保留原始原因。 |
| 文件大小、重试次数 | `sizeExact` 为记录的逻辑大小。重试次数为 `max(attemptCount − 1, 0)`，尝试数未知时显示「—」。 |
| 曾尝试提交、Lustre 接收时间 | 原生 HSM 界面展示 `attempted` 和 `acceptedAt`，用来辨别有无提交尝试及何时被受理。完成仍需核实。 |
| 处理结束时间、最后检查时间 | 操作的 `finishedAt` 记录结果落入终态的时间；`lastCheckedAt` 是最近结果或对账检查时间。待确认时处理结束时间可以为空。前置检查直接记录的早期跳过，两项时间都可能为空。 |
| 计划源池／目标池、条带数与条带大小 | `migrationPlan` 记录此次计划的池对与目标布局几何，用来核对执行意图。 |
| 核实时所在池、实际 OST 索引和确认时间 | `completionEvidence` 来源为 `lustre_layout` 时，给出实际池、OST、条带和观测时间。池迁移应以这份证据核对落点。HSM 操作显示对应的接受和完成证据。 |

出现 `source_pool_changed`、`source_access_time_changed` 或 `indexed_link_paths_changed` 时，核对实时池、访问时间或硬链接与索引，并按原因等待索引更新或重评。遇到 `target_pool_free_space_below_minimum` 或 `target_pool_has_insufficient_osts`，检查目标池剩余容量和条带数。遇到 `migration_deadline_pending` 或 `catalog_layout_pending` 时，通过同一运行和 FID 的后续结果判断迁移是否完成。 [状态与原因](../web/src/components/RunResults.tsx) · [文件结果证据](../web/src/components/RunOperations.tsx)

### 4.6 报告与脚本查询

在运行详情的 **报告** 页签查看 **运行报告**、**异常报告**、目录范围初评与本轮实际使用的策略 JSON。报告以一次数据库读快照生成，下载覆盖有效过滤条件下的全部匹配操作，包括列表未翻到的页。带着筛选下载时，先确认页面显示的报告范围。异常报告额外限制为 `failed`、`deferred` 和 `unknown`。运行仍在处理时，稍后再下载可取得更新后的快照。 [报告页](../web/src/components/RunDetailDrawer.tsx) · [报告格式](../crates/rbh-api/src/run_history.rs)

| 报告字段 | 内容 |
| --- | --- |
| `schemaVersion`、`reportType`、`generatedAt` | 报告格式版本、运行或异常报告类型、快照生成时间。 |
| `scope.coverage`、`scope.filters` | `all_matching_operations` 表示覆盖全部匹配操作。过滤器包含有效状态、原因、路径、FID 及是否限定异常。 |
| `run`、`policyRevision` | 运行元数据及固定策略修订。运行 ID、策略 ID、修订等带 `Exact` 的字段是十进制字符串，便于脚本无损处理。 |
| `operationResults` | 报告过滤范围内的操作数、待确认数、已完成逻辑字节数，以及状态和异常原因分布。 |
| `operations` | 一条记录对应一次运行中的一个文件。包含文件和运行身份、动作、状态、原因、时间、尝试情况和有记录时的目录与证据。 |

以下示例查询策略 #12 的历史、运行 #54 的异常及其完整异常报告。用实际编号和 API 地址替换示例。

```bash
api=http://127.0.0.1:8080
curl -fsS "$api/api/runs?policyId=12&limit=25"
curl -fsS "$api/api/runs/54"
curl -fsS "$api/api/runs/54/operations?exceptionsOnly=true"
curl -fsS "$api/api/runs/54/operations/summary?exceptionsOnly=true"
curl -fsS -o run-54-exceptions.json "$api/api/runs/54/reports/exceptions"
```

列表响应的 `nextCursor` 为空时已到最后一页。有下一页时，运行列表用 `beforeId`，逐文件列表用 `afterId`，并沿用原过滤条件。报告接口不使用列表游标或页大小。报告繁忙返回 503 时稍后重试；保存可解析的完整 JSON 后再交接。 [执行历史 REST](../README.md#policy-execution-history)

### 常见现象

| 现象 | 排查 |
| --- | --- |
| 健康接口正常，列表缺少文件或候选为零 | 健康接口检查服务存活。核对文件系统 ID、挂载、扫描结果、索引源池、筛选和规则；有目录范围时检查全部硬链接及路径证据。 |
| 访问时间规则与预期不同 | 核对执行器客户端可见的 atime、挂载选项和 ATIME 事件。实时 atime 变化会使本次处理暂缓。 |
| 合格文件未迁移 | 查运行原因、文件操作及窗口。源池高低水位、目标池剩余容量和 OST 数、文件布局或 HSM 状态、单轮预算、索引版本变化和业务并发都会影响派发。 |
| 热度预览暂缓 | 核对热度策略是否启用、是否配置采样、每个客户端最近采样时间、挂载隔离、衰减参数与时钟。可用 `?heatFid=<FID>` 查询单文件各客户端观测。 |
| 操作结果待确认 | 查运行详情、daemon 日志与该 FID 的实际布局或 HSM 状态。等待 daemon 对账后再安排下一次处理。 |
| 提交提示 401 或 409 | 401 检查 bearer 凭据、连接方式或受信网关。409 查当前策略修订、运行冲突或待确认操作，并用最新数据重试。 |
| 告警接口报迁移索引缺失 | 在按本版初始化的数据库上按 README 核对 `policy_operations` 的 `idx_policy_operations_migration_history`，检查列和顺序。[索引说明](../README.md#database-and-policy-configuration) |

## 5. 移除文件系统与其他功能

**卸载并移除** 面向应用管理挂载。先在弹窗查看关联策略和活动任务；仍引用该文件系统的策略即使已停用也会阻止移除。解除策略引用后，等扫描、运行和文件操作结束，再确认。移除最后一个成员时，其集群也退出列表。成功后删除应用登记、目录索引和资源快照。Lustre 上的文件与目录仍可从其他客户端访问。卸载动作本身保留已有执行历史。若为解除关联而先删除策略，该策略的执行历史会在删除策略时清除。遇到忙挂载或上次卸载结果待确认时，按页面提示检查并重试。部署配置接入的挂载由部署侧管理。[挂载运维](../packaging/README.md#daemon-managed-lustre-mounts)

| 需求 | 入口 |
| --- | --- |
| 查策略或预览保存版本 | `rbh policy-list`、`rbh policy-show <id>`。预览用 `rbh policy-run <id> --dry-run`，它调用 `POST /api/policies/{id}/preview`，无需策略写入令牌。省略 `--dry-run` 时，CLI 要求提供令牌文件并向运行接口提交请求。受信网关模式下，预览请求使用网关地址，运行可在控制台点 **运行一次**；daemon 的 TCP 回环监听只接受 GET 和 HEAD。 |
| API 创建、编辑和触发 | 向 `POST /api/policies` 提交 `hsm.storage.io/v1alpha3` 的 `Policy` JSON。创建分层策略要求当前集群归属，可用 `X-RBH-Cluster-ID` 检查。更新、启停、运行或删除时可发送形如 `If-Match: "3"` 的修订条件。[REST 与示例](../README.md#rest-endpoints) |
| Lustre 原生归档、释放、恢复 | 通过策略 API 配置 `lustre.hsm.archive`、`lustre.hsm.release`、`lustre.hsm.restore`，并准备站点的 Lustre HSM 环境。控制台的跨存储 HSM 卡片显示「暂未开放」。[原生 HSM API](../README.md#native-lustre-hsm) |
| JuiceFS 目录索引 | 将 JuiceFS 挂载配置为独立的 `juice_fs` 运行时，用 JuiceFS changelog agent 接入变更；由该运行时协调基线和续读。池迁移面向 Lustre。[JuiceFS Agent](../agents/juicefs-changelog-agent/README.md) |
| 监控和服务信号 | 查询 daemon 的 `/api/health`、`/api/metrics` 和日志。可导入项目提供的 Grafana 面板。配置文件改动后重启服务，`SIGHUP` 用于重新读取进程环境中的日志过滤配置。[监控](../README.md#metrics) · [信号](../README.md#signals) |
