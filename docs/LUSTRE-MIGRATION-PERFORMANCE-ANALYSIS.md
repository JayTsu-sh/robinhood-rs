# Lustre 池迁移、扫描性能与 QoS 分析

基线为 robinhood-rs `c85daf63488ee0b1cf01c334b3ec8f01c27404d1`。参考实现为 data-mover-rs [`aacecf5`](https://github.com/JayTsu-sh/data-mover-rs/tree/aacecf55163493d5e5b39764aacabef48865a067)。本文依据源码和参考项目的实验记录，性能假设需要在目标 Lustre 环境验证。

**建议在 robinhood-rs 内改进。** 目录扫描优先减少重复的父目录元数据查询和逐条异步调度。池迁移先量出真实拷贝、同步及持锁耗时，再比较单缓冲与有界流水线。QoS 优先解决跨文件共享带宽与扫描对 MDT 的压力，通过同一文件系统内的实测决定是否扩展配置。

## 当前执行链路

```mermaid
flowchart LR
    Scan["目录枚举、POSIX stat、Lustre FID 和布局"] --> Catalog["MariaDB 目录"]
    Log["Lustre changelog"] --> Catalog
    Catalog --> Candidate["策略评估与候选分页"]
    Candidate --> Admission["实时准入与迁移记录"]
    Admission --> Copy["源 FID group lock → 稀疏拷贝 → sync_all"]
    Copy --> Swap["数据版本检查与布局交换"]
    Swap --> Verify["重新打开原 FID 核对布局"]
    Verify --> Catalog
```

1. **建库与补扫。** Daemon 基线扫描和 REST 补扫都通过 `FsScanner`。POSIX walker 并行枚举目录，逐条取得 POSIX 属性和父 inode，Lustre worker 再查询自身 FID、父 FID 和普通文件布局。结果经有界 channel 输出，基线和 REST 各以 100 条为一批提交。DB 批次使用单个事务，事务内仍逐个处理文件、布局和命名空间边。Lustre changelog 的 `LYOUT` 也能更新布局。 [POSIX walk](../crates/rbh-fs-scan/src/posix.rs#L50) · [Lustre enrichment](../crates/rbh-fs-scan/src/entry.rs#L17) · [基线写入](../crates/rbh-daemon/src/lib.rs#L748) · [REST 扫描](../crates/rbh-api/src/handlers.rs#L1032) · [目录事务](../crates/rbh-entry-store/src/store.rs#L1211) · [LYOUT](../README.md#configuration)
2. **选候选与实时准入。** `lustre.pool_migrate` 从 `scoped_entries` 按游标分页，每页最多 64 条。目录范围规则还要从命名空间边递归构造路径，热度规则会读采样快照。Dry-run 记录候选数和估计字节。实际迁移按 FID 核对在线状态、文件版本、原布局、按需核对 atime 与硬链接范围，再检查预算、窗口、目标池余量和在途数，持久化 `submitting` 操作及迁移计划。额度不足时可回到同一页，按已有操作跳过已记录的 FID。 [候选分页](../crates/rbh-policy/src/store/policy_execution.rs#L594) · [目录范围查询](../crates/rbh-policy/src/policy/namespace_filters.rs#L84) · [Dry-run](../crates/rbh-policy/src/store/policy_execution.rs#L473) · [准入](../crates/rbh-policy/src/store/policy_execution/migration.rs#L79) · [持久化](../crates/rbh-policy/src/store/policy_execution.rs#L929)
3. **拷贝与提交。** 在 blocking worker 中固定挂载，打开原 FID 并持有 Lustre group lock。通过 `llapi_create_volatile_param` 在源 MDT 创建按目标 pool 和条带设置分配数据的临时文件。`copy_sparse` 用 `SEEK_DATA/SEEK_HOLE` 遍历数据 extent。基线用 1 MiB buffer 串行执行定位读和定位写，并设置最终逻辑长度。随后设置时间戳、`sync_all`、校验目标布局、复核源文件条件和窗口，再以 Lustre data version 保护布局交换。 [拷贝与交换](../crates/lustre-api/src/migration.rs#L223) · [临时文件](../crates/lustre-api/src/migration.rs#L511) · [稀疏拷贝](../crates/lustre-api/src/migration/copy.rs#L16)
4. **结果与恢复。** 交换后重新打开原 FID，确认目标 pool、条带及 OST，再发布目录布局。超时或交换结果不明时保留待确认的操作，通过实际布局裁定。原 FID、原路径和硬链接是同文件系统池迁移的承诺。原生 HSM Archive/Restore 有独立的请求和完成路径。 [布局验证](../crates/lustre-api/src/migration.rs#L356) · [执行结果](../crates/rbh-policy/src/store/policy_execution/migration.rs#L409) · [恢复](../crates/rbh-policy/src/store/policy_execution/migration.rs#L604) · [池迁移 ADR](adr/0001-lustre-online-pool-tiering.md) · [原生 HSM](../crates/rbh-policy/src/policy/execution.rs#L308)

## 性能改动的落点

| 阶段 | 源码显示的成本 | 建议的第一个实验 |
| --- | --- | --- |
| 目录枚举与属性获取 | 普通条目逐个触发 blocking stat，子项重复 stat 父目录，Lustre enrichment 逐条查父 FID 并单独调度 blocking task。目录工作队列本身无界。 | 在 `rbh-fs-scan` 按目录小页批量枚举和 enrich，随已打开或已验证的父目录携带 inode/FID。分别限制目录、元数据 worker 与积压页，在宽目录和深目录验证内存与无死锁。 |
| 扫描写库 | 批次主要合并事务，内部写仍逐条等待。 | 分开量扫描产出与入库延迟。若写库受限，先比较批次大小和 DB 往返，再考虑集合式写入。保留文件、命名空间边与 OST 索引的一致性及布局观测的新旧判断。 |
| 策略候选与准入 | 路径规则的递归 CTE、按候选重复查询、实时预检和容量检查都可能影响 worker 填充速度。`maxConcurrency=1` 时迁移在本轮派发中同步等待。 | 分别量目录策略和全局策略的 SQL 执行计划、每千条候选的 DB 往返和预检延迟。若候选供给不足，优先批量读取本页已有操作，再评估缩小递归输入或有界预检并行。 |
| 单文件拷贝与完成 | 顺序处理每个 extent 和块，之后还有同步及布局交换。执行期间也持有 DB 事务；只增加数据并行可能放大锁与 DB 压力。 | 保留 1 MiB 串行路径作基线。同等落盘语义下先比较 1/2/4 MiB 和多文件并发，确认大文件受拷贝限制后，再试每文件小窗口的读写重叠。 |

源码定位 [扫描调度](../crates/rbh-fs-scan/src/posix.rs#L93) · [逐条 enrich](../crates/rbh-fs-scan/src/walker.rs#L82) · [写库](../crates/rbh-entry-store/src/store.rs#L2081) · [逐候选操作查询](../crates/rbh-policy/src/store/policy_execution.rs#L695) · [预检和派发](../crates/rbh-policy/src/store/policy_execution/migration.rs#L98) · [执行事务](../crates/rbh-policy/src/store/policy_execution/migration.rs#L326)

### 可以借鉴的实现

- **遍历分页与反压。** data-mover 的 Local listing 在一个 blocking call 内读并描述一页，保留目录迭代器，下游接受后再推进。其遍历另有在途资源计数和按需读取附加元数据的设计。可以借鉴分页、反压和记账，在 robinhood 自己的 walker 中保留字节文件名、FID、父子边、忽略规则和并发 rename 下的观测语义。参考项目的通用 Local 路径会将非 UTF-8 名称报告为失败，直接作为目录来源会改变现有扫描能力。 [Local listing](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/backend-local/src/backend/namespace/listing.rs#L117-L141) · [文件名和元数据](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/backend-local/src/backend/namespace/listing.rs#L238-L269) · [资源计数](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/traversal/src/traversal/storage/controlled/resources.rs#L39-L103)
- **按偏移搬运与独立窗口。** data-mover 的 Local 使用定位读和在途预算，通用拷贝用四块有界 channel 串起独立读写阶段，后端停写时向源端传播反压。robinhood 可以在现有 FD 上搬运带 offset 的 extent 块，限制全部 job 的在途字节和每文件窗口，确保退出前所有在途 I/O 已收束。保留空洞、尾部逻辑长度与落盘顺序。短读短写只处理未完成区间，首个不可恢复错误终止本次拷贝。通用引擎的路径发布和断点恢复建立在另一套提交协议上。 [Local 定位读](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/backend-local/src/backend/source.rs#L466-L536) · [传输窗口](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/README.md#transfer-concurrency) · [payload 执行](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/transfer/src/transfer/engine/payload.rs#L14-L86)
- **验证成本拆开量。** 上游 Local 性能分析把复制、长度处理和同步拆开，并用多轮同条件对照定位开销。robinhood 可据此分开量 extent 定位、读写、`set_len`、`sync_all`、swap 及重新打开 FID。尾部空洞仍需显式保留，任何省略长度设置的候选都要先验证 dense 和 sparse 的等价性。上游 Local/XFS、ext4 和协议矩阵的数字只适用于各自测量环境。 [Local 性能分析](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/docs/research/local-copy-performance-regression.md) · [长度设置对照](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/docs/research/local-copy-optimization-options.md)

## QoS 与流控

现有 `maxMibPerSecond` 按有效并发数静态平分给每文件，每文件以已计划复制的数据 extent 字节和 elapsed time 节流。比如策略设为 400 MiB/s，有效并发为 4，仅剩一个文件时仍约束在 100 MiB/s。由于按本文件开始时间计算进度，慢 I/O 后可能连续发出后续块。这套机制加上 `maxConcurrency`、运行预算和目标池水位，仍缺少跨文件共享配额、瞬时发放节奏和源读请求上限。降低速率也会延长已经持有的 group lock，且阻塞系统调用可能超过异步等待的截止时间。 [当前换算](../crates/rbh-policy/src/store/policy_execution/migration.rs#L204) · [节流循环](../crates/lustre-api/src/migration/copy.rs#L16) · [事务、截止时间及实际阻塞任务](../crates/rbh-policy/src/store/policy_execution/migration.rs#L346)

data-mover 的 `SourceQosGroup` 共享配额，每次传输独立统计。实现用软额度控制持续平均，用不积攒硬额度的发放时间约束峰值，发放以实际时间为准，等待支持取消。允许一次读多少字节与一秒允许多少次读是两个独立约束。上游 Local 在分块准入时计一次请求，实际读函数遇到短读可能继续发 syscall。若 robinhood 的配置承诺限制每个 `pread`，则须在每次实际调用前取许可，覆盖短读补读和重试。 [共享组与统计](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/storage-core/src/runtime/qos.rs#L111-L158) · [调度与取消](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/storage-core/src/runtime/qos.rs#L264-L338) · [短读处理](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/crates/backend-local/src/backend/source.rs#L613-L631)

建议按三类资源设计，各自有可观测的计量点。

| 资源 | 首版控制点 | 契约 |
| --- | --- | --- |
| 搬迁数据 | 在 extent 读之前从共享额度取得许可，复用 daemon 内同一文件系统的组，再按需叠加策略额度。 | 一份源数据的读取只计一次，源端实际重读继续占额度，空洞不占 payload 配额。统计逻辑大小、实际读写字节、已确认迁移字节和限流等待。 |
| 扫描元数据 | 在目录页、stat、FID 与布局查询处独立限制在途量，按业务 p99 决定是否加入元数据操作速率。 | 小文件与大目录同样可限压。应用操作计数与 Lustre MDT 实际 RPC 分开观测，后台扫描和在线准入可设不同优先级。 |
| 在途资源 | 文件级并发、每文件读写窗口、全局在途字节各自设界，派发前检查窗口、预计复制时间和目标池容量。 | 低速和长文件组合优先在拿 group lock 前延期。持锁后等待许可要受 deadline 和取消约束，swap gate 仍作最终检查。 |

第一版可以只开放共享严格带宽上限，并给按文件轮转的发放方式做多文件测试。共享额度是 daemon 内的控制，覆盖多个迁移 daemon 的同一物理文件系统需要统一出流或协调配额。应用层读字节和 `pread` 数也不能直接对应 OST 网络吞吐与 RPC 数，保护目标池写压力时应由写窗口或单独的写侧额度表达。已有 `maxMibPerSecond` 和历史 `MigrationPlan` 先沿用当前解释，共享语义显式启用，避免策略升级后单活跃文件的瞬时速率意外升高。软/硬峰值、读 IOPS 和更强隔离可以根据观测逐项增加。

## 验证顺序

1. **建立基线。** 在隔离的 Lustre 热池和冷池跑小文件密集、宽/深目录、大文件、稀疏文件和混合负载。记录建库 entries/s、写库批次耗时、候选每页耗时、已确认 MiB/s、group lock 持有 p95/p99、CPU、RSS、业务 I/O p99、changelog 延迟及客户端 MDT/OST 计数。比较源/目标池与条带设置相同、落盘语义相同的无流控和限流结果。
2. **各改一处。** 扫描先做父目录上下文复用与小页处理。拷贝先试块大小和文件并发。共享 QoS 先对比单活跃和多活跃文件，验证总额度、无饥饿、不积攒峰值，以及接近 deadline 时的准入与退出。若拷贝受限，再独立比较小窗口流水线。
3. **用业务延迟和正确性验收。** 对比扫描输出的原始名称、FID、命名空间边和目录布局。拷贝覆盖尾部空洞、短读短写、并发 rename/写入、窗口关闭、错误与进程中断恢复。核对内容、逻辑大小、稀疏性、原 FID、硬链接、原路径可访问性及目标布局。通过已确认吞吐、业务 p99 和在途资源共同判断收益。 [现有 Lustre 验收入口](../tests/README.md#scoped-pool-migration) · [参考项目 QoS 验收口径](https://github.com/JayTsu-sh/data-mover-rs/blob/aacecf55163493d5e5b39764aacabef48865a067/docs/reports/qos98-cross-backends-20261030/REPORT.md#复制和计时口径)

## 分页扫描与目录身份

POSIX walker 每页查询最多 32 个子项，元数据读取绑定到同一个目录描述符。父目录路径的设备号或 inode 在页末校验失败时，报告错误并丢弃该页。排队的下级目录携带父子设备号、inode 及 Lustre FID，打开时再次验证。Lustre 的 POSIX 元数据、FID 和普通文件布局在同一页内绑定到同一个对象。旧版客户端的 FID 查询回退到描述符对应的 Lustre 文件句柄。回归测试覆盖目录替换、原始文件名、mtime 过滤和窄输出队列。 [分页扫描及测试](../crates/rbh-fs-scan/src/posix.rs)

## Lustre 现场基线

测试使用 Lustre 2.17.0 客户端，隔离挂载和 `hot`、`cold` 池下的专用临时目录。两池测试目录的默认条带为 1 × 4 MiB。扫描使用 debug 构建和 4 个 worker，在同一份含宽目录、嵌套目录、硬链接、符号链接和非 UTF-8 名称的样本上，主分支基线（`4877ea0`）与描述符分页版各热身一次后交错运行 8 次。

| 真实 Lustre 扫描 | 条目 | 基线中位数 | 分页版中位数 | 耗时下降 |
| --- | ---: | ---: | ---: | ---: |
| POSIX walker | 2,069 | 166.57 ms | 44.38 ms | 73.4% |
| 含 Lustre FID 和布局补全 | 2,069 | 156.80 ms | 110.18 ms | 29.7% |

各轮零扫描错误，路径或 FID、父节点、文件名、大小和布局等观测摘要一致。POSIX 扫描中，宽目录及 8 个叶目录按路径名执行的 stat 调用从 2,059 次降到 66 次。故障注入使 FID 查询表现为 Lustre 2.12 的 `EBADF`，候选版通过同一数据集的条目数、错误数、FID 和布局摘要核对。本次耗时截至扫描器输出，MariaDB 写入、业务 I/O 延迟和 MDT RPC 尚待采样。

迁移调用生产的 `LustreApi::migrate_pool`，用预先读取过的源文件测复制、同步、布局交换和结果确认。每个常规场景运行 3 次，并逐文件确认 SHA-256、原 FID、硬链接及目标池。速率按单文件设置，模拟现有策略切分为每文件 16 MiB/s 后的执行。

| 热池到冷池 | 逻辑数据量 | 迁移中位数 |
| --- | ---: | ---: |
| 单文件，无限速 | 64 MiB | 1.176 s |
| 两文件并发，无限速 | 2 × 32 MiB | 1.188 s |
| 单文件，16 MiB/s | 64 MiB | 4.180 s |
| 两文件并发，各 16 MiB/s | 2 × 32 MiB | 2.178 s |

256 MiB 稀疏文件含 3 个各 1 MiB 的数据区间，迁移用时 0.217 s，目标保留稀疏性和尾部逻辑空洞。冷池到热池的 64 MiB 样本用时 1.261 s。另一次 64 MiB、16 MiB/s 的受控跟踪中，group lock 从获取成功到解锁约 4.13 s，其中 `fsync` 约 62 ms。这组结果支持将 QoS 的共享额度和持锁等待作为下一轮实验重点。 [迁移拷贝及提交路径](../crates/lustre-api/src/migration.rs#L253)

### 拷贝块大小

用单独的实验构建调整 buffer，保持 extent 遍历、`sync_all`、布局交换和验证语义一致。64 MiB 稠密文件在同一源池和目标池间迁移，每种块大小进行 6 次，三种大小轮换顺序。下表的持锁时间和调用次数来自每种块大小额外的一次系统调用跟踪。

| 拷贝块 | 迁移中位数 | 迁移范围 | 定位读和定位写 | 单次跟踪持锁 |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 1.179 s | 1.092–1.319 s | 各 64 次 | 1.250 s |
| 2 MiB | 1.692 s | 1.524–1.825 s | 各 32 次 | 1.510 s |
| 4 MiB | 1.455 s | 1.402–1.504 s | 各 16 次 | 1.344 s |

本轮保留 1 MiB 默认块。较大的块减少了系统调用次数，同一环境下的迁移耗时增加。两文件并发的未限速吞吐与单文件相近。下一轮优先用 1 MiB 路径做共享严格带宽原型，对比单活跃和多活跃文件的总吞吐、持锁时长及业务 I/O p99，再决定读写流水线的试验优先级。

首次扫描构建误用了缓存产物，扫描表格使用重新编译并检查符号及调用计数后的重跑数据。首次矩阵有一次样本写入返回 `EFAULT`，客户端记录了 OSC 写请求失败。复测矩阵和块大小对照均完成全部正式样本。首次带 FD 路径解析的 `strace -yy` 在布局交换后的 `lov_layout_wait` 中挂起，复测使用数字 FD 并正常退出。现场样本均已清理。原跟踪的隔离挂载已从命名空间卸载，跟踪器及其被跟踪进程仍滞留在本机内核中。

## 单文件流水线与内核拷贝

在同一套 Lustre 实验环境里，双缓冲读写流水线把 64 MiB 稠密文件迁移中位数从 1.183 s 降到 1.142 s，128 MiB 样本从 1.919 s 降到 1.857 s。分别测量 6 轮和 3 轮，改善幅度接近样本波动。生产文件内拷贝继续使用单执行线程，按 1 MiB 切分数据区间。

| 拷贝方式 | 64 MiB 稠密文件迁移中位数 | 256 MiB 稀疏文件迁移中位数 |
| --- | ---: | ---: |
| 缓冲定位读写 | 1.157 s（5 次） | 0.243 s（6 次） |
| `copy_file_range` | 1.148 s（6 次） | 2.541 s（6 次） |
| `splice` | 1.118 s（6 次） | 0.249 s（6 次） |

稀疏文件包含 3 MiB 实际数据，三种路径均保留了原有分配量。稠密对照的一次缓冲样本因现场写入返回 `EFAULT` 从成功样本中剔除。重复稀疏样本的 `copy_file_range` 耗时主要落在拷贝阶段，生产实现选用 `splice`，用内核管道搬运数据区间。管道或操作不可用时继续使用定位读写。拷贝按最多 1 MiB 授予带宽，回退前为管道中已读但未写的字节补计流量。目标文件已写到逻辑末尾时省去一次长度设置。尾部空洞仍显式保留。 [拷贝实现](../crates/lustre-api/src/migration/copy.rs) · [Linux splice](https://man7.org/linux/man-pages/man2/splice.2.html)

内核拷贝构建在现场完成稠密、稀疏及 16 MiB/s 限速迁移。稠密样本观察到 20 次 `splice`、零次 `pwrite64` 和一次 `fsync`。稀疏样本保留原分配块数，并执行一次 `ftruncate`。故障注入使首块读入 256 KiB、写出 128 KiB 后返回 `EOPNOTSUPP`，回退从目标已写偏移继续并通过 SHA-256。提前 EOF 和 `EIO` 样本均保留原池。成功样本均核对 SHA-256、FID、硬链接、atime 及目标池。现场专用目录已清理。

扫描代码将已经分配的子项路径移入输出条目，在应用 mtime 过滤后再构建条目，忽略规则共用一次文件名解释。这些改动减少进程内分配和复制。现有扫描测试覆盖非 UTF-8 名称、硬链接、父 inode 和窄输出队列。 [POSIX 扫描实现](../crates/rbh-fs-scan/src/posix.rs#L105)

## 复制中断与重启恢复

在同一 Lustre 测试挂载上运行独立 daemon 和 MariaDB，经 REST 扫描测试目录、创建策略并派发迁移。在 `splice` 和布局交换返回处注入故障。每次恢复都核对 SHA-256、原 FID、硬链接、文件大小及实际池，复制中断用例额外核对稀疏分配和尾部空洞。

| 中断点 | 观察到的行为 |
| --- | --- |
| 交换前的临时 `EIO` | 临时文件已写入后注入一次 `EIO`。设置 `retries: 1`，同一操作的第 2 次尝试从偏移 0 复制并完成。 |
| 复制中途 `SIGKILL` | 临时目标接收首批数据后终止 daemon。MariaDB 中保留 `submitting` 操作和租约。重启后按原 FID 确认文件仍在热池，旧操作转为 `deferred / swap_not_observed_in_source_pool`。从 REST 新发起运行后，从偏移 0 复制并迁入冷池。 |
| 交换成功后、结果持久化前 `SIGKILL` | 重启后按原 FID 看到目标布局，将原操作恢复为 `completed`，复制探针记录的重拷字节为 0。 |

进程存活时的自动重试受文件重试次数、运行提交预算及截止时间约束。进程重启后，待确认操作在租约到期后按实际布局对账。源池中的文件由新的策略运行重新复制，临时文件进度无持久化检查点。测试只终止本次启动的 daemon，现场目录和临时数据库已清理。 [交换前重试](../crates/rbh-policy/src/store/policy_execution/migration.rs#L360) · [租约与恢复查询](../crates/rbh-policy/src/store/policy_execution/migration.rs#L471) · [布局对账结果](../crates/rbh-policy/src/store/policy_execution/migration.rs#L640)
