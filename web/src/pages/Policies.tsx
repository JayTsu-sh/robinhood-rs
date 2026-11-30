import { RedoOutlined, SearchOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Button, Flex, Input, Select, Tag, type TablePaginationConfig } from 'antd';
import { useCallback, useState } from 'react';
import ActionColumn from '@/components/Display/ActionColumn';
import NoData from '@/components/Display/NoData';
import { isActiveRun, LatestRunLink, runStateOptions } from '@/components/ExecutionStatus';
import FilesystemTiering from '@/components/FilesystemTiering';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import type { StatisticIconKind } from '@/components/Statistic';
import { getRunStatistics, runDetailsPath, runHistoryPath } from '@/services/executions';
import { policyDetailsPath, policyEditPath } from '@/services/policies';
import { draftPath, listPolicyDrafts, type PolicyDraft } from '@/services/policyDrafts';
import { filesystemDetailsPath, listTieringPolicies, type TieringPolicy } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import './policies.css';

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

/** LISA 列表分页：右下、每页 10、不可改页大小，单页也展示总数文案。 */
const pagination: TablePaginationConfig = {
  defaultPageSize: 10,
  showSizeChanger: false,
  showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条/总共 ${total} 条`,
};

export default function Policies() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const filesystem = params.get('filesystem');
  const configuredOnly = !filesystem;
  const loadPolicies = useCallback((signal: AbortSignal) =>
    listTieringPolicies(signal, { includeLatestRun: true, configuredOnly }), [configuredOnly]);
  const { state, refresh } = useInventory(loadPolicies);
  const { state: statState, refresh: refreshStats } = useInventory(getRunStatistics);
  const stats = statState.status === 'ready' ? statState.data : undefined;

  function refreshAll() {
    refresh();
    refreshStats();
  }

  // 操作列：编辑、立即运行（或查看当前运行）内联，运行记录收进「更多」下拉。
  // 「立即运行」保持 Button 语义与禁用条件，触发 PolicyExecutionActions 的确认弹窗。
  const actions: ProColumns<TieringPolicy> = {
    title: '操作',
    width: 175,
    render: (_, row) => {
      const active = row.latestRun?.revision === row.revision && isActiveRun(row.latestRun?.state);
      return (
        <Flex gap={16} align="center" wrap>
          {row.editable && <Link to={policyEditPath(row.id)}>编辑</Link>}
          <PolicyExecutionActions
            key={row.revision}
            id={row.id}
            revision={row.revision}
            name={row.name}
            enabled={row.enabled}
            latestRun={row.latestRun}
            onRefresh={refreshAll}
            trigger={(openRun) => (row.enabled && active && row.latestRun
              ? <Link to={runDetailsPath(row.latestRun.id)}>查看当前运行</Link>
              : <Button
                  type="link"
                  className="rbh-table-action"
                  disabled={!row.enabled}
                  onClick={openRun}
                >
                  立即运行
                </Button>)}
          />
          <ActionColumn
            showNum={0}
            actions={[{
              key: 'history',
              title: '运行记录',
              handle: () => navigate(runHistoryPath(row.id)),
            }]}
          />
        </Flex>
      );
    },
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

  // LISA 口径：统计项为「数字在上、标签在下」的内联条；成功/进行中的图标只标注可归类项。
  const statItems: [string, number | string, StatisticIconKind?][] = [
    ['已保存策略', scopedRows.length],
    ['已启用策略', scopedRows.filter(({ enabled: policyEnabled }) => policyEnabled).length, 'success'],
    ...(filesystem ? [] : [['本地草稿', drafts.length] as [string, number]]),
    // 后端 summary 响应可能不含 awaitingApproval，用 ?? 0 兜底避免求和为 NaN。
    ['全局活动执行', stats ? stats.queued + stats.running + stats.paused + (stats.awaitingApproval ?? 0) : '—', 'loading'],
    ['近 24 小时全局完成对象', stats?.completedLastDay ?? '—', 'success'],
  ];

  // 筛选条（搜索、状态、运行状态、重置）与刷新按钮都并入 ProTable 工具栏左侧，与 LISA 任务列表同排。
  const filters = (
    <Flex className="rbh-policies-filters" align="center" gap={8} wrap>
      <Input
        className="rbh-policies-search"
        aria-label="搜索策略"
        type="search"
        prefix={<SearchOutlined aria-hidden />}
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
    </Flex>
  );

  // 刷新按钮只挂在当前可见的那张表上，保证每页恰好一个「刷新」按钮。
  const refreshAction = () => [
    <Button
      key="refresh"
      className="rbh-table-refresh"
      type="default"
      aria-label="刷新"
      icon={<RedoOutlined aria-hidden />}
      onClick={refreshAll}
    />,
  ];

  const showPolicyTable = enabled !== 'draft' && (rows.length > 0 || !visibleDrafts.length);
  const showDraftTable = visibleDrafts.length > 0 || enabled === 'draft';

  return (
    <InventoryPage
      title="分层策略"
      status={state.status}
      error={state.status === 'error' ? state.message : undefined}
      retry={refreshAll}
      headerContent={<FilesystemTiering filesystem={filesystem} onChange={changeFilesystem} />}
      action={<Flex gap={12} align="center" wrap>
        <Link className="rbh-header-link" to="/policies/preview">预览迁移</Link>
        <Button type="primary" href="#/policies/new">新建策略</Button>
      </Flex>}
    >
      <InventoryStatistics variant="inline" items={statItems} />

      {showPolicyTable && (
        <div className="rbh-table-panel">
          <ProTable
            columns={[...columns, actions]}
            dataSource={rows}
            rowKey="id"
            search={false}
            options={false}
            headerTitle={filters}
            toolBarRender={refreshAction}
            pagination={pagination}
            scroll={{ x: 1130 }}
            locale={{
              emptyText: <NoData description={
                allRows.length ? '没有符合筛选条件的策略' : '暂无分层策略'
              } />,
            }}
          />
        </div>
      )}

      {showDraftTable && (
        <div className="rbh-table-panel">
          <ProTable
            columns={draftColumns}
            dataSource={visibleDrafts}
            rowKey={draftPath}
            search={false}
            options={false}
            headerTitle={showPolicyTable ? <span className="rbh-table-title">本地草稿</span> : filters}
            toolBarRender={showPolicyTable ? () => [] : refreshAction}
            pagination={pagination}
            scroll={{ x: 720 }}
            locale={{ emptyText: <NoData description="暂无符合条件的本地草稿" /> }}
          />
        </div>
      )}
    </InventoryPage>
  );
}
