# 移除 ActionContract 接口与策略响应中的 resourceBindings

策略层不再向调用方暴露只读 `ActionContract` REST 接口（`/api/action-contracts*`），也不再在策略详情（`PolicyRevision`）或预览结果（`PreviewResult`）的 API 响应中返回 `resourceBindings`。

- `hsm.storage.io/v1alpha3` REST 资源模型仅保留 `Policy` 与 `Selector`。
- `bind_policy` 仅记录 `Selector` 修订绑定；数据库表 `policy_revisions.resource_bindings` 列予以保留，用于编译历史修订时的版本锁定与删除 `Selector` 时的引用保护。
- 当策略修订绑定了 `Selector` 时，`PolicyRevision` 通过只读 `selectorBindings` 字段暴露固定的 `Selector` 修订供排查追溯；未绑定 `Selector` 时省略该字段，控制台不展示资源修订卡片。
- 此决定更新并部分替代 [ADR 0002](0002-policy-resource-api.md) 与 [ADR 0005](0005-remove-policy-governance-and-approval.md)。
