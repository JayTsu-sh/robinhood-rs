import { PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useSearchParams } from '@umijs/max';
import { Button, Empty, Flex, Input, Select, Tag, Typography } from 'antd';
import { useCallback, useState } from 'react';
import { LatestRunLink, runStateOptions } from '@/components/ExecutionStatus';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import { policyDetailsPath, policyEditPath } from '@/services/policies';
import { getRunStatistics } from '@/services/executions';
import { filesystemDetailsPath, listTieringPolicies, type TieringPolicy } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import { usePolicyEvents } from '@/services/usePolicyEvents';

const columns: ProColumns<TieringPolicy>[] = [
  { title: '策略 ID', dataIndex: 'id', width: 85 },
  {
    title: '策略名称',
    dataIndex: 'name',
    width: 200,
    ellipsis: true,
    render: (_, row) => <Link to={policyDetailsPath(row.id)}>{row.name}</Link>,
  },
  { title: '当前修订', dataIndex: 'revision', width: 95 },
  {
    title: '文件系统',
    dataIndex: 'filesystem',
    width: 110,
    render: (_, { filesystem }) => <Link className="console-mono" to={filesystemDetailsPath(filesystem)}>{filesystem}</Link>,
  },
  {
    title: '源池 → 目标池',
    width: 180,
    render: (_, row) => <span className="console-mono">{row.sourcePool} → {row.targetPool}</span>,
  },
  {
    title: '启用状态',
    width: 105,
    render: (_, row) => <Tag color={row.enabled ? 'success' : 'default'}>{row.enabled ? '已启用' : '已停用'}</Tag>,
  },
  {
    title: '当前或最近运行',
    width: 225,
    render: (_, row) => <LatestRunLink run={row.latestRun} />,
  },
];

export default function Policies() {
  const [params, setParams] = useSearchParams();
  const filesystem = params.get('filesystem');
  const configuredOnly = !filesystem;
  const loadPolicies = useCallback((signal: AbortSignal) =>
    listTieringPolicies(signal, { includeLatestRun: true, configuredOnly }), [configuredOnly]);
  const { state, refresh } = useInventory(loadPolicies, loadPolicies, { keepPrevious: true, queueRefresh: true });
  const { state: statState, refresh: refreshStats } = useInventory(getRunStatistics, getRunStatistics, {
    keepPrevious: true, queueRefresh: true,
  });
  const refreshAll = useCallback(() => {
    refresh();
    refreshStats();
  }, [refresh, refreshStats]);
  usePolicyEvents(refreshAll);
  const stats = statState.status === 'ready' ? statState.data : undefined;
  const actions: ProColumns<TieringPolicy> = {
    title: '操作',
    width: 250,
    render: (_, row) => <Flex gap={10} align="center" style={{ whiteSpace: 'nowrap' }}>
      {row.editable && <Link to={policyEditPath(row.id)}>编辑</Link>}
      <PolicyExecutionActions key={row.revision} {...row} showToggle showDelete compact onRefresh={refreshAll} />
    </Flex>,
  };
  const [search, setSearch] = useState('');
  const [runState, setRunState] = useState('all');
  const policyId = params.get('policy');
  const requestedStatus = params.get('enabled');
  const enabled = requestedStatus === 'enabled' || requestedStatus === 'disabled'
    ? requestedStatus : 'all';
  const allRows = state.status === 'ready' ? state.data : [];
  const scopedRows = filesystem ? allRows.filter((row) => row.filesystem === filesystem) : allRows;
  const query = search.trim().toLowerCase();
  const rows = scopedRows.filter((row) =>
    (!policyId || String(row.id) === policyId) &&
    (enabled === 'all' || row.enabled === (enabled === 'enabled')) &&
    (runState === 'all' || (row.latestRun?.state ?? 'never') === runState) &&
    [row.name, String(row.id), row.filesystem, row.sourcePool, row.targetPool]
      .some((value) => value.toLowerCase().includes(query)),
  );
  const filtered = rows.length !== scopedRows.length;

  return (
    <InventoryPage
      title="分层策略"
      status={state.status}
      error={state.status === 'error' ? state.message : undefined}
      refreshError={state.status === 'ready' ? state.refreshError : undefined}
      retry={refreshAll}
      primaryAction={<Button type="primary" icon={<PlusOutlined />} href="#/policies/new">新建策略</Button>}
    >
      <InventoryStatistics items={[
        ['已启用策略', scopedRows.filter(({ enabled }) => enabled).length],
        ['已停用策略', scopedRows.filter(({ enabled }) => !enabled).length],
        ['近 24 小时全局完成对象', stats?.completedLastDay ?? '—'],
      ]} />
      <div className="console-table">
        <div className="console-controls">
          <Input
            className="console-search"
            aria-label="搜索策略"
            type="search"
            prefix={<SearchOutlined />}
            placeholder="搜索名称、ID、文件系统或池"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Select
            aria-label="策略启用状态"
            style={{ minWidth: 116 }}
            value={enabled}
            onChange={(status) => {
              const next = new URLSearchParams(params);
              if (status === 'all') next.delete('enabled');
              else next.set('enabled', status);
              setParams(next);
            }}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'enabled', label: '已启用' },
              { value: 'disabled', label: '已停用' },
            ]}
          />
          <Select
            aria-label="当前或最近运行状态"
            style={{ minWidth: 136 }}
            value={runState}
            onChange={setRunState}
            virtual={false}
            options={[
              { value: 'all', label: '全部运行状态' },
              { value: 'never', label: '未执行' },
              ...runStateOptions,
            ]}
          />
          <Button
            disabled={!policyId && !filesystem && !search && enabled === 'all' && runState === 'all'}
            onClick={() => {
              setSearch('');
              setRunState('all');
              const next = new URLSearchParams(params);
              next.delete('policy');
              next.delete('filesystem');
              next.delete('enabled');
              setParams(next);
            }}
          >
            重置筛选
          </Button>
          {filesystem && <Tag>文件系统 {filesystem}</Tag>}
          {policyId && <Tag>策略 ID {policyId}</Tag>}
          <Typography.Text type="secondary" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>
            {filtered ? `显示 ${rows.length} / ${scopedRows.length} 条策略` : `共 ${scopedRows.length} 条策略`}
          </Typography.Text>
        </div>
        <ProTable
          size="middle"
          columns={[...columns, actions]}
          dataSource={rows}
          rowKey="id"
          search={false}
          toolBarRender={false}
          pagination={rows.length > 10 ? { defaultPageSize: 10 } : false}
          scroll={{ x: 1250 }}
          locale={{
            emptyText: <Empty className="console-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={
              allRows.length ? '没有符合筛选条件的策略' : '暂无分层策略'
            } />,
          }}
        />
      </div>
    </InventoryPage>
  );
}
