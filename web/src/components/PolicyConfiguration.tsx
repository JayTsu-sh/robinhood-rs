import { DatabaseOutlined } from '@ant-design/icons';
import { EMPTY_TEXT } from '@/components/utils/symbols';
import { policyFilesystemLabel } from '@/services/resourceManagement';
import { Card, Descriptions, Empty, Flex, Typography } from 'antd';
import type { ReactNode } from 'react';
import {
  candidateOrders, comparisons, conditionFieldLabel, namespaceComparisons, quantityText, ruleMatchModes, steps,
  type ConditionContext, type ConditionGroup, type PolicySettings, type WizardValues,
} from '@/domain/tieringPolicy';
import { executionMode } from './ExecutionStatus';

function conditions(group: ConditionGroup, context: ConditionContext, empty: string) {
  if (!group.clauses.length) return empty;
  return group.clauses.map((clause) => {
    const op = clause.op === 'older_than' ? '超过' : clause.op === 'glob' ? namespaceComparisons.glob : comparisons[clause.op as keyof typeof comparisons];
    return clause.field ? `${conditionFieldLabel(clause.field, context)} ${op} ${quantityText(clause)}` : '未选择字段';
  }).join(group.join === 'all' ? ' AND ' : ' OR ');
}

type SectionId = (typeof steps)[number]['id'];

function sectionColumns(id: SectionId, grid: boolean) {
  if (!grid) return 1;
  if (id === 'execution') return { xs: 1, sm: 2, lg: 3 };
  if (id === 'filter' || id === 'trigger') return { xs: 1, md: 2 };
  return 1;
}

function itemSpan(id: SectionId, label: string, grid: boolean) {
  if (!grid) return 1;
  if (id === 'filter' && (label === '纳入条件' || label === '排除条件')) return 2;
  return 1;
}

export function PolicyMigrationDirection({ sourcePool, targetPool }: { sourcePool: string; targetPool: string }) {
  return <div className="rbh-policy-migration-direction">
    <div><span>源池</span><strong><DatabaseOutlined className="rbh-policy-pool-icon" aria-hidden="true" />{sourcePool || EMPTY_TEXT}</strong></div>
    <span className="rbh-policy-migration-arrow" aria-hidden="true">→</span>
    <div><span>目标池</span><strong><DatabaseOutlined className="rbh-policy-pool-icon" aria-hidden="true" />{targetPool || EMPTY_TEXT}</strong></div>
  </div>;
}

export function PolicyConfiguration({
  values, settings, confirmed = 5, omitBasics = false, layout = 'vertical', filesystemNames, basicItems,
}: {
  values: WizardValues; settings: PolicySettings; confirmed?: number; omitBasics?: boolean; layout?: 'vertical' | 'grid' | 'detail';
  filesystemNames?: Record<string, string>;
  basicItems?: { label: string; value: ReactNode }[];
}) {
  const { name, description, filesystem, sourcePool, targetPool } = values;
  const rootDirectory = values.scoped ? values.root : '未限定目录';
  const directoryOptions = [
    ['包含子目录', values.recursive === false ? '否' : '是'],
    // The backend matches excluded subtrees before the recursive flag, so a
    // non-empty list still explains preview results and must stay visible.
    ...(values.recursive === false && !values.excludedSubtrees.length ? [] : [['排除子目录', values.scoped ? values.excludedSubtrees.join('、') || '无' : EMPTY_TEXT]]),
  ];
  const fileConditions = [
    ['纳入条件', conditions(values.include, 'filter', '全部普通文件')],
    ['排除条件', conditions(values.exclude, 'filter', '无额外条件')],
  ];
  const sections = [
    [
      ['策略名称', name], ['描述', description || EMPTY_TEXT], ['文件系统', policyFilesystemLabel(filesystemNames, filesystem)],
      ['源池 → 目标池', `${sourcePool} → ${targetPool}`],
    ],
    [['起始目录', rootDirectory], ...directoryOptions, ...fileConditions],
    values.rules.map(({ name, decision, matchMode, condition }, i) => [
      `${i + 1}. ${name}`, `${decision === 'execute' ? '池迁移' : '保留'} · ${matchMode === 'remaining'
        ? ruleMatchModes.remaining : conditions(condition, 'rules', '待填写规则条件')}`,
    ]),
    [
      ['启动方式', values.trigger === 'manual' ? '仅手动触发' : values.trigger === 'pool_usage'
        ? `每 ${quantityText(values.interval)} 检查一次源池使用率` : `每 ${quantityText(values.interval)} 运行一次`],
      ...(values.trigger === 'pool_usage'
        ? [['源池使用率（启动 / 停止安排）', `${values.highWatermark}% / ${values.lowWatermark}%`]] : []),
      ...((values.trigger ?? 'periodic') === 'periodic' && values.firstTime ?
        [['首次运行时间', `${values.firstTime} (${values.firstTimezone})`]] : []),
      ['每天允许迁移的时间', values.windowEnabled ?
        `${values.start}–${values.end} (${values.timezone}${values.start > values.end ? '，跨午夜' : ''})` : '不限'],
    ],
    [
      ['每轮最多安排迁移的文件数', values.maxOperations], ['每轮最多迁移尝试次数', values.maxSubmitAttempts],
      ['每轮安排迁移的文件总大小上限', quantityText(values.maxLogicalBytes)], ['评估完成后最多执行多久', quantityText(values.maxDuration)],
      ['每个文件的大小上限', quantityText(values.maxFileBytes)],
      ...(values.minResidence.amount ? [['源池最短驻留时间', quantityText(values.minResidence)]] : []),
      ...(values.maxRate ? [['带宽上限', `${values.maxRate} MiB/s`]] : []),
      ...(values.minTargetFree ? [['目标池至少保留的空闲空间', `${values.minTargetFree}%`]] : []),
      ['优先处理哪些文件', candidateOrders[values.candidateOrder ?? 'fid']],
      ['每个文件最多重试次数', values.retries ?? '0'],
      ['同一文件系统最多同时迁移的文件数', values.maxConcurrency ?? '1'],
      ...(values.pauseErrorRate ? [['失败达到设定值时暂停', `${values.pauseErrorRate}% 且失败至少 ${values.pauseMinFailures} 次`]] : []),
      ['执行模式', executionMode(settings.mode, true)],
    ],
  ].map((items, index) => ({ step: steps[index], items })).slice(0, confirmed).slice(omitBasics ? 1 : 0);

  if (!sections.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无已确认配置" />;
  if (layout === 'detail') {
    const titles: Record<string, string> = { basics: '基本信息', filter: '文件筛选', rules: '冷热分层', trigger: '触发策略', execution: '执行参数' };
    type Field = { label: string; value: ReactNode };
    const renderFields = (fields: Field[], section: string) => <dl className="rbh-policy-config-fields">{fields.map(({ label, value }) => {
      const fieldClass = section === 'basics' && label === '描述' ? 'rbh-policy-config-description' : undefined;
      return <div key={label} className={fieldClass}>
        <dt>{section === 'basics' && label === '源池 → 目标池' ? '迁移方向' : label}</dt>
        <dd>{value}</dd>
      </div>;
    })}</dl>;
    const roundLabels = ['每轮最多安排迁移的文件数', '每轮最多迁移尝试次数', '每轮安排迁移的文件总大小上限', '评估完成后最多执行多久'];
    return <div className="rbh-policy-configuration-design">
      <div className="rbh-policy-config-sections">{sections.map(({ step, items }) => {
        const fields: Field[] = step.id === 'basics' && basicItems ? basicItems.filter(({ label }) => label !== '策略名称' && label !== '策略 ID')
          : items.filter(([label]) => step.id !== 'basics' || label !== '策略名称').map(([label, value]) => ({ label: String(label), value }));
        let content: ReactNode;
        if (step.id === 'filter') content = <div className="rbh-policy-filter-groups">
          <div className="rbh-policy-filter-group">
            <h3>目录范围</h3>
            <div className="rbh-policy-filter-group-content">
              <div className="rbh-policy-filter-path" aria-label="起始目录">
                <span className="rbh-policy-filter-path-label">起始目录：</span>
                <Typography.Text className="console-mono" copyable={values.scoped ? { text: values.root } : false}>{rootDirectory}</Typography.Text>
              </div>
              <dl className="rbh-policy-filter-directories">{directoryOptions.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            </div>
          </div>
          <div className="rbh-policy-filter-group">
            <h3>文件筛选条件</h3>
            <dl className="rbh-policy-filter-conditions">{fileConditions.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          </div>
        </div>;
        else if (step.id === 'rules') content = <table className="rbh-policy-config-rules-table">
          <thead><tr><th>规则</th><th>操作</th><th>说明</th></tr></thead>
          <tbody>{values.rules.map(({ name, decision, matchMode, condition }, index) => <tr key={index}>
            <td><span className="console-mono">{index + 1}. {name}</span></td>
            <td>{decision === 'execute' ? '池迁移' : '保留'}</td>
            <td>{matchMode === 'remaining' ? ruleMatchModes.remaining : conditions(condition, 'rules', '待填写规则条件')}</td>
          </tr>)}</tbody>
        </table>;
        else if (step.id === 'execution') content = <>
          <h3>每轮限制</h3>{renderFields(fields.filter(({ label }) => roundLabels.includes(label)), step.id)}
          <h3>执行控制</h3>{renderFields(fields.filter(({ label }) => !roundLabels.includes(label)), step.id)}
        </>;
        else content = renderFields(fields, step.id);
        return <section key={step.id} className={`rbh-policy-config-card rbh-policy-config-${step.id}`} aria-label={titles[step.id]}>
          <h2>{titles[step.id]}</h2>{content}
        </section>;
      })}</div>
    </div>;
  }
  const grid = layout === 'grid';
  const renderCard = ({ step, items }: (typeof sections)[number]) => (
    <Card key={step.id} size="small" title={step.title}>
      <Descriptions size="small" column={sectionColumns(step.id, grid)} items={items.map(([label, value]) => ({
        key: label,
        label,
        span: itemSpan(step.id, String(label), grid),
        children: <span className="console-mono">{value}</span>,
      }))} />
    </Card>
  );

  return <Flex vertical gap={12}>{sections.map(renderCard)}</Flex>;
}
