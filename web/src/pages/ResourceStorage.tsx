import { Button, Empty, Table, Typography, type TableColumnsType } from 'antd';
import { useState, type ReactNode } from 'react';
import CapacityBar, {
  capacityTone, formatCapacityBytes, formatCapacityRatio,
} from '@/components/CapacityBar';
import { CapacityStatus } from '@/components/ResourceStatus';
import { Reason } from '@/services/resourceHealth';
import type { Capacity, FilesystemResource, MdtResource, PoolResource } from '@/services/tiering';
import './resource-storage.css';

interface OstRow {
  index: number;
  capacity?: Capacity;
  pools: string[];
}

function PoolCapacity({ sample }: { sample: Capacity['sample'] }) {
  if (!sample) return <span className="rbh-capacity-empty">--</span>;
  const { totalBytes, usedBytes, availableBytes, usedRatio } = sample;
  const otherBytes = Math.max(0, totalBytes - usedBytes - availableBytes);
  // 与列表 / OST / MDT 共用格式化与阈值色，避免存储池容量出现第二套口径。
  const segments = [
    { label: '已用', bytes: usedBytes, className: `rbh-capacity-seg-${capacityTone(usedRatio)}` },
    { label: '可用', bytes: availableBytes, className: 'rbh-capacity-seg-available' },
    { label: '不可用', bytes: otherBytes, className: 'rbh-capacity-seg-unavailable' },
  ];
  return (
    <div className="storage-capacity">
      <div className="storage-capacity-total">
        <strong>{formatCapacityRatio(usedRatio)}</strong>
        <span>总量 {formatCapacityBytes(totalBytes)}</span>
      </div>
      <div className="rbh-capacity-track storage-capacity-track" aria-hidden="true">
        {segments.map(({ label, bytes, className }) => bytes > 0 && (
          <span key={label} className={`rbh-capacity-seg ${className}`}
            style={{ flexBasis: `${totalBytes > 0 ? bytes / totalBytes * 100 : 0}%` }} />
        ))}
      </div>
      <div className="storage-capacity-values">
        {segments.filter(({ label, bytes }) => label !== '不可用' || bytes > 0).map(({ label, bytes, className }) => (
          <span key={label}>
            <i aria-hidden="true" className={className} />{label} {formatCapacityBytes(bytes)}
          </span>
        ))}
      </div>
    </div>
  );
}

function StorageTableScroll({ label, children }: { label: string; children: ReactNode }) {
  return <div className="storage-table-scroll" role="group" aria-label={label} tabIndex={0}>{children}</div>;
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
    { title: '池名称', dataIndex: 'name', width: 150, render: (name) => <span className="console-mono">{name}</span> },
    {
      title: 'OST 数量', width: 106, align: 'center',
      render: (_, { name, ostIndices, reason, capacity }) => ostIndices === null
        ? <><Typography.Text type="secondary">未取得成员</Typography.Text>{reason !== capacity?.reason && <Reason reason={reason} />}</>
        : <Button type="link" size="small" aria-label={`${name}：${ostIndices.length} 个 OST`}
          aria-pressed={activePool?.name === name}
          onClick={() => setSelectedPool(activePool?.name === name ? null : name)}>
          {ostIndices.length} 个
        </Button>,
    },
    { title: '容量', render: (_, { capacity }) => <PoolCapacity sample={capacity?.sample ?? null} /> },
    {
      title: '最近成功采集', width: 228,
      render: (_, { capacity }) => (
        <>
          {!capacity?.sample && <div>—</div>}
          {capacity && <CapacityStatus capacity={capacity} now={now} sampleTimeFirst />}
        </>
      ),
    },
  ];

  const ostColumns: TableColumnsType<OstRow> = [
    {
      title: '编号', width: 100, dataIndex: 'index',
      render: (index: number) => <span className="console-mono">OST{index.toString(16).padStart(4, '0')}</span>,
    },
    {
      title: '所属池',
      render: (_, { pools }) => pools.length ? (
        <>
          <span className="console-mono">{pools.join('、')}</span>
          {membershipUnknown && <Reason reason="部分池成员未知" />}
        </>
      ) : <Typography.Text type="secondary">{membershipUnknown ? '池成员未知' : '未加入存储池'}</Typography.Text>,
    },
    {
      title: '容量使用', width: 260,
      // 原「总容量/已用/可用/使用率」四列合并为一条容量条，仍按使用率排序。
      sorter: (a, b, order) => {
        const left = a.capacity?.sample?.usedRatio;
        const right = b.capacity?.sample?.usedRatio;
        if (left !== undefined && right !== undefined) return left - right;
        return (Number(left === undefined) - Number(right === undefined)) * (order === 'descend' ? -1 : 1);
      },
      render: (_, { capacity }) => {
        const sample = capacity?.sample;
        return <CapacityBar variant="full" label="OST 容量使用率" sample={sample ? {
          total: sample.totalBytes,
          used: sample.usedBytes,
          available: sample.availableBytes,
          ratio: sample.usedRatio,
        } : null} />;
      },
    },
    {
      title: '采集状态', width: 230,
      render: (_, { index, capacity }) => (
        <>
          {capacity ? <CapacityStatus capacity={capacity} now={now} />
            : <Typography.Text type="secondary">未取得容量</Typography.Text>}
          {registeredOsts && !registeredOsts.has(index) && <Reason reason="客户端未登记此 OST" />}
        </>
      ),
    },
  ];

  const mdtRows: MdtResource[] = mdts ?? mdtNames?.map((name) => ({
    name, inodes: { status: 'missing', attemptedAt: null, sample: null, reason: null },
  })) ?? [];
  const mdtColumns: TableColumnsType<MdtResource> = [
    { title: '目标名称', dataIndex: 'name', render: (name) => <span className="console-mono">{name}</span> },
    {
      title: '容量使用', width: 260,
      // 与 OST 容量列同一组件与格式化；inode 用计数值而不是字节单位。
      sorter: (a, b, order) => {
        const left = a.inodes.sample?.usedRatio;
        const right = b.inodes.sample?.usedRatio;
        if (left !== undefined && right !== undefined) return left - right;
        return (Number(left === undefined) - Number(right === undefined)) * (order === 'descend' ? -1 : 1);
      },
      render: (_, { inodes }) => {
        const sample = inodes.sample;
        return <CapacityBar variant="full" unit="count" label="MDT inode 使用率" sample={sample ? {
          total: sample.totalInodes,
          used: sample.usedInodes,
          available: sample.availableInodes,
          ratio: sample.usedRatio,
        } : null} />;
      },
    },
    {
      title: '采集状态', width: 230,
      render: (_, { inodes }) => <CapacityStatus capacity={inodes} now={now} metric="inode 用量" />,
    },
  ];

  return (
    <div className="resource-storage">
      <section aria-label="存储池容量">
        {pools === null ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={
          <><div>未取得 OST 池信息</div><Reason reason={resource.reason} /></>
        } /> : (
          <StorageTableScroll label="存储池表格">
            <Table className="storage-pool-table"
              columns={poolColumns} dataSource={pools} rowKey="name" size="small" tableLayout="fixed"
              pagination={pools.length > 10 ? { defaultPageSize: 10 } : false}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未发现 OST 池" /> }} />
          </StorageTableScroll>
        )}
      </section>
      <section aria-labelledby="storage-ost-heading">
        <div className="storage-ost-heading">
          <Typography.Title id="storage-ost-heading" level={2} className="resource-subheading">OST 容量</Typography.Title>
          {activePool && <div className="storage-ost-filter">
            <span className="console-mono" role="status">筛选存储池 {activePool.name}</span>
            <Button size="small" onClick={() => setSelectedPool(null)}>清除筛选</Button>
          </div>}
        </div>
        <StorageTableScroll label="OST 表格">
          <Table className="storage-ost-table" columns={ostColumns} dataSource={targets} rowKey="index"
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
          <Table className="storage-mdt-table" columns={mdtColumns} dataSource={mdtRows} rowKey="name"
            size="small" tableLayout="fixed" sortDirections={['descend', 'ascend']}
            pagination={mdtRows.length > 10 ? { defaultPageSize: 10 } : false}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={mdts?.length === 0 && !mdtReason ? '尚未发现 MDT' : '未取得 MDT 列表'} /> }} />
        </StorageTableScroll>
      </section>
    </div>
  );
}
