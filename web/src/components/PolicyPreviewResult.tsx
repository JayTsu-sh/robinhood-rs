import { Card, Col, Descriptions, Row, Statistic, Table, Typography } from 'antd';
import type { DirectoryScopeSummary, PolicyPreview, ReadHeatPreview } from '@/services/policyPreview';
import { formatCapacityBytes } from './CapacityBar';
import { FileBytes } from './ExecutionStatus';

const reasonLabels: Record<string, string> = {
  link_outside_scope: '链接位于范围外',
  link_in_excluded_subtree: '链接位于排除子树',
  incomplete_link_evidence: '无法确认文件的所有路径',
  heat_sample_missing: '缺少读取热度样本',
  heat_sample_stale: '读取热度样本已过期',
  heat_decay_mismatch: '样本与采样配置的衰减参数不一致',
  heat_not_configured: '未配置读取热度采样',
  heat_client_unavailable: '采样客户端不可用',
};
const outcomes: Record<string, string> = {
  ...reasonLabels,
  filtered: '未通过纳入／排除条件',
  residence_pending: '尚未满足源池最短驻留时间',
  planned: '符合迁移规则',
  retained: '命中保留规则',
  no_rule: '无规则匹配',
  condition_unknown: '暂时无法判断是否符合规则',
};

function reasonItems(reasons: Record<string, number>) {
  return Object.entries(reasons).map(([reason, count]) => ({
    key: reason, label: reasonLabels[reason] ?? reason, children: count,
  }));
}

export function DirectoryScopeResults({ scope }: { scope: DirectoryScopeSummary }) {
  const excluded = reasonItems(scope.excludedByReason);
  const deferred = reasonItems(scope.deferredByReason);
  return (
    <Row gutter={[24, 12]}>
      <Col xs={24} lg={12}>
        <Descriptions column={1} size="small" title="已确认不符合目录范围（文件数）"
          items={excluded.length ? excluded : [{ key: 'none', label: '合计', children: 0 }]} />
      </Col>
      <Col xs={24} lg={12}>
        <Descriptions column={1} size="small" title="暂无法确认是否符合目录范围（文件数）"
          items={deferred.length ? deferred : [{ key: 'none', label: '合计', children: 0 }]} />
      </Col>
    </Row>
  );
}

function ReadHeatResults({ heat }: { heat: ReadHeatPreview }) {
  const { clients, decay, maxAgeSeconds, deferredByReason } = heat;
  const deferred = reasonItems(deferredByReason);
  return (
    <Row gutter={[24, 12]}>
      <Col xs={24} lg={12}>
        <Descriptions column={1} size="small" title="读取热度采样" items={[
          { key: 'clients', label: '业务客户端', children: clients.length ? clients.join('、') : '未配置' },
          ...(decay ? [{ key: 'decay', label: '衰减参数', children: `${decay.periodSeconds} 秒 · ${decay.percentage}%` }] : []),
          ...(maxAgeSeconds !== null ? [{ key: 'freshness', label: '样本有效期', children: `${maxAgeSeconds} 秒` }] : []),
        ]} />
      </Col>
      <Col xs={24} lg={12}>
        <Descriptions column={1} size="small" title="因读取热度暂缓（文件数）"
          items={deferred.length ? deferred : [{ key: 'none', label: '合计', children: 0 }]} />
        {clients.length > 0 && deferredByReason.heat_sample_missing > 0 && (
          <Typography.Paragraph type="secondary">
            已启用的热度策略会启动采样。首次配置可以先保存为「只评估」，待样本采集后再评估。
          </Typography.Paragraph>
        )}
      </Col>
    </Row>
  );
}

export default function PolicyPreviewResult({ preview }: { preview: PolicyPreview }) {
  const scope = preview.directoryScope;
  return (
    <section aria-labelledby="policy-preview-result" aria-live="polite">
      <Card title={<span id="policy-preview-result">预览结果</span>}>
        <Row gutter={[24, 12]}>
          <Col xs={24} sm={12}><Statistic title="符合迁移规则的文件数" value={preview.candidateCount} /></Col>
          <Col xs={24} sm={12}><Statistic title="这些文件的总大小" value={preview.estimatedBytesExact ?? preview.estimatedBytes}
            formatter={() => preview.estimatedBytesExact == null
              ? formatCapacityBytes(preview.estimatedBytes)
              : <FileBytes value={preview.estimatedBytesExact} />} /></Col>
        </Row>
        {scope && <div style={{ marginTop: 20 }}><DirectoryScopeResults scope={scope} /></div>}
        {preview.readHeat && <div style={{ marginTop: 20 }}><ReadHeatResults heat={preview.readHeat} /></div>}
        {!!preview.sampleFiles?.length && (
          <>
            <Typography.Title level={3}>文件样本</Typography.Title>
            <Table size="small" rowKey="fid" dataSource={preview.sampleFiles} pagination={{ pageSize: 10 }}
              scroll={{ x: 640 }} columns={[
                { title: '路径 / FID', render: (_, { paths, fid }) => <div className="console-mono">
                  {paths.map((path) => <div key={path}>{path}</div>)}<Typography.Text type="secondary">{fid}</Typography.Text>
                </div> },
                { title: '命中规则', dataIndex: 'rule', width: 170, render: (rule) => rule ?? '—' },
                { title: '评估结果', dataIndex: 'outcome', width: 180, render: (outcome, { heatReason }) =>
                  heatReason ? reasonLabels[heatReason] ?? outcomes[outcome] : outcomes[outcome] ?? outcome },
              ]} />
          </>
        )}
        <Descriptions
          style={{ marginTop: 20 }}
          column={1}
          size="small"
          title="资源修订"
          items={preview.resourceBindings.map(({ kind, name, revision }) => ({
            key: `${kind}/${name}`,
            label: kind,
            children: <Typography.Text className="console-mono">{name} · 修订 {revision}</Typography.Text>,
          }))}
        />
      </Card>
    </section>
  );
}
