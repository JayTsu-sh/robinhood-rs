import { PlayCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from '@umijs/max';
import { Alert, Button, Checkbox, Flex, Spin, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExecutionStatus, executionTime, isActiveRun, operationStateOptions } from '@/components/ExecutionStatus';
import PolicyJson from '@/components/PolicyJson';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import RunControls from '@/components/RunControls';
import RunOperations from '@/components/RunOperations';
import RunOverview from '@/components/RunOverview';
import { FilteredOperationResults, ReportDownload, RunDirectoryScope } from '@/components/RunResults';
import { executionFilters, getRun, operationFilters, operationStateFilterKey, runHistoryPath, type RunDetail } from '@/services/executions';
import { policyDetailsPath } from '@/services/policies';
import { useInventory } from '@/services/useInventory';
import '@/pages/run-details.css';

function RunReport({ run, params, refreshKey }: { run: RunDetail; params: URLSearchParams; refreshKey: number }) {
  const reports = useMemo(() => [operationFilters(params), operationFilters(params, true)], [params]);
  return (
    <Flex gap={16} vertical>
      {reports.map((filters) => {
        const { state, reason, fid, path, exceptionsOnly } = filters;
        const stateLabel = operationStateOptions.find(({ value }) => value === state)?.label ?? state;
        const scope = [
          stateLabel ?? (exceptionsOnly ? '失败、暂缓与结果未知' : '全部操作状态'),
          reason ? `原因包含「${reason}」` : undefined,
          fid ? `FID ${fid}` : undefined,
          path ? `路径包含「${path}」` : undefined,
        ].filter(Boolean).join(' · ');
        return <FilteredOperationResults key={JSON.stringify(filters)}
          id={run.idExact} filters={filters} refreshKey={refreshKey} scope={scope}
          title={exceptionsOnly ? '异常报告' : '运行报告'}
          action={<ReportDownload id={run.idExact} filters={filters} />} />;
      })}
      <RunDirectoryScope run={run} />
      <PolicyJson id={run.policyIdExact} revision={run.revisionExact} />
    </Flex>
  );
}

/**
 * 运行详情抽屉：执行记录列表之上的 850 详情，4 个页签与 `?tab=` 同步。
 *
 * 组件只在抽屉打开时挂载（Runs 按 `:id` 条件渲染），因此关闭时
 * `useEffect` 清理函数会同时清掉自动刷新定时器与 visibilitychange 监听。
 */
export default function RunDetailDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const [params, setParams] = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const selectedTab = params.get('tab');
  const tab = selectedTab === 'operations' || selectedTab === 'exceptions' || selectedTab === 'report' ? selectedTab : 'overview';
  const openTab = (value: string) => setParams(executionFilters(params, { tab: value === 'overview' ? undefined : value }));
  const openRunOperations = (value: 'operations' | 'exceptions') => setParams(executionFilters(params, {
    tab: value, fid: undefined, path: undefined, reason: undefined,
    [operationStateFilterKey(value === 'exceptions' ? true : undefined)]: undefined,
  }));
  const load = useCallback((signal: AbortSignal) => getRun(id, signal), [id]);
  const { state, refresh, refreshing } = useInventory(load, load, { keepPrevious: true });
  const run = state.status === 'ready' ? state.data : undefined;
  const refreshRun = useCallback(() => {
    refresh();
    setRefreshKey((value) => value + 1);
  }, [refresh]);
  const updating = run && (isActiveRun(run.state) || run.hasPendingOperations);
  useEffect(() => {
    if (!updating || !autoRefresh || refreshing) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'visible') refreshRun();
      else {
        // Refresh immediately when the operator returns to this tab.
        document.addEventListener('visibilitychange', refreshRun, { once: true });
      }
    }, 5000);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshRun);
    };
  }, [autoRefresh, updating, refreshing, refreshRun]);

  const fallback = state.status === 'error'
    ? <Alert type="error" showIcon message="读取运行失败" description={state.message}
      action={<Button onClick={refreshRun}>重试</Button>} />
    : <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>;

  return (
    <RightDrawerDetail
      open
      width={1000}
      title={`运行 #${id}`}
      icon={<PlayCircleOutlined />}
      // 副标题只用真实字段：策略名与开始时间；读不到开始时间就只保留策略名。
      subTitle={run ? [
        run.policyName ?? `策略 #${run.policyIdExact}`,
        run.startedAt != null ? `开始于 ${executionTime(run.startedAt)}` : undefined,
      ].filter(Boolean).join(' · ') : undefined}
      onClose={onClose}
      activeKey={tab}
      onTabChange={openTab}
      destroyInactiveTabs
      banner={(
        <div className="rbh-details rbh-run-details">
          <Flex gap={16} vertical>
            {state.status === 'ready' && state.refreshError && <Alert showIcon type="warning"
              message="刷新运行状态失败" description={state.refreshError} />}
            <div className="rbh-detail-meta">
              <Flex gap={8} align="center">
                <span>调度状态</span>
                <ExecutionStatus state={run?.state ?? 'queued'} />
              </Flex>
              {run && <>
                <Link to={policyDetailsPath(run.policyIdExact, run.revisionExact)}>
                  {run.policyName ?? `策略 #${run.policyIdExact}`} · 修订 {run.revisionExact}
                </Link>
                <Link to={runHistoryPath(run.policyIdExact)}>该策略的执行记录</Link>
              </>}
              {/* 自动刷新与刷新是跨页签工具，留在摘要行；暂停/恢复/取消随「执行总览」页签展示。 */}
              {updating && <Checkbox checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)}>自动刷新</Checkbox>}
              <Tooltip title="刷新运行">
                <Button type="text" aria-label="刷新运行" icon={<RedoOutlined aria-hidden />}
                  loading={refreshing} onClick={refreshRun} />
              </Tooltip>
            </div>
            {run?.hasPendingOperations && <Alert type="warning" showIcon message="仍有文件操作待核对" />}
          </Flex>
        </div>
      )}
      tabs={[
        { key: 'overview', label: '执行总览', children: run
          ? <div className="rbh-details rbh-run-details">
            <RunOverview run={run} refreshKey={refreshKey} onOpenTab={openRunOperations}
              controls={isActiveRun(run.state) ? <RunControls run={run} refresh={refreshRun} /> : undefined} />
          </div> : fallback },
        { key: 'operations', label: '逐文件明细', children: run
          ? <div className="rbh-details rbh-run-details"><RunOperations id={id} refreshKey={refreshKey} /></div> : fallback },
        { key: 'exceptions', label: '异常明细', children: run
          ? <div className="rbh-details rbh-run-details">
            <Flex gap={16} vertical>
              <RunDirectoryScope run={run} />
              <RunOperations id={id} refreshKey={refreshKey} exceptionsOnly />
            </Flex>
          </div> : fallback },
        { key: 'report', label: '报告', children: run
          ? <div className="rbh-details rbh-run-details"><RunReport run={run} params={params} refreshKey={refreshKey} /></div> : fallback },
      ]}
    />
  );
}
