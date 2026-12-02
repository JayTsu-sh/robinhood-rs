# 移除 ActionContract 接口与策略响应中的 resourceBindings

策略层不再向调用方暴露只读 `ActionContract` REST 接口（`/api/action-contracts*`），也不再在策略详情（`PolicyRevision`）或预览结果（`PreviewResult`）的 API 响应中返回 `resourceBindings`。

- `hsm.storage.io/v1alpha3` REST 资源模型仅保留 `Policy` 与 `Selector`。
- `bind_policy` 仅记录 `Selector` 修订绑定；数据库表 `policy_revisions.resource_bindings` 列予以保留，仅用于后端内部在编译历史修订与删除 `Selector` 时做版本锁定和引用保护（不升级 schema 版本，历史行中的旧 `ActionContract` 绑定在反序列化时安全忽略）。
- 此决定更新并部分替代 [ADR 0002](0002-policy-resource-api.md) 与 [ADR 0005](0005-remove-policy-governance-and-approval.md)。
