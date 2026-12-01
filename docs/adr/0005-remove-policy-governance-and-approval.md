# 移除策略治理资源与逐次运行审批

策略层不再通过独立治理资源或逐次人工审批门禁控制执行。移除 `ExecutionProfile`、`AuthorizationPolicy`、`ApprovalPolicy`、`SystemSafetyPolicy` 四类资源（含对应 REST 接口、JSON schema、资源绑定与 `policy_breakers` 熔断器），同时移除策略的 `requireOperatorApproval` 字段及运行的 `awaiting_approval` 状态与 `approve` 控制动作。

`hsm.storage.io/v1alpha3` 仅保留 `Policy`、`Selector` 与只读 `ActionContract`。分层策略的「实际执行」直接依据策略自身的执行参数（单轮预算、准入窗口、单文件系统并发上限、错误率暂停）和 daemon 数据库连接池并发上限运行，不再依赖后台预建治理资源；HTTP 写接口鉴权继续由 `PolicyWriters` 承担。此决定更新并部分替代 [ADR 0002](0002-policy-resource-api.md)。
