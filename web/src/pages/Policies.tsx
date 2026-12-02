import { ExclamationCircleOutlined, SearchOutlined, WarningOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useParams, useSearchParams } from '@umijs/max';
import { Alert, Badge, Button, Flex, Grid, Input, Select, Tag, Tooltip, Typography, type TablePaginationConfig } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import NoData from '@/components/Display/NoData';
import { ExecutionStatus, executionTime, executionTrigger, LatestRunLink, runStateOptions } from '@/components/ExecutionStatus';
import { EMPTY_TEXT } from '@/components/utils/symbols';
import InventoryPage from '@/components/InventoryPage';
import StatisticFilterTag, { ToolbarFilterTags } from '@/components/StatisticFilterTag';
import PolicyDetailDrawer from '@/components/PolicyDetailDrawer';
import PolicyWizardDrawer from '@/pages/PolicyWizard';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import { StatisticInline, statisticIcon, type StatisticItem } from '@/components/Statistic';
import { migrationRisks } from '@/domain/migrationAlerts';
import { getRun, getRunStatistics, runDetailsPath, runHistoryPath, type LatestRun } from '@/services/executions';
import { listMigrationAlerts, policyDetailsPath, policyEditPath, type MigrationAlert } from '@/services/policies';
import { filesystemDetailsPath, listTieringPolicies, type TieringPolicy } from '@/services/tiering';
import { listResourceManagement, policyFilesystemLabel, policyFilesystemNames } from '@/services/resourceManagement';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';
import { usePolicyEvents } from '@/services/usePolicyEvents';
import './policies.css';

/** URL 上的启用状态参数只在工具栏回显，不再静默过滤列表。 */
const enabledLabels: Record<string, string> = { enabled: '已启用', disabled: '已停用' };

/**
 * 策略名链接：打开 `/policies/:id` 详情抽屉，同时保留列表来源参数
 * （如 ?filesystem=）；关闭抽屉后标签与地址原样回来。
 */
function PolicyLink({ id, name }: { id: string; name: string }) {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  next.delete('tab');
  return <Link to={`${policyDetailsPath(id)}${next.size ? `?${next}` : ''}`}>{name}</Link>;
}

type StatusFilter = 'all' | 'enabled' | 'disabled';

function LatestExecution({ run }: { run: LatestRun }) {
  // 列表摘要不含触发来源，仅为当前页可见的最新记录读取详情。
  const load = useCallback((signal: AbortSignal) => getRun(run.id, signal), [run.id]);
  const { state } = useInventory(load);
  const detail = state.status === 'ready' ? state.data : undefined;
  return <Flex className="rbh-policy-latest-execution" vertical gap={2}>
    <Flex className="rbh-policy-latest-execution-status" align="center" gap={8} wrap>
      <Badge color="#4096ff" />
      <ExecutionStatus state={run.state} reason={run.reason} hasPendingOperations={run.hasPendingOperations} />
      <Tooltip title={`执行记录#${run.id}`}><Link to={runDetailsPath(run.id)}>查看记录</Link></Tooltip>
    </Flex>
    <Typography.Text className="rbh-policy-latest-execution-meta" type="secondary">
      {detail ? executionTrigger(detail) : EMPTY_TEXT}
      {' · '}{executionTime(run.startedAt)}
    </Typography.Text>
  </Flex>;
}

function policyColumns(status: StatusFilter, fixed: 'left' | undefined, names: Record<string, string> | undefined,
  policies: TieringPolicy[], alerts: MigrationAlert[]): ProColumns<TieringPolicy>[] {
  return [
    { title: 'ID', dataIndex: 'id', width: 48, fixed },
    {
      title: '名称',
      dataIndex: 'name',
      width: 200,
      ellipsis: true,
      fixed,
      render: (_, row) => {
        const evidence = alerts.filter(({ firstPolicyId, secondPolicyId }) => firstPolicyId === row.id || secondPolicyId === row.id);
        const repeated = evidence.some(({ repeatedFiles }) => repeatedFiles > 0);
        const message = repeated ? '检测到反复迁移' : evidence.length ? '检测到往返迁移' :
          migrationRisks(row, policies).length ? '乒乓风险' : undefined;
        return message ? <Flex vertical gap={4}>
          <Typography.Text ellipsis><PolicyLink id={row.id} name={row.name} /></Typography.Text>
          <Tag style={{ alignSelf: 'flex-start' }} color={repeated ? 'error' : 'warning'}
            icon={repeated ? <ExclamationCircleOutlined /> : <WarningOutlined />}>{message}</Tag>
        </Flex> : <PolicyLink id={row.id} name={row.name} />;
      },
    },
    {
      title: '文件系统',
      dataIndex: 'filesystem',
      width: 285,
      render: (_, { filesystem }) => (
        <Link className="console-mono" to={filesystemDetailsPath(filesystem)}>{policyFilesystemLabel(names, filesystem)}</Link>
      ),
    },
    {
      title: '源池 → 目标池',
      width: 210,
      render: (_, row) => <span className="console-mono">{row.sourcePool} → {row.targetPool}</span>,
    },
    {
      title: '启用状态',
      key: 'enabled',
      width: 120,
      filterMultiple: false,
      filters: [
        { text: '全部', value: 'all' },
        { text: '已启用', value: 'enabled' },
        { text: '已停用', value: 'disabled' },
      ],
      // 默认「全部」不点亮漏斗；选中后回显勾选。
      filteredValue: status === 'all' ? null : [status],
      // 本地不删行：行过滤由下方 rows 按 URL 状态执行，筛选只负责回写地址。
      onFilter: () => true,
      render: (_, row) => <Tag color={row.enabled ? 'success' : 'default'}>{row.enabled ? '已启用' : '已停用'}</Tag>,
    },
    {
      title: '最近运行',
      width: 280,
      render: (_, row) => row.latestRun ? <LatestExecution key={row.latestRun.id} run={row.latestRun} /> : <LatestRunLink />,
    },
  ];
}

/** LISA 列表分页：右下、每页 10、不可改页大小，单页也展示总数文案。 */
const pagination: TablePaginationConfig = {
  defaultPageSize: 10,
  showSizeChanger: false,
  showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条/总共 ${total} 条`,
};

export default function Policies() {
  // `/policies/*` 是单条 splat 路由：
  // - `new` / `<id>/edit` 打开表单抽屉（新建 / 编辑策略）；
  // - `<id>` / `<id>/revisions/<修订>` 打开详情抽屉；
  // - 空串是列表。三者同属一条路由，开关抽屉不会卸载列表，筛选与分页得以保留。
  const { '*': splat = '' } = useParams();
  const creating = splat === 'new';
  const editing = creating ? null : /^([^/]+)\/edit$/.exec(splat);
  const wizardActive = creating || Boolean(editing);
  const wizardId = editing?.[1];
  const detail = !wizardActive && splat
    ? /^([^/]+?)(?:\/revisions\/([^/]+))?$/.exec(splat) : null;
  const detailId = detail?.[1];
  const detailRevision = detail?.[2];
  const [params, setParams] = useSearchParams();
  const filesystem = params.get('filesystem');
  const navigate = useNavigate();

  // 远端口径：带 ?filesystem= 查看关联策略时放开 configuredOnly，
  // 让尚未完成配置的策略也能出现在关联视图里。
  const configuredOnly = !filesystem;
  const loadMembership = useCallback(async (signal: AbortSignal) => {
    const { resources } = await listResourceManagement(signal);
    return { registrations: resources, names: policyFilesystemNames(resources) };
  }, []);
  const { state: membership, refresh: refreshMembership, refreshAsync: reloadMembership } = useInventory(loadMembership, loadMembership, {
    keepPrevious: true, queueRefresh: true,
  });
  useResourceEvents(undefined, refreshMembership);
  const names = membership.status === 'ready' && !membership.refreshError ? membership.data.names : undefined;
  const loadPolicies = useCallback((signal: AbortSignal) =>
    listTieringPolicies(signal, { includeLatestRun: true, configuredOnly }), [configuredOnly]);
  const { state, refresh } = useInventory(loadPolicies, loadPolicies, { keepPrevious: true, queueRefresh: true });
  const { state: alertState, refresh: refreshAlerts } = useInventory(listMigrationAlerts, listMigrationAlerts, {
    keepPrevious: true, queueRefresh: true,
  });
  useEffect(() => {
    const timer = window.setInterval(refreshAlerts, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshAlerts]);
  const alerts = alertState.status === 'ready' ? alertState.data : [];
  const alertError = alertState.status === 'error' ? alertState.message :
    alertState.status === 'ready' ? alertState.refreshError : undefined;
  // SSE 静默刷新：只更新数据，不改分页、不回第 1 页（运行中的策略不会把用户弹回首页）。
  const refreshAll = useCallback(() => {
    refresh();
  }, [refresh]);
  usePolicyEvents(refreshAll);

  const [search, setSearch] = useState('');
  const [runState, setRunState] = useState('all');
  const [applied, setApplied] = useState({ q: '', runState: 'all' });
  const [page, setPage] = useState(1);
  // 关闭详情抽屉统一补偿一次列表刷新（详情里的启用/停用会改列表状态）。
  // 打开详情与同页切换到另一条策略（id→id）都不触发列表请求。
  const wasDetailOpen = useRef(false);
  useEffect(() => {
    if (wasDetailOpen.current && !detailId) refresh();
    wasDetailOpen.current = Boolean(detailId);
  }, [detailId, refresh]);

  /** 用户主动刷新（重试、启停/删除后的补偿）：刷新数据并回第 1 页。 */
  function reloadAll() {
    setPage(1);
    refresh();
    refreshAlerts();
  }

  /** 查询两态：输入与运行状态先留在草稿里，点「查询」或回车才生效并回第 1 页。 */
  function applyQuery() {
    setApplied({ q: search.trim().toLowerCase(), runState });
    setPage(1);
  }

  function resetFilters() {
    setSearch('');
    setRunState('all');
    setApplied({ q: '', runState: 'all' });
    const next = new URLSearchParams(params);
    for (const key of ['enabled', 'filesystem', 'policy']) next.delete(key);
    setParams(next);
    setPage(1);
  }

  // 打开新建/编辑表单抽屉时保留列表筛选与分页参数（?filesystem= / ?enabled= 等），
  // 关闭抽屉后地址原样回来；只剔除表单自己的 ?draft= 与详情抽屉的 ?tab=。
  const wizardQuery = (() => {
    const next = new URLSearchParams(params);
    next.delete('draft');
    next.delete('tab');
    return next.size ? `?${next}` : '';
  })();

  const fixed = Grid.useBreakpoint().lg ? 'left' : undefined;
  const allRows = state.status === 'ready' ? state.data : [];
  const actions: ProColumns<TieringPolicy> = {
    title: '操作',
    width: 210,
    fixed,
    render: (_, row) => {
      return (
        <Flex gap={10} align="center" style={{ whiteSpace: 'nowrap' }} onClick={(event) => event.stopPropagation()}>
          {row.editable && <Link to={`${policyEditPath(row.id)}${wizardQuery}`}>编辑</Link>}
          <PolicyExecutionActions
            key={row.revision}
            id={row.id}
            revision={row.revision}
            name={row.name}
            enabled={row.enabled}
            mode={row.mode}
            latestRun={row.latestRun}
            showDelete
            onRefresh={reloadAll}
            compact
            showToggle
            enablingRisks={row.enabled ? undefined : migrationRisks({ ...row, enabled: true }, allRows)}
            moreActions={[{
              key: 'history',
              title: '执行记录',
              handle: () => navigate(runHistoryPath(row.id)),
            }]}
          />
        </Flex>
      );
    },
  };

  const policyId = params.get('policy');
  const requestedStatus = params.get('enabled');
  const statusFilter: StatusFilter = requestedStatus === 'enabled' || requestedStatus === 'disabled' ? requestedStatus : 'all';
  const statusLabel = statusFilter === 'all' ? undefined : enabledLabels[statusFilter];

  const [idColumn, nameColumn, ...otherColumns] = policyColumns(statusFilter, fixed, names, allRows, alerts);

  function dropParam(key: string) {
    const next = new URLSearchParams(params);
    next.delete(key);
    setParams(next);
    setPage(1);
  }

  const q = applied.q;
  const matchesQuery = (values: string[]) => !q || values.some((value) => value.toLowerCase().includes(q));
  const matchesStatus = (row: TieringPolicy) =>
    statusFilter === 'all' || row.enabled === (statusFilter === 'enabled');
  // ?filesystem= 仍是客户端过滤：与启用状态、关键字、运行状态组合生效；
  // 工具栏 Tag 只负责回显与移除，不再让筛选只剩外观。
  const scopedRows = filesystem ? allRows.filter((row) => row.filesystem === filesystem) : allRows;
  const rows = scopedRows.filter((row) =>
    (!policyId || String(row.id) === policyId) &&
    matchesStatus(row) &&
    matchesQuery([row.name, row.id, row.filesystem, policyFilesystemLabel(names, row.filesystem), row.sourcePool, row.targetPool]) &&
    (applied.runState === 'all' || (row.latestRun?.state ?? 'never') === applied.runState),
  );
  function toggleStatusFilter(target: 'enabled' | 'disabled') {
    const next = new URLSearchParams(params);
    if (statusFilter === target) next.delete('enabled'); else next.set('enabled', target);
    setParams(next);
    setPage(1);
  }

  const statItems: StatisticItem[] = [
    {
      key: 'enabled',
      title: '已启用',
      value: scopedRows.filter((row) => row.enabled).length,
      icon: statisticIcon('success'),
      accent: 'success',
      active: statusFilter === 'enabled',
      ariaLabel: '筛选已启用策略',
      onClick: () => toggleStatusFilter('enabled'),
    },
    {
      key: 'disabled',
      title: '已停用',
      value: scopedRows.filter((row) => !row.enabled).length,
      accent: 'muted',
      active: statusFilter === 'disabled',
      ariaLabel: '筛选已停用策略',
      onClick: () => toggleStatusFilter('disabled'),
    },
  ];

  // 工具栏左组：新建策略锚点（保留链接语义）在最左，其后是 URL 来源标签。
  const toolbarLeft = (
    <Flex className="rbh-policies-leading" align="center" gap={8} wrap>
      <Button type="primary" href={`#/policies/new${wizardQuery}`}>新建策略</Button>
      {filesystem && <Tag closable onClose={() => dropParam('filesystem')}>文件系统 {filesystem}</Tag>}
      {policyId && <Tag closable onClose={() => dropParam('policy')}>策略 ID {policyId}</Tag>}
    </Flex>
  );

  // 右组合并成单个可换行节点：运行状态 → 搜索 → 查询（刷新按钮已随上游删除，刷新改由 SSE 驱动）。
  const toolbarRight = (
    <Flex key="tools" className="rbh-policies-tools" align="center" gap={8} wrap>
      {statusLabel && <ToolbarFilterTags><StatisticFilterTag label={statusLabel} onClear={() => dropParam('enabled')} /></ToolbarFilterTags>}
      <Select
        aria-label="当前或最近运行状态"
        style={{ minWidth: 180 }}
        popupMatchSelectWidth={200}
        listHeight={400}
        value={runState}
        onChange={setRunState}
        virtual={false}
        options={[
          { value: 'all', label: '全部运行状态' },
          { value: 'never', label: '暂无运行记录' },
          ...runStateOptions,
        ]}
      />
      <Input
        className="rbh-policies-search"
        aria-label="搜索策略"
        type="search"
        prefix={<SearchOutlined aria-hidden />}
        placeholder="搜索名称、ID、文件系统或池"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        onPressEnter={applyQuery}
      />
      <Button onClick={applyQuery}>查询</Button>
      <Button onClick={resetFilters} disabled={!search && runState === 'all' && !applied.q && applied.runState === 'all' && statusFilter === 'all' && !filesystem && !policyId}>重置筛选</Button>
    </Flex>
  );

  /**
   * 关闭策略详情：回 `/policies` 并保留列表来源参数（如 ?filesystem=），
   * 只剔除抽屉自己的 ?tab=。
   *
   * 同一次点击可能已经导航到别处（品牌链接、侧栏菜单、列表里另一条策略），
   * 只有地址栏仍停留「当前这条详情」时才由关闭逻辑回列表，否则直接返回。
   */
  function closeDetail() {
    const hash = window.location.hash;
    const route = hash.replace(/^#/, '').split('?')[0];
    if (!splat || route !== `/policies/${splat}`) return;
    const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
    next.delete('tab');
    navigate(`/policies${next.size ? `?${next}` : ''}`);
  }

  /**
   * 关闭表单抽屉：回 `/policies` 并保留列表来源参数（如 ?filesystem=），
   * 只剔除表单自己的 ?draft=；列表筛选与分页状态原样保留。
   */
  function closeWizard() {
    const hash = window.location.hash;
    const route = hash.replace(/^#/, '').split('?')[0];
    if (!wizardActive || route !== `/policies/${splat}`) return;
    const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
    next.delete('draft');
    navigate(`/policies${next.size ? `?${next}` : ''}`);
  }

  return (
    <>
      <InventoryPage
        title="分层策略"
        status={state.status}
        error={state.status === 'error' ? state.message : undefined}
        refreshError={state.status === 'ready' ? state.refreshError : undefined}
        retry={reloadAll}
      >
        <StatisticInline items={statItems} className="rbh-policy-statistics" />
        {state.status === 'ready' && alertError && <Alert type="warning" showIcon message="迁移告警暂不可用" description={alertError}
          action={<Button onClick={refreshAlerts}>重新读取告警</Button>} />}

        {/* 页面专属 class：窄屏工具栏规则收窄到本页表卡，不外溢到共享表卡。 */}
        <div className="rbh-table-panel rbh-policies-panel">
          <ProTable
            columns={[idColumn, nameColumn, actions, ...otherColumns]}
            size="middle"
            dataSource={rows}
            rowKey="id"
            search={false}
            options={false}
            headerTitle={toolbarLeft}
            toolBarRender={() => [toolbarRight]}
            pagination={{ ...pagination, current: page, onChange: (next) => setPage(next) }}
            onChange={(_, tableFilters, __, extra) => {
              // 分页/排序不重置页码；只有列筛选变化才回第 1 页并把值写回 URL。
              if (extra.action !== 'filter') return;
              const chosen = tableFilters.enabled?.[0] == null ? 'all' : String(tableFilters.enabled[0]);
              const next = new URLSearchParams(params);
              if (chosen === 'all') next.delete('enabled'); else next.set('enabled', chosen);
              if (next.toString() !== params.toString()) setParams(next);
              setPage(1);
            }}
            scroll={{ x: 1300 }}
            locale={{
              emptyText: <NoData description={allRows.length ? '没有符合筛选条件的策略' : '暂无分层策略'} />,
            }}
          />
        </div>

      </InventoryPage>

      {detailId && (
        <PolicyDetailDrawer
          key={splat}
          id={detailId}
          revision={detailRevision}
          filesystemNames={names}
          policies={allRows}
          migrationAlerts={alerts.filter(({ firstPolicyId, secondPolicyId }) => firstPolicyId === detailId || secondPolicyId === detailId)}
          onClose={closeDetail}
        />
      )}

      {wizardActive && (
        <PolicyWizardDrawer
          key={wizardId ?? 'new'}
          id={wizardId}
          policies={allRows}
          registrations={membership.status === 'ready' ? membership.data.registrations : undefined}
          filesystemNames={names}
          membershipError={membership.status === 'error' ? membership.message :
            membership.status === 'ready' ? membership.refreshError : undefined}
          refreshMembership={refreshMembership}
          reloadMembership={reloadMembership}
          onClose={closeWizard}
        />
      )}
    </>
  );
}
