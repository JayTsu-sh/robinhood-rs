import { policyFilesystemLabel } from '@/services/resourceManagement';
import { Card, Col, Descriptions, Empty, Flex, Row, Typography } from 'antd';
import {
  candidateOrders, comparisons, conditionFields, namespaceComparisons, quantityText, steps,
  type ConditionGroup, type PolicySettings, type WizardValues,
} from '@/domain/tieringPolicy';
import type { PolicyRevision } from '@/services/policies';
import { executionMode } from './ExecutionStatus';

function conditions(group: ConditionGroup, empty: string) {
  if (!group.clauses.length) return empty;
  return group.clauses.map((clause) => {
    const op = clause.op === 'older_than' ? '超过' : clause.op === 'glob' ? namespaceComparisons.glob : comparisons[clause.op as keyof typeof comparisons];
    return `${conditionFields[clause.field]} ${op} ${quantityText(clause)}`;
  }).join(group.join === 'all' ? ' AND ' : ' OR ');
}

type SectionId = (typeof steps)[number]['id'];

function gridSpan(id: SectionId) {
  return id === 'filter' || id === 'trigger' ? 12 : 24;
}

function sectionColumns(id: SectionId, grid: boolean) {
  if (!grid) return 1;
  if (id === 'execution') return { xs: 1, sm: 2, lg: 3 };
  if (id === 'filter') return { xs: 1, md: 2 };
  return 1;
}

function itemSpan(id: SectionId, label: string, grid: boolean) {
  if (!grid) return 1;
  if (id === 'filter' && (label === '纳入条件' || label === '排除条件')) return 2;
  return 1;
}

export function PolicyConfiguration({
  values, settings, confirmed = 5, omitBasics = false, layout = 'vertical', filesystemNames,
}: {
  values: WizardValues; settings: PolicySettings; confirmed?: number; omitBasics?: boolean; layout?: 'vertical' | 'grid';
  filesystemNames?: Record<string, string>;
}) {
  const { name, description, filesystem, sourcePool, targetPool } = values;
  const sections = [
    [
      ['策略名称', name], ['描述', description || '—'], ['文件系统', policyFilesystemLabel(filesystemNames, filesystem)],
      ['源池 → 目标池', `${sourcePool} → ${targetPool}`],
    ],
    [
      ['起始目录', values.scoped ? values.root : '未限定目录'],
      ['包含子目录', values.recursive === false ? '否' : '是'],
      ['排除子目录', values.scoped ? values.excludedSubtrees.join('、') || '无' : '—'],
      ['纳入条件', conditions(values.include, '全部普通文件')],
      ['排除条件', conditions(values.exclude, '无额外条件')],
    ],
    values.rules.map(({ name, decision, condition }, i) => [
      `${i + 1}. ${name}`, `${decision === 'execute' ? '池迁移' : '保留'} · ${conditions(condition, '匹配所有剩余候选')}`,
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
  const grid = layout === 'grid';
  const renderCard = ({ step, items }: (typeof sections)[number]) => (
    <Card key={step.id} size="small" title={step.title} style={grid ? { height: '100%' } : undefined}>
      <Descriptions size="small" column={sectionColumns(step.id, grid)} items={items.map(([label, value]) => ({
        key: label,
        label,
        span: itemSpan(step.id, String(label), grid),
        children: <span className="console-mono">{value}</span>,
      }))} />
    </Card>
  );

  if (!grid) {
    return <Flex vertical gap={12}>{sections.map(renderCard)}</Flex>;
  }
  const ordered = [
    ...sections.filter(({ step }) => step.id === 'filter' || step.id === 'trigger'),
    ...sections.filter(({ step }) => step.id !== 'filter' && step.id !== 'trigger'),
  ];
  return (
    <Row gutter={[12, 12]}>
      {ordered.map((section) => (
        <Col key={section.step.id} xs={24} lg={gridSpan(section.step.id)}>
          {renderCard(section)}
        </Col>
      ))}
    </Row>
  );
}

export function PolicyBindings({ bindings, columns = 1 }: {
  bindings: PolicyRevision['resourceBindings']; columns?: number | Partial<Record<'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'xxl', number>>;
}) {
  return (
    <Card size="small" title="资源修订">
      {bindings?.length ? (
        <Descriptions size="small" column={columns} items={bindings.map(({ kind, name, revision }) => ({
          key: `${kind}/${name}`, label: kind, children: <span className="console-mono">{name} · 修订 {revision}</span>,
        }))} />
      ) : <Typography.Text type="secondary">此修订未记录资源绑定</Typography.Text>}
    </Card>
  );
}
