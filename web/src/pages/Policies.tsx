import { SearchOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useParams, useSearchParams } from '@umijs/max';
import { Button, Flex, Input, Select, Tag, type TablePaginationConfig } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import ActionColumn from '@/components/Display/ActionColumn';
import NoData from '@/components/Display/NoData';
import { isActiveRun, LatestRunLink, runStateOptions } from '@/components/ExecutionStatus';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import PolicyDetailDrawer from '@/components/PolicyDetailDrawer';
import PolicyWizardDrawer from '@/pages/PolicyWizard';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import type { StatisticIconKind } from '@/components/Statistic';
import { getRunStatistics, runDetailsPath, runHistoryPath } from '@/services/executions';
import { policyDetailsPath, policyEditPath } from '@/services/policies';
import { draftPath, listPolicyDrafts, policyDraftsChangedEvent, type PolicyDraft } from '@/services/policyDrafts';
import { filesystemDetailsPath, listTieringPolicies, type TieringPolicy } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import { usePolicyEvents } from '@/services/usePolicyEvents';
import './policies.css';

/** URL 上的启用状态参数只在工具栏回显，不再静默过滤列表。 */
const enabledLabels: Record<string, string> = { enabled: '已启用', disabled: '已停用', draft: '草稿' };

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

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'draft';

/**
 * 启用状态列筛选：选项沿用被移除的「全部状态」下拉（全部/已启用/已停用/草稿），
 * 草稿仅在未按文件系统查看时提供；筛选值与 URL ?enabled= 双向同步（重置=全部）。
 */
function policyColumns(status: StatusFilter, filesystemScoped: boolean): ProColumns<TieringPolicy>[] {
  return [
    {
      title: '策略名称',
      dataIndex: 'name',
      width: 220,
      fixed: 'left',
      render: (_, row) => <PolicyLink id={row.id} name={row.name} />,
    },
    { title: '策略 ID', dataIndex: 'id', width: 105 },
    {
      title: '文件系统',
      dataIndex: 'filesystem',
      width: 145,
      render: (_, { filesystem }) => (
        <Link className="console-mono" to={filesystemDetailsPath(filesystem)}>{filesystem}</Link>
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
        ...(filesystemScoped ? [] : [{ text: '草稿', value: 'draft' }]),
      ],
      // 默认「全部」不点亮漏斗；选中后回显勾选。
      filteredValue: status === 'all' ? null : [status],
      // 本地不删行：行过滤由下方 rows 按 URL 状态执行，筛选只负责回写地址。
      onFilter: () => true,
      render: (_, row) => <Tag color={row.enabled ? 'success' : 'default'}>{row.enabled ? '已启用' : '已停用'}</Tag>,
    },
    {
      title: '当前或最近运行',
      width: 205,
      render: (_, row) => <LatestRunLink run={row.latestRun} />,
    },
  ];
}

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
  const draftSlot = params.get('draft') ?? undefined;
  const navigate = useNavigate();

  // 远端口径：带 ?filesystem= 查看关联策略时放开 configuredOnly，
  // 让尚未完成配置的策略也能出现在关联视图里。
  const configuredOnly = !filesystem;
  const loadPolicies = useCallback((signal: AbortSignal) =>
    listTieringPolicies(signal, { includeLatestRun: true, configuredOnly }), [configuredOnly]);
  const { state, refresh } = useInventory(loadPolicies, loadPolicies, { keepPrevious: true, queueRefresh: true });
  const { state: statState, refresh: refreshStats } = useInventory(getRunStatistics, getRunStatistics, {
    keepPrevious: true, queueRefresh: true,
  });
  // SSE 静默刷新：只更新数据，不改分页、不回第 1 页（运行中的策略不会把用户弹回首页）。
  const refreshAll = useCallback(() => {
    refresh();
    refreshStats();
  }, [refresh, refreshStats]);
  usePolicyEvents(refreshAll);
  const stats = statState.status === 'ready' ? statState.data : undefined;

  const [search, setSearch] = useState('');
  const [runState, setRunState] = useState('all');
  const [applied, setApplied] = useState({ q: '', runState: 'all' });
  const [page, setPage] = useState(1);
  // 草稿只存在 localStorage：向导保存/删除后派发自定义事件，常驻列表据此重读；
  // `storage` 事件对同一页面不触发，不能用它做同页同步。
  const [drafts, setDrafts] = useState(listPolicyDrafts);
  useEffect(() => {
    const sync = () => setDrafts(listPolicyDrafts());
    window.addEventListener(policyDraftsChangedEvent, sync);
    return () => window.removeEventListener(policyDraftsChangedEvent, sync);
  }, []);

  // 兜底：路由离开向导（splat 从 new/<id>/edit 变空）时再对齐一次草稿，
  // 覆盖事件早于列表订阅建立或向导走了其他入口的情况。
  const wasWizardOpen = useRef(false);
  useEffect(() => {
    if (wasWizardOpen.current && !wizardActive) setDrafts(listPolicyDrafts());
    wasWizardOpen.current = wizardActive;
  }, [wizardActive]);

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
    refreshStats();
  }

  /** 查询两态：输入与运行状态先留在草稿里，点「查询」或回车才生效并回第 1 页。 */
  function applyQuery() {
    setApplied({ q: search.trim().toLowerCase(), runState });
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

  // 操作列：编辑、立即运行（或查看当前运行）内联，运行记录收进「更多」下拉。
  // 「立即运行」保持 Button 语义与禁用条件，触发 PolicyExecutionActions 的确认弹窗。
  // 任务 38：操作列前移到名称列右侧（第二列），并与名称列一起 fixed left 冻结。
  const actions: ProColumns<TieringPolicy> = {
    title: '操作',
    width: 175,
    fixed: 'left',
    render: (_, row) => {
      const active = row.latestRun?.revision === row.revision && isActiveRun(row.latestRun?.state);
      return (
        <Flex gap={16} align="center" wrap onClick={(event) => event.stopPropagation()}>
          {row.editable && <Link to={`${policyEditPath(row.id)}${wizardQuery}`}>编辑</Link>}
          <PolicyExecutionActions
            key={row.revision}
            id={row.id}
            revision={row.revision}
            name={row.name}
            enabled={row.enabled}
            latestRun={row.latestRun}
            showDelete
            onRefresh={reloadAll}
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

  const policyId = params.get('policy');
  const requestedStatus = params.get('enabled');
  // 上游口径：文件系统作用域视图不提供「草稿」筛选，
  // URL 残留的 ?enabled=draft 在这里归一化为「全部」，工具栏标签同步不显示。
  const statusFilter: StatusFilter = requestedStatus === 'enabled' || requestedStatus === 'disabled' ||
    (!filesystem && requestedStatus === 'draft') ? requestedStatus : 'all';
  const statusLabel = statusFilter === 'all' ? undefined : enabledLabels[statusFilter];

  // 任务 38：列顺序改为 [名称, 操作, ...其余]，两列都冻结在左侧，横向滚动时保持可见。
  const policyTableColumns = policyColumns(statusFilter, Boolean(filesystem));

  function dropParam(key: string) {
    const next = new URLSearchParams(params);
    next.delete(key);
    setParams(next);
    setPage(1);
  }

  const allRows = state.status === 'ready' ? state.data : [];
  const q = applied.q;
  const matchesQuery = (values: string[]) => !q || values.some((value) => value.toLowerCase().includes(q));
  // 「草稿」只代表本地草稿，策略表不再有行；其余状态按精确启用值匹配。
  const matchesStatus = (row: TieringPolicy) =>
    statusFilter === 'all' || (statusFilter !== 'draft' && row.enabled === (statusFilter === 'enabled'));
  // ?filesystem= 仍是客户端过滤：与启用状态、关键字、运行状态组合生效；
  // 工具栏 Tag 只负责回显与移除，不再让筛选只剩外观。
  const rows = allRows.filter((row) =>
    (!policyId || String(row.id) === policyId) &&
    (!filesystem || row.filesystem === filesystem) &&
    matchesStatus(row) &&
    matchesQuery([row.name, row.id, row.filesystem, row.sourcePool, row.targetPool]) &&
    (applied.runState === 'all' || (row.latestRun?.state ?? 'never') === applied.runState),
  );
  // 草稿表沿用原规则：运行状态筛选下隐藏；仅「全部」或「草稿」两种启用状态下可见；
  // 文件系统关联视图与按 policyId 过滤的视图都不展示无关的本地草稿。
  const visibleDrafts = !filesystem && !policyId && applied.runState === 'all' &&
    (statusFilter === 'all' || statusFilter === 'draft')
    ? drafts.filter(({ values }) => matchesQuery([values.name, values.filesystem, values.sourcePool, values.targetPool]))
    : [];

  // LISA 口径：统计项为「数字在上、标签在下」的内联条；成功/进行中的图标只标注可归类项。
  // 列表始终全量，统计也只按全量口径。
  const statItems: [string, number | string, StatisticIconKind?][] = [
    ['已保存策略', allRows.length],
    ['已启用策略', allRows.filter(({ enabled: policyEnabled }) => policyEnabled).length, 'success'],
    ['本地草稿', drafts.length],
    ['全局活动执行', stats ? stats.queued + stats.running + stats.paused : '—', 'warning'],
    ['近 24 小时全局完成对象', stats?.completedLastDay ?? '—', 'success'],
  ];

  // 工具栏左组：新建策略锚点（保留链接语义）在最左，其后是 URL 来源标签。
  const toolbarLeft = (
    <Flex className="rbh-policies-leading" align="center" gap={8} wrap>
      <Button type="primary" href={`#/policies/new${wizardQuery}`}>新建策略</Button>
      {filesystem && <Tag closable onClose={() => dropParam('filesystem')}>文件系统 {filesystem}</Tag>}
      {statusLabel && <Tag closable onClose={() => dropParam('enabled')}>{statusLabel}</Tag>}
      {policyId && <Tag closable onClose={() => dropParam('policy')}>策略 ID {policyId}</Tag>}
    </Flex>
  );

  // 右组合并成单个可换行节点：运行状态 → 搜索 → 查询（刷新按钮已随上游删除，刷新改由 SSE 驱动）。
  const toolbarRight = (
    <Flex key="tools" className="rbh-policies-tools" align="center" gap={8} wrap>
      <Select
        aria-label="当前或最近运行状态"
        value={runState}
        onChange={setRunState}
        virtual={false}
        options={[
          { value: 'all', label: '全部运行状态' },
          { value: 'never', label: '未执行' },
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
        <InventoryStatistics variant="inline" items={statItems} />

        {/* 页面专属 class：窄屏工具栏规则收窄到本页表卡，不外溢到共享表卡。 */}
        <div className="rbh-table-panel rbh-policies-panel">
          <ProTable
            columns={[policyTableColumns[0], actions, ...policyTableColumns.slice(1)]}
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
            scroll={{ x: 1180 }}
            locale={{
              emptyText: <NoData description={allRows.length ? '没有符合筛选条件的策略' : '暂无分层策略'} />,
            }}
          />
        </div>

        {(visibleDrafts.length > 0 || statusFilter === 'draft') && (
          <div className="rbh-table-panel">
            <ProTable
              columns={draftColumns}
              dataSource={visibleDrafts}
              rowKey={draftPath}
              search={false}
              options={false}
              headerTitle={<span className="rbh-table-title">本地草稿</span>}
              pagination={pagination}
              scroll={{ x: 720 }}
              locale={{ emptyText: <NoData description="暂无符合条件的本地草稿" /> }}
            />
          </div>
        )}
      </InventoryPage>

      {detailId && (
        <PolicyDetailDrawer
          key={splat}
          id={detailId}
          revision={detailRevision}
          onClose={closeDetail}
        />
      )}

      {wizardActive && (
        <PolicyWizardDrawer
          key={`${wizardId ?? 'new'}/${draftSlot ?? ''}`}
          id={wizardId}
          slot={draftSlot}
          onClose={closeWizard}
        />
      )}
    </>
  );
}
