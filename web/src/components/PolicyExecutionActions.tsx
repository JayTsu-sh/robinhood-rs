import { Link, useNavigate } from '@umijs/max';
import { InfoCircleOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Input, Modal, Tooltip, Typography } from 'antd';
import { MigrationRiskAlert } from '@/components/PolicyMigrationAlerts';
import type { MigrationRisk } from '@/domain/migrationAlerts';
import { useEffect, useRef, useState } from 'react';
import { runDetailsPath, type LatestRun } from '@/services/executions';
import { deletePolicy, requestPolicyRun, setPolicyEnabled, writeError, writerTransportAllowed } from '@/services/policies';
import { requestError } from '@/services/useInventory';
import { isActiveRun } from './ExecutionStatus';
import ActionColumn, { type ActionColumnItem } from './Display/ActionColumn';

const linkStyle = { padding: 0, height: 'auto', lineHeight: 'inherit', border: 0 };

const labels = { enable: '启用', disable: '停用', run: '立即运行', delete: '删除' };
type Action = keyof typeof labels;
const explanations: Record<Exclude<Action, 'run'>, string> = {
  enable: '启用后可以手动运行，策略也会按配置自动触发。',
  disable: '停用后会停止后续运行和新文件处理。已开始的文件操作仍可能完成。',
  delete: '删除后将停止后续运行，解除策略与文件系统的关联，并删除该策略的全部执行记录。',
};

interface Props {
  id: string;
  revision: string;
  name: string;
  enabled: boolean;
  mode: 'preview' | 'enforced';
  latestRun?: LatestRun;
  showToggle?: boolean;
  showDelete?: boolean;
  moreActions?: ActionColumnItem[];
  onRefresh: () => void;
  compact?: boolean;
  enablingRisks?: readonly MigrationRisk[];
}

export default function PolicyExecutionActions(
  { id, revision, name, enabled, mode, latestRun, showToggle, showDelete, moreActions, onRefresh, compact = false, enablingRisks }: Props,
) {
  const [action, setAction] = useState<Action>();
  const [saving, setSaving] = useState(false);
  const [requiresToken, setRequiresToken] = useState(false);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState<string>();
  const [existingRun, setExistingRun] = useState<{ id: string; active: boolean }>();
  const pending = useRef<AbortController>();
  const navigate = useNavigate();
  useEffect(() => () => pending.current?.abort(), []);

  const hasActiveRun = isActiveRun(latestRun?.state);
  const active = latestRun?.revision === revision && hasActiveRun;
  const runExplanation = mode === 'preview'
    ? '本轮只评估符合规则的文件，不会移动数据。'
    : '本轮会尝试迁移符合条件的文件。';

  function close() {
    setAction(undefined);
    setRequiresToken(false);
    setToken('');
    setError(undefined);
    setConflict(undefined);
    setExistingRun(undefined);
  }

  async function submit() {
    if (pending.current || !action || conflict || existingRun || (requiresToken && !token.trim())) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError(undefined);
    try {
      const base = { id, revision };
      const writer = requiresToken ? token.trim() : undefined;
      if (action === 'run') {
        const { runIdExact } = await requestPolicyRun(base, writer, request.signal);
        if (!request.signal.aborted) navigate(runDetailsPath(runIdExact));
      } else {
        if (action === 'delete') await deletePolicy(base, writer, request.signal);
        else await setPolicyEnabled(base, action === 'enable', writer, request.signal);
        if (!request.signal.aborted) onRefresh();
      }
      if (!request.signal.aborted) close();
    } catch (cause) {
      if (request.signal.aborted) return;
      const response = writeError(cause);
      if (response?.status === 401 && writerTransportAllowed()) {
        setRequiresToken(true);
        setToken('');
        if (requiresToken) setError('策略写入凭据未获后端接受');
      } else {
        let message = response?.status === 401
          ? '请通过本机回环地址或 HTTPS 连接后提交策略写入请求。'
          : requestError(cause);
        if (response?.status === 409) {
          setConflict(response.data?.currentRevisionExact);
          const activeId = response.data?.activeRunIdExact;
          const previousId = response.data?.existingRunIdExact;
          if (activeId) {
            setExistingRun({ id: activeId, active: true });
            message = action === 'delete'
              ? '策略还有进行中的运行或未确认的结果，暂时无法删除。'
              : '此版本已有一轮尚未结束，或还有结果待确认。';
          } else if (previousId) {
            setExistingRun({ id: previousId, active: false });
            message = '一次性策略已有执行记录。';
          }
        }
        setError(message);
      }
    } finally {
      pending.current = undefined;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return (
    <Flex gap={compact ? 10 : 12} align="center" wrap={!compact}>
      {showToggle && <Button type={compact ? 'link' : 'default'} style={compact ? linkStyle : undefined} onClick={() => setAction(enabled ? 'disable' : 'enable')}>
        {enabled ? labels.disable : labels.enable}
      </Button>}
      {enabled && active
        ? <Link to={runDetailsPath(latestRun.id)}>查看当前运行</Link>
        : <Button type={showToggle && !compact ? 'default' : 'link'} style={showToggle && !compact ? undefined : linkStyle}
            disabled={!enabled} onClick={() => setAction('run')}>{labels.run}</Button>}
      {showDelete && !moreActions && (hasActiveRun ? (
        <Tooltip title="等运行结束、文件结果确认后，就可以删除策略">
          <span className="rbh-disabled-action" style={{ display: 'inline-block', cursor: 'not-allowed' }}>
            <Button type="link" danger style={linkStyle} disabled>{labels.delete}</Button>
          </span>
        </Tooltip>
      ) : (
        <Button type="link" danger style={linkStyle} onClick={() => setAction('delete')}>{labels.delete}</Button>
      ))}
      {moreActions && <ActionColumn showNum={0} menuClassName={compact ? 'rbh-policy-actions-menu' : undefined} actions={[...moreActions, ...(showDelete ? [{
        key: 'delete', title: labels.delete, danger: !compact, disabled: hasActiveRun,
        tooltipTitle: hasActiveRun ? '等运行结束、文件结果确认后，就可以删除策略' : undefined,
        handle: () => setAction('delete'),
      }] : [])]} />}
      <Modal title={action === 'disable' ? '停用分层策略' : action && labels[action]} open={action !== undefined} onCancel={close} onOk={submit}
        styles={action === 'disable' ? { header: { marginBottom: 16 }, footer: { marginTop: 24 } } : undefined}
        okText={action && labels[action]} cancelText="取消" confirmLoading={saving}
        closable={!saving} keyboard={!saving} maskClosable={false} cancelButtonProps={{ disabled: saving }}
        okButtonProps={{ danger: action === 'delete', disabled: !!conflict || !!existingRun || (requiresToken && !token.trim()) }} destroyOnHidden>
        <Flex vertical gap={action === 'disable' ? 16 : 12}>
          <Typography.Text strong>{name}{action !== 'disable' && ` · 修订 ${revision}`}</Typography.Text>
          {action === 'disable'
            ? <Typography.Text type="secondary" style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <InfoCircleOutlined aria-hidden style={{ flexShrink: 0 }} /><span>{explanations.disable}</span>
            </Typography.Text>
            : action && <Typography.Text>{action === 'run' ? runExplanation : explanations[action]}</Typography.Text>}
          {action === 'enable' && enablingRisks && <MigrationRiskAlert risks={enablingRisks} onFollow={close} />}
          {requiresToken && <label>
            策略写入令牌
            <Input.Password autoComplete="off" disabled={saving} value={token}
              onChange={(event) => setToken(event.target.value)} onPressEnter={submit} />
          </label>}
          {error && <Alert showIcon type="error" message={error} action={conflict
            ? <Button onClick={() => { close(); onRefresh(); }}>重新读取策略</Button>
            : existingRun ? <Link to={runDetailsPath(existingRun.id)}>
              {existingRun.active && action !== 'delete' ? '查看当前运行' : '查看执行记录'}
            </Link> : undefined} />}
        </Flex>
      </Modal>
    </Flex>
  );
}
