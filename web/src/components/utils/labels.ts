/**
 * 中文操作文案：替换 LISA 里的 `component.button.*` 国际化 id。
 *
 * 保留 LISA 的「动作 + 对象」拼接口径（中文不加空格），未识别的 actionType
 * 由调用方传 fallback 兜底，避免把英文 key 直接显示到界面上。
 */
const ACTION_LABELS: Record<string, string> = {
  add: '新增',
  create: '创建',
  new: '新建',
  edit: '编辑',
  update: '更新',
  change: '变更',
  delete: '删除',
  remove: '移除',
  ok: '确定',
  confirm: '确认',
  cancel: '取消',
  close: '关闭',
  refresh: '刷新',
  search: '搜索',
  query: '查询',
  reset: '重置',
  submit: '提交',
  retry: '重试',
};

export function actionLabel(actionType?: string, fallback = '确定'): string {
  if (actionType && ACTION_LABELS[actionType]) {
    return ACTION_LABELS[actionType];
  }
  return fallback;
}

/** 标题口径：`动作 + 对象`，例如 actionType=delete、subject=策略 → 删除策略。 */
export function actionTitle(
  actionType?: string,
  subject?: string,
  fallbackAction = '编辑',
): string {
  return `${actionLabel(actionType, fallbackAction)}${subject ?? ''}`;
}
