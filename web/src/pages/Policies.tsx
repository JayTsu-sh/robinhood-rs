import { SearchOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useSearchParams } from '@umijs/max';
import { Button, Empty, Flex, Input, Select, Tag } from 'antd';
import { useCallback, useState } from 'react';
import { LatestRunLink, runStateOptions } from '@/components/ExecutionStatus';
import FilesystemTiering from '@/components/FilesystemTiering';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import { policyDetailsPath, policyEditPath } from '@/services/policies';
import { draftPath, listPolicyDrafts, type PolicyDraft } from '@/services/policyDrafts';
import { getRunStatistics } from '@/services/executions';
import { filesystemDetailsPath, listTieringPolicies, type TieringPolicy } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';

const columns: ProColumns<TieringPolicy>[] = [
  {
    title: '策略名称',
    dataIndex: 'name',
    width: 220,
    render: (_, row) => <Link to={policyDetailsPath(row.id)}>{row.name}</Link>,
  },
  { title: '策略 ID', dataIndex: 'id', width: 105 },
  { title: '当前修订', dataIndex: 'revision', width: 110 },
  {
    title: '文件系统',
    dataIndex: 'filesystem',
    width: 145,
    render: (_, { filesystem }) => <Link className="console-mono" to={filesystemDetailsPath(filesystem)}>{filesystem}</Link>,
  },
  {
    title: '源池 → 目标池',
    width: 210,
    render: (_, row) => <span className="console-mono">{row.sourcePool} → {row.targetPool}</span>,
  },
  {
    title: '启用状态',
    width: 120,
    render: (_, row) => <Tag color={row.enabled ? 'success' : 'default'}>{row.enabled ? '已启用' : '已停用'}</Tag>,
  },
  {
    title: '当前或最近运行',
    width: 205,
    render: (_, row) => <LatestRunLink run={row.latestRun} />,
  },
];

const draftColumns: ProColumns<PolicyDraft>[] = [
  { title: '草稿名称', render: (_, draft) => <Link to={draftPath(draft)}>{draft.values.name || '未命名草稿'}</Link> },
  { title: '文件系统', render: (_, { values }) => values.filesystem || '—' },
  { title: '源池 → 目标池', render: (_, { values }) => `${values.sourcePool || '—'} → ${values.targetPool || '—'}` },
  { title: '状态', render: () => <Tag color="gold">草稿</Tag> },
  { title: '已确认配置', render: (_, { confirmed }) => `${confirmed ?? 0} / 5` },
];

export default function Policies() {
  const [params, setParams] = useSearchParams();
  const filesystem = params.get('filesystem');
  const configuredOnly = !filesystem;
  const loadPolicies = useCallback((signal: AbortSignal) =>
    listTieringPolicies(signal, { includeLatestRun: true, configuredOnly }), [configuredOnly]);
  const { state, refresh } = useInventory(loadPolicies);
  const { state: statState, refresh: refreshStats } = useInventory(getRunStatistics);
  const stats = statState.status === 'ready' ? statState.data : undefined;
  const actions: ProColumns<TieringPolicy> = {
    title: '操作',
    width: 175,
    render: (_, row) => <Flex gap={12} align="center" wrap>
      {row.editable && <Link to={policyEditPath(row.id)}>编辑</Link>}
      <PolicyExecutionActions key={row.revision} {...row} showDelete onRefresh={() => { refresh(); refreshStats(); }} />
    </Flex>,
  };
  const [search, setSearch] = useState('');
  const [drafts] = useState(listPolicyDrafts);
  const [runState, setRunState] = useState('all');
  const policyId = params.get('policy');
  const requestedStatus = params.get('enabled');
  const enabled = requestedStatus === 'enabled' || requestedStatus === 'disabled' || (!filesystem && requestedStatus === 'draft')
    ? requestedStatus : 'all';
  const allRows = state.status === 'ready' ? state.data : [];
  const scopedRows = filesystem ? allRows.filter((row) => row.filesystem === filesystem) : allRows;
  const query = search.trim().toLowerCase();
  const rows = scopedRows.filter((row) =>
    (!policyId || String(row.id) === policyId) &&
    (enabled !== 'draft' && (enabled === 'all' || row.enabled === (enabled === 'enabled'))) &&
    (runState === 'all' || (row.latestRun?.state ?? 'never') === runState) &&
    [row.name, String(row.id), row.filesystem, row.sourcePool, row.targetPool]
      .some((value) => value.toLowerCase().includes(query)),
  );
  const visibleDrafts = !filesystem && !policyId && runState === 'all' && ['all', 'draft'].includes(enabled) ? drafts.filter(({ values }) =>
    [values.name, values.filesystem, values.sourcePool, values.targetPool].some((value) => value.toLowerCase().includes(query))) : [];

  function changeFilesystem(id: string | undefined) {
    const next = new URLSearchParams(params);
    if (id) next.set('filesystem', id);
    else next.delete('filesystem');
    next.delete('policy');
    if (id && enabled === 'draft') next.delete('enabled');
    setParams(next);
  }

  return (
    <InventoryPage
      title="分层策略"
      status={state.status}
      error={state.status === 'error' ? state.message : undefined}
      refresh={() => { refresh(); refreshStats(); }}
      headerContent={<FilesystemTiering filesystem={filesystem} onChange={changeFilesystem} />}
      action={<Flex gap={12} align="center">
        <Link to="/policies/preview">预览迁移</Link>
        <Link to="/policies/new" className="ant-btn ant-btn-primary">新建策略</Link>
      </Flex>}
    >
      <InventoryStatistics items={[
        ['已保存策略', scopedRows.length],
        ['已启用策略', scopedRows.filter(({ enabled }) => enabled).length],
        ...(filesystem ? [] : [['本地草稿', drafts.length] satisfies [string, number]]),
        ['全局活动执行', stats ? stats.queued + stats.running + stats.paused + stats.awaitingApproval : '—'],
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
              ...(filesystem ? [] : [{ value: 'draft', label: '草稿' }]),
            ]}
          />
          <Select aria-label="当前或最近运行状态" value={runState} onChange={setRunState} virtual={false} options={[
            { value: 'all', label: '全部运行状态' },
            { value: 'never', label: '未执行' },
            ...runStateOptions,
          ]} />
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
          {policyId && <Tag>策略 ID {policyId}</Tag>}
        </div>
        {(enabled !== 'draft' && (rows.length > 0 || !visibleDrafts.length)) && <ProTable
          columns={[...columns, actions]}
          dataSource={rows}
          rowKey="id"
          search={false}
          toolBarRender={false}
          pagination={rows.length > 10 ? { defaultPageSize: 10 } : false}
          scroll={{ x: 1130 }}
          locale={{
            emptyText: <Empty className="console-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={
              allRows.length ? '没有符合筛选条件的策略' : '暂无分层策略'
            } />,
          }}
        />}
        {(visibleDrafts.length > 0 || enabled === 'draft') && <ProTable
          columns={draftColumns} dataSource={visibleDrafts} rowKey={draftPath}
          search={false} toolBarRender={false} pagination={visibleDrafts.length > 10 ? { defaultPageSize: 10 } : false}
          scroll={{ x: 720 }}
          locale={{ emptyText: <Empty className="console-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无符合条件的本地草稿" /> }}
        />}
      </div>
    </InventoryPage>
  );
}
