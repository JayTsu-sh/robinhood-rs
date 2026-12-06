import { DatabaseOutlined } from '@ant-design/icons';
import { Button, Empty, Table, Typography, type TableColumnsType } from 'antd';
import { useState, type CSSProperties, type ReactNode } from 'react';
import CapacityBar, { formatCapacityBytes, formatCapacityRatio } from '@/components/CapacityBar';
import { CapacityState, CollectionTime } from '@/components/ResourceStatus';
import { Reason } from '@/services/resourceHealth';
import type { Capacity, FilesystemResource, MdtResource, PoolResource } from '@/services/tiering';
import './resource-storage.css';

interface OstRow {
  index: number;
  capacity?: Capacity;
  pools: string[];
}

/**
 * 列宽唯一来源：表格最小宽度由这里求和后经 CSS 变量传入，
 * resource-storage.css 不再重复手写 916 / 900。
 */
const poolWidths = { name: 128, ostCount: 76, capacity: 336, total: 92, state: 110, collectedAt: 174 } as const;
const ostWidths = { index: 96, pools: 96, capacity: 356, total: 100, state: 90, collectedAt: 190 } as const;
const mdtWidths = { name: 200, capacity: 400, state: 110, collectedAt: 190 } as const;

function tableStyle(widths: Record<string, number>): CSSProperties {
  const minWidth = Object.values(widths).reduce((total, width) => total + width, 0);
  return { '--storage-table-min-width': `${minWidth}px` } as unknown as CSSProperties;
}

function StorageTableScroll({ label, children }: { label: string; children: ReactNode }) {
  return <div className="storage-table-scroll" role="group" aria-label={label} tabIndex={0}>{children}</div>;
}

function StorageCapacity({ capacity, label }: { capacity?: Capacity; label: string }) {
  const sample = capacity?.sample;
  return <CapacityBar label={label} compactSummary sample={sample ? {
    total: sample.totalBytes,
    used: sample.usedBytes,
    available: sample.availableBytes,
    ratio: sample.usedRatio,
  } : null} unavailable={sample
    ? Math.max(sample.totalBytes - sample.usedBytes - sample.availableBytes, 0)
    : undefined} />;
}

function CapacityHeading({ children, showUnavailable = true }: { children: string; showUnavailable?: boolean }) {
  return <span className="storage-capacity-heading" aria-label={children}>
    <span>{children}</span><span className="storage-capacity-legend" aria-hidden>
      {[['total', '总量'], ['used', '已用'], ['available', '可用'], ...(showUnavailable ? [['unavailable', '不可用']] : [])].map(([key, label]) =>
        <span key={key}><i className={`storage-capacity-marker storage-capacity-marker-${key}`} />{label}</span>)}
    </span>
  </span>;
}

function PoolComposition({ capacity, label }: { capacity?: Capacity; label: string }) {
  const sample = capacity?.sample;
  const unavailable = sample ? Math.max(sample.totalBytes - sample.usedBytes - sample.availableBytes, 0) : undefined;
  return <div className="storage-pool-composition">
    <StorageCapacity capacity={capacity} label={label} />
    {sample && <div className="storage-pool-quantities">
      {([['已用', sample.usedBytes], ['可用', sample.availableBytes], ['不可用', unavailable]] as const).map(([label, value]) =>
        <span key={label} aria-label={`${label} ${formatCapacityBytes(value)}`} title={`${label} ${formatCapacityBytes(value)}`}>{formatCapacityBytes(value)}</span>)}
    </div>}
  </div>;
}

function compositionColumns<T extends { capacity?: Capacity }>(widths: { capacity: number; total: number }, label: string, sortable = false): TableColumnsType<T> {
  return [
    {
      title: '容量构成', align: 'center',
      children: [
        { title: <span className="storage-pool-column-legend"><i className="storage-capacity-marker storage-capacity-marker-used" />已用</span>, width: 88, align: 'center',
          onCell: () => ({ colSpan: 3 }), render: (_, { capacity }) => <PoolComposition capacity={capacity} label={label} /> },
        { title: <span className="storage-pool-column-legend"><i className="storage-capacity-marker storage-capacity-marker-available" />可用</span>, width: 88, align: 'center', onCell: () => ({ colSpan: 0 }) },
        { title: <span className="storage-pool-column-legend"><i className="storage-capacity-marker storage-capacity-marker-unavailable" />不可用</span>, width: 88, align: 'center', onCell: () => ({ colSpan: 0 }) },
        { title: <span style={{ whiteSpace: 'nowrap' }}>已用率</span>, key: 'usedRatio', sorter: sortable ? (a, b, order) => {
          const left = a.capacity?.sample?.usedRatio;
          const right = b.capacity?.sample?.usedRatio;
          if (left !== undefined && right !== undefined) return left - right;
          return (Number(left === undefined) - Number(right === undefined)) * (order === 'descend' ? -1 : 1);
        } : undefined, width: widths.capacity - 264, align: 'center', render: (_, { capacity }) => <span className="rbh-capacity-ratio">{formatCapacityRatio(capacity?.sample?.usedRatio)}</span> },
      ],
    },
    {
      title: '总量', width: widths.total, align: 'center',
      render: (_, { capacity }) => <span className="storage-pool-total">{formatCapacityBytes(capacity?.sample?.totalBytes)}</span>,
    },
  ];
}

export default function ResourceStorage({ resource, now }: {
  resource: FilesystemResource;
  now: number;
}) {
  const [selectedPool, setSelectedPool] = useState<string | null>(null);
  const { pools, osts, ostIndices, mdts, mdtNames, mdtReason } = resource;
  const activePool = pools?.find(({ name, ostIndices }) => name === selectedPool && ostIndices !== null);
  const membershipUnknown = pools === null || pools.some(({ ostIndices }) => ostIndices === null);
  const registeredOsts = ostIndices == null ? null : new Set(ostIndices);
  const ostRows = new Map<number, OstRow>();
  for (const { index, capacity } of osts ?? []) ostRows.set(index, { index, capacity, pools: [] });
  for (const index of ostIndices ?? []) {
    if (!ostRows.has(index)) ostRows.set(index, { index, pools: [] });
  }
  for (const pool of pools ?? []) {
    for (const index of pool.ostIndices ?? []) {
      const row = ostRows.get(index) ?? { index, pools: [] };
      row.pools.push(pool.name);
      ostRows.set(index, row);
    }
  }
  const targets = [...ostRows.values()]
    .filter(({ pools }) => !activePool || pools.includes(activePool.name))
    .sort((a, b) => a.index - b.index);

  const poolColumns: TableColumnsType<PoolResource> = [
    { title: '存储池', dataIndex: 'name', width: poolWidths.name, render: (name) => <span className="storage-pool-name console-mono"><DatabaseOutlined aria-hidden="true" />{name}</span> },
    {
      title: 'OST数', width: poolWidths.ostCount, align: 'center',
      render: (_, { name, ostIndices, reason, capacity }) => ostIndices === null
        ? <><Typography.Text type="secondary">未取得成员</Typography.Text>{reason !== capacity?.reason && <Reason reason={reason} />}</>
        : <Button type="link" size="small" aria-label={`${name}：${ostIndices.length} 个 OST`}
          aria-pressed={activePool?.name === name}
          onClick={() => setSelectedPool(activePool?.name === name ? null : name)}>
          {ostIndices.length}
        </Button>,
    },
    ...compositionColumns<PoolResource>(poolWidths, '存储池容量使用率'),
    {
      // 采集状态与时间拆成两列：状态是 pill（无边框胶囊），时间单独成列、单行展示。
      title: '采集状态', width: poolWidths.state,
      render: (_, { capacity }) => capacity
        ? <CapacityState capacity={capacity} now={now} />
        : <Typography.Text type="secondary">未采集</Typography.Text>,
    },
    {
      title: '最近成功采集', width: poolWidths.collectedAt,
      render: (_, { capacity }) => <CollectionTime time={capacity?.sample?.observedAt ?? null} />,
    },
  ];

  const ostColumns: TableColumnsType<OstRow> = [
    {
      title: '编号', width: ostWidths.index, dataIndex: 'index',
      render: (index: number) => <span className="console-mono">OST{index.toString(16).padStart(4, '0')}</span>,
    },
    {
      title: '所属池', key: 'pools', width: ostWidths.pools,
      filterMultiple: false,
      filters: (pools ?? []).filter(({ ostIndices }) => ostIndices !== null)
        .map(({ name }) => ({ text: name, value: name })),
      filteredValue: activePool ? [activePool.name] : null,
      // 行集与上方 OST 数量共用 selectedPool，避免两处筛选叠加。
      onFilter: () => true,
      render: (_, { pools }) => pools.length ? (
        <>
          <span className="console-mono">{pools.join('、')}</span>
          {membershipUnknown && <Reason reason="部分池成员未知" />}
        </>
      ) : <Typography.Text type="secondary">{membershipUnknown ? '池成员未知' : '未加入存储池'}</Typography.Text>,
    },
    ...compositionColumns<OstRow>(ostWidths, 'OST 容量使用率', true),
    {
      title: '采集状态', width: ostWidths.state,
      render: (_, { index, capacity }) => (
        <>
          {capacity ? <CapacityState capacity={capacity} now={now} />
            : <Typography.Text type="secondary">未取得容量</Typography.Text>}
          {registeredOsts && !registeredOsts.has(index) && <Reason reason="客户端未登记此 OST" />}
        </>
      ),
    },
    {
      title: '最近成功采集', width: ostWidths.collectedAt,
      render: (_, { capacity }) => <CollectionTime time={capacity?.sample?.observedAt ?? null} />,
    },
  ];

  const mdtRows: MdtResource[] = mdts ?? mdtNames?.map((name) => ({
    name, inodes: { status: 'missing', attemptedAt: null, sample: null, reason: null },
  })) ?? [];
  const mdtColumns: TableColumnsType<MdtResource> = [
    { title: '目标名称', dataIndex: 'name', width: mdtWidths.name, render: (name) => <span className="console-mono">{name}</span> },
    {
      title: <CapacityHeading showUnavailable={false}>容量使用</CapacityHeading>, width: mdtWidths.capacity,
      // 与 OST 容量列同一组件与格式化；inode 用计数值而不是字节单位。
      sorter: (a, b, order) => {
        const left = a.inodes.sample?.usedRatio;
        const right = b.inodes.sample?.usedRatio;
        if (left !== undefined && right !== undefined) return left - right;
        return (Number(left === undefined) - Number(right === undefined)) * (order === 'descend' ? -1 : 1);
      },
      render: (_, { inodes }) => {
        const sample = inodes.sample;
        return <CapacityBar unit="count" compactSummary label="MDT inode 使用率" sample={sample ? {
          total: sample.totalInodes,
          used: sample.usedInodes,
          available: sample.availableInodes,
          ratio: sample.usedRatio,
        } : null} />;
      },
    },
    {
      title: '采集状态', width: mdtWidths.state,
      render: (_, { inodes }) => <CapacityState capacity={inodes} now={now} metric="inode 用量" />,
    },
    {
      title: '最近成功采集', width: mdtWidths.collectedAt,
      render: (_, { inodes }) => <CollectionTime time={inodes.sample?.observedAt ?? null} />,
    },
  ];

  return (
    <div className="resource-storage">
      <section aria-label="存储池容量">
        {pools === null ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={
          <><div>未取得 OST 池信息</div><Reason reason={resource.reason} /></>
        } /> : (
          <StorageTableScroll label="存储池表格">
            <Table className="storage-pool-table" style={tableStyle(poolWidths)}
              columns={poolColumns} dataSource={pools} rowKey="name" size="small" tableLayout="fixed"
              pagination={pools.length > 10 ? { defaultPageSize: 10 } : false}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未发现 OST 池" /> }} />
          </StorageTableScroll>
        )}
      </section>
      <section aria-labelledby="storage-ost-heading">
        <div className="storage-ost-heading">
          <Typography.Title id="storage-ost-heading" level={2} className="resource-subheading">OST 容量</Typography.Title>
        </div>
        <StorageTableScroll label="OST 表格">
          <Table className="storage-ost-table" style={tableStyle(ostWidths)} columns={ostColumns} dataSource={targets} rowKey="index"
            onChange={(_, filters) => setSelectedPool(typeof filters.pools?.[0] === 'string' ? filters.pools[0] : null)}
            size="small" tableLayout="fixed" sortDirections={['descend', 'ascend']}
            pagination={targets.length > 10 ? { defaultPageSize: 10 } : false}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={
              activePool ? '池内没有 OST' : osts?.length === 0 || ostIndices?.length === 0 ? '尚未发现 OST' : '未取得 OST 列表'
            } /> }} />
        </StorageTableScroll>
      </section>
      <section aria-labelledby="storage-mdt-heading">
        <div className="storage-ost-heading">
          <Typography.Title id="storage-mdt-heading" level={2} className="resource-subheading">MDT inode 用量</Typography.Title>
        </div>
        <Reason reason={mdtReason ?? null} />
        <StorageTableScroll label="MDT 表格">
          <Table className="storage-mdt-table" style={tableStyle(mdtWidths)} columns={mdtColumns} dataSource={mdtRows} rowKey="name"
            size="small" tableLayout="fixed" sortDirections={['descend', 'ascend']}
            pagination={mdtRows.length > 10 ? { defaultPageSize: 10 } : false}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={mdts?.length === 0 && !mdtReason ? '尚未发现 MDT' : '未取得 MDT 列表'} /> }} />
        </StorageTableScroll>
      </section>
    </div>
  );
}
