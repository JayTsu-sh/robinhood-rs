import { EMPTY_TEXT } from '@/components/utils/symbols';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { useSearchParams } from '@umijs/max';
import { Button, Descriptions, Drawer, Empty, Flex, Input, Select, Typography } from 'antd';
import { Fragment, useCallback, useMemo, useState } from 'react';
import CursorResults from '@/components/CursorResults';
import { ExecutionStatus, exceptionStates, executionTime, FileBytes, logicalBytes, operationStateOptions } from '@/components/ExecutionStatus';
import { fileResultReason, FilteredOperationResults, ReportDownload } from '@/components/RunResults';
import { poolMigration } from '@/domain/tieringPolicy';
import {
  executionFilters, listOperations, operationFilters, operationStateFilterKey, type FileOperation, type OperationFilters,
} from '@/services/executions';

const troubleshooting: Record<string, string> = {
  source_pool_changed: '核对该 FID 的实际布局与策略源池。',
  source_generation_changed: '文件在运行期间发生变化。检查最近写入并重新计算候选。',
  indexed_link_paths_changed: '核对实际硬链接和索引中的路径，等待目录变更进入索引。',
  target_pool_free_space_below_minimum: '检查目标池空闲空间和已经开始的迁移占用。',
  target_pool_capacity_unavailable: '检查目标池的 OST 容量采集是否完整。',
  unresolved_operation: '查看此文件上一次执行的记录。',
};

const actionLabels: Record<string, string> = {
  [poolMigration]: '池迁移',
  'lustre.hsm.archive': '归档',
  'lustre.hsm.release': '释放在线数据',
  'lustre.hsm.restore': '恢复在线数据',
};

function FileResultDetail({ row, close }: { row: FileOperation | undefined; close: () => void }) {
  const evidence = row?.completionEvidence;
  const layout = evidence?.source === 'lustre_layout' ? evidence : undefined;
  const plan = row?.migrationPlan;
  const indices = layout?.ostIndices;
  const observedAt = layout?.observedAtMicros;
  const isMigration = row?.action === poolMigration;
  return (
    <Drawer title="文件结果" open={Boolean(row)} onClose={close} width={560} style={{ maxWidth: '100vw' }}>
      {row && <>
        <Descriptions column={1} items={[
          { key: 'filesystem', label: '文件系统', children: row.filesystem },
          { key: 'fid', label: 'FID', children: <span className="console-mono">{row.fid}</span> },
          { key: 'paths', label: '检查时记录的路径', children: row.paths?.join('、') || EMPTY_TEXT },
          { key: 'state', label: '处理结果', children: <ExecutionStatus state={row.state} operation isPoolMigration={isMigration} /> },
          { key: 'reason', label: '原因', children: fileResultReason(row.reason) },
          ...(row.reason && troubleshooting[row.reason] ? [
            { key: 'troubleshooting', label: '排查建议', children: troubleshooting[row.reason] },
          ] : []),
          { key: 'action', label: '处理方式', children: actionLabels[row.action] ?? row.action },
          ...(isMigration ? [] : [
            { key: 'attempted', label: '曾尝试提交', children: row.attempted ? '是' : '否' },
            { key: 'accepted', label: 'Lustre 接收时间', children: executionTime(row.acceptedAt) },
          ]),
          { key: 'retries', label: '重试次数', children: row.attemptCount == null ? EMPTY_TEXT : Math.max(0, row.attemptCount - 1) },
          { key: 'size', label: '文件大小', children: <FileBytes value={row.sizeExact} /> },
          { key: 'finished', label: '处理结束时间', children: executionTime(row.finishedAt) },
          { key: 'checked', label: '最后检查时间', children: executionTime(row.lastCheckedAt) },
          ...(plan ? [
            { key: 'source', label: '计划源池', children: plan.sourcePool },
            { key: 'target', label: '计划目标池', children: plan.targetPool },
            { key: 'stripe', label: '计划条带数 / 大小', children: `${plan.stripeCount} / ${logicalBytes(String(plan.stripeSize))}` },
          ] : []),
          ...(layout ? [
            { key: 'pool', label: '核实时所在池', children: typeof layout.pool === 'string' ? layout.pool : EMPTY_TEXT },
            { key: 'osts', label: '实际 OST 索引', children: Array.isArray(indices) && indices.length ? indices.join('、') : EMPTY_TEXT },
            { key: 'observed', label: '确认时间', children: executionTime(typeof observedAt === 'number' ? observedAt / 1000 : null) },
          ] : []),
          ...(row.reason && fileResultReason(row.reason) !== row.reason ? [
            { key: 'reason-code', label: '技术详情', children: <code className="console-execution-reason">{row.reason}</code> },
          ] : []),
        ]} />
        {evidence && !layout && (
          <pre className="console-mono" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(evidence, null, 2)}</pre>
        )}
      </>}
    </Drawer>
  );
}

function OperationFilterForm({ filter, apply, isPoolMigration }: { filter: OperationFilters; apply: (filter: OperationFilters) => void; isPoolMigration?: boolean }) {
  const [values, setValues] = useState(filter);
  const hasFilter = ({ state, reason, fid, path }: OperationFilters) => Boolean(state || reason || fid || path);
  const statuses = operationStateOptions(isPoolMigration);
  return (
    <form className="console-controls" onSubmit={(event) => {
      event.preventDefault();
      apply(values);
    }}>
      <label>
        <Flex vertical gap={4}>文件 FID<Input placeholder="[0x200000401:0x1:0x0]"
          className="console-mono" maxLength={64} value={values.fid ?? ''}
          onChange={(event) => setValues({ ...values, fid: event.target.value })} /></Flex>
      </label>
      <label>
        <Flex vertical gap={4}>路径包含<Input value={values.path ?? ''} maxLength={4096}
          onChange={(event) => setValues({ ...values, path: event.target.value })} /></Flex>
      </label>
      <Flex vertical gap={4} className="console-execution-filter">
        <span>处理结果</span>
        <Select aria-label="处理结果" placeholder="全部结果" allowClear virtual={false}
          options={filter.exceptionsOnly ? statuses.filter(({ value }) => exceptionStates.includes(value)) : statuses} value={values.state}
          onChange={(state) => setValues({ ...values, state })} />
      </Flex>
      <label>
        <Flex vertical gap={4}>原因码包含<Input placeholder="例如 source_pool_changed" value={values.reason ?? ''} maxLength={255}
          onChange={(event) => setValues({ ...values, reason: event.target.value })} /></Flex>
      </label>
      <Flex gap={8} align="center" style={{ alignSelf: 'end' }}>
        <Button type="primary" htmlType="submit">查询</Button>
        <Button disabled={!hasFilter(filter) && !hasFilter(values)}
          onClick={() => { setValues({}); apply({}); }}>重置筛选</Button>
      </Flex>
    </form>
  );
}

export default function RunOperations({ id, refreshKey, exceptionsOnly, isPoolMigration }: {
  id: string; refreshKey: number; exceptionsOnly?: true; isPoolMigration?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const [sequence, setSequence] = useState(0);
  const [selected, setSelected] = useState<string>();
  const filter = useMemo(() => operationFilters(params, exceptionsOnly), [params, exceptionsOnly]);
  const { fid, state, reason, path } = filter;
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => listOperations(id, filter, cursor, signal),
    [id, filter],
  );
  const filterKey = JSON.stringify(filter);
  const columns: ProColumns<FileOperation>[] = [
    { title: 'FID / 文件系统', width: 245, fixed: 'left', render: (_, row) => (
      <Flex vertical gap={4}>
        <span className="console-mono">{row.fid}</span>
        <Typography.Text type="secondary">{row.filesystem}</Typography.Text>
      </Flex>
    ) },
    { title: '操作', width: 128, fixed: 'left', render: (_, row) => <Button type="link" onClick={() => setSelected(row.idExact)}>查看文件结果</Button> },
    { title: '处理方式', dataIndex: 'action', width: 125, render: (_, row) => actionLabels[row.action] ?? row.action },
    { title: '处理结果', width: 120, render: (_, row) => (
      <ExecutionStatus state={row.state} operation isPoolMigration={row.action === poolMigration} />
    ) },
    { title: '检查时记录的路径', width: 240, render: (_, { paths }) => paths?.length
      ? <span className="console-mono">{paths.join('、')}</span> : EMPTY_TEXT },
    { title: '原因', width: 240, render: (_, row) => <span title={row.reason ?? undefined}>{fileResultReason(row.reason)}</span> },
    { title: '文件大小', width: 125, render: (_, row) => <FileBytes value={row.sizeExact} /> },
  ];

  function apply(values: OperationFilters) {
    setParams(executionFilters(params, {
      fid: values.fid, [operationStateFilterKey(exceptionsOnly)]: values.state, reason: values.reason, path: values.path,
    }));
    setSequence((value) => value + 1);
  }

  return (
    <div className="console-table">
      <OperationFilterForm key={filterKey} filter={filter} apply={apply} isPoolMigration={isPoolMigration} />
      <Fragment key={`${filterKey}/${sequence}`}>
        <FilteredOperationResults id={id} filters={filter} refreshKey={refreshKey}
          title={exceptionsOnly ? '原因汇总' : '文件结果汇总'} showReasons={exceptionsOnly} isPoolMigration={isPoolMigration}
          action={exceptionsOnly && <ReportDownload id={id} filters={filter} />} />
        <CursorResults load={load} refreshKey={refreshKey}>
          {(rows) => <>
            <ProTable columns={columns} rowKey="idExact" dataSource={rows} search={false}
              toolBarRender={false} pagination={false} scroll={{ x: 1323 }}
              locale={{ emptyText: <Empty className="console-empty" image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={fid || state || reason || path ? '没有符合筛选条件的操作' :
                  exceptionsOnly ? '暂无异常操作' : '暂无逐文件操作'} /> }} />
            <FileResultDetail row={rows.find((row) => row.idExact === selected)} close={() => setSelected(undefined)} />
          </>}
        </CursorResults>
      </Fragment>
    </div>
  );
}
