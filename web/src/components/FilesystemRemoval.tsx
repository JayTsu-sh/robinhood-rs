import { Link } from '@umijs/max';
import { Alert, Button, Descriptions, Input, Space, Typography, message } from 'antd';
import { useEffect, useRef, useState } from 'react';
import Confirm from '@/components/Feedback/Confirm';
import { writeError, writerTransportAllowed } from '@/services/policies';
import { checkResourceRemoval, writeResource, type ResourceRegistration, type ResourceRemovalCheck } from '@/services/resourceManagement';
import { requestError } from '@/services/useInventory';

const label = '卸载并移除';
const wrap = { overflowWrap: 'anywhere' } as const;

export function FilesystemRemovalButton({ onClick, compact }: { onClick: () => void; compact?: boolean }) {
  return <Button danger type={compact ? 'link' : 'default'} size={compact ? 'small' : 'middle'}
    className={compact ? 'lustre-table-button lustre-removal-button' : undefined} onClick={onClick}>{label}</Button>;
}

interface Props {
  resource?: ResourceRegistration;
  resources?: ResourceRegistration[];
  onClose: () => void;
  onRemoved: () => void;
}

export default function FilesystemRemoval({ resource, resources, onClose, onRemoved }: Props) {
  const [messages, messageHolder] = message.useMessage();
  const [check, setCheck] = useState<ResourceRemovalCheck>();
  const [checkError, setCheckError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [needsToken, setNeedsToken] = useState(false);
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController>();
  const id = resource?.id;
  const cluster = resource?.cluster;
  const reasons = check?.reasons;
  const lastMember = cluster && resources?.filter((candidate) => candidate.cluster?.id === cluster.id).length === 1;

  useEffect(() => {
    if (!id) return;
    const request = new AbortController();
    checkResourceRemoval(id, request.signal)
      .then((result) => { if (!request.signal.aborted) setCheck(result); })
      .catch((cause) => { if (!request.signal.aborted) setCheckError(requestError(cause)); });
    return () => request.abort();
  }, [id, attempt]);

  useEffect(() => () => pending.current?.abort(), []);

  function close() {
    setCheck(undefined);
    setCheckError(undefined);
    setError(undefined);
    setNeedsToken(false);
    setToken('');
    onClose();
  }

  function recheck() {
    setCheck(undefined);
    setCheckError(undefined);
    setError(undefined);
    setAttempt((current) => current + 1);
  }

  /** 返回 true 才关闭弹框（Confirm 的 Promise onOk 语义） */
  async function submit(): Promise<boolean> {
    if (!id || pending.current || !reasons || reasons.length || (needsToken && !token.trim())) return false;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError(undefined);
    try {
      await writeResource(`/${encodeURIComponent(id)}`, { action: 'unmount_and_remove' }, request.signal,
        needsToken ? token.trim() : undefined);
      if (request.signal.aborted) return false;
      close();
      void messages.success('文件系统已卸载并移除');
      onRemoved();
      return true;
    } catch (cause) {
      if (request.signal.aborted) return false;
      if (writeError(cause)?.status === 401 && writerTransportAllowed()) {
        if (needsToken) setError('写入凭据未获后端接受');
        setNeedsToken(true);
        setToken('');
      } else {
        setError(requestError(cause));
      }
      return false;
    } finally {
      pending.current = undefined;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return <>{messageHolder}
    <Confirm
      title={label}
      open={!!resource}
      onOpenChange={(next) => { if (!next) close(); }}
      onOk={submit}
      okText={needsToken ? '验证并继续' : label}
      cancelText="取消"
      okButtonProps={{ danger: true, disabled: !reasons || reasons.length > 0 || (needsToken && !token.trim()) }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      maskClosable={false}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%', ...wrap }}>
        <Descriptions column={1} size="small" items={[
          { key: 'name', label: '文件系统', children: resource?.name },
          { key: 'path', label: '挂载路径', children: <span className="console-mono" style={wrap}>{resource?.path}</span> },
        ]} />
        <div>
          <Typography.Text>卸载并移除后，将删除文件系统登记、已索引的目录和文件记录以及资源快照。Lustre 上的文件和目录、策略执行历史将保留。</Typography.Text>
          {lastMember && <div>这是集群「{cluster.name}」的最后一个成员，集群也将移除。</div>}
        </div>
        {resource?.removePending && <Alert type="warning" showIcon message="上次卸载结果待确认，继续可重试移除。" />}
        {!checkError && !reasons && <Typography.Text role="status">正在检查移除条件</Typography.Text>}
        {(checkError || !!reasons?.length) && <Alert type="warning" showIcon message="暂时无法移除"
          description={checkError || <>
            <ul style={{ margin: 0, paddingInlineStart: 20 }}>
              {reasons?.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
            {check?.hasAssociatedPolicies && id &&
              <Link to={`/policies?${new URLSearchParams({ filesystem: id })}`}>查看关联策略</Link>}
          </>}
          action={<Button size="small" onClick={recheck}>重新检查</Button>} />}
        {needsToken && <label>写入令牌<Input.Password disabled={saving} value={token} autoComplete="off"
          onChange={(event) => setToken(event.target.value)} /></label>}
        {error && <Alert type="error" showIcon message={error}
          action={<Button size="small" onClick={recheck}>重新检查</Button>} />}
      </Space>
    </Confirm>
  </>;
}
