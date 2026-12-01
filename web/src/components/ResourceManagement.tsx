import { PlusOutlined } from '@ant-design/icons';
import { Alert, AutoComplete, Button, Card, Flex, Form, Input, Modal, Select, Space } from 'antd';
import { useEffect, useRef, useState } from 'react';
import RightDrawerForm from '@/components/RightDrawerForm';
import {
  listResourceManagement, poolTiers, writeResource, type PoolTier, type ResourceRegistration,
} from '@/services/resourceManagement';
import { writeError, writerTransportAllowed } from '@/services/policies';
import { requestError, useInventory } from '@/services/useInventory';

export function useResourceManagement() {
  const { state, refresh } = useInventory(listResourceManagement, listResourceManagement, {
    keepPrevious: true, queueRefresh: true,
  });
  return {
    management: state.status === 'ready' ? state.data : undefined,
    error: state.status === 'error' ? state.message : state.status === 'ready' ? state.refreshError : undefined,
    refresh,
  };
}

type Action = 'add' | 'rename' | 'set_tier' | 'mount';
const labels: Record<Action, string> = {
  add: '添加文件系统', rename: '编辑名称', set_tier: '编辑 Pool 层级',
  mount: '挂载',
};

type Values = {
  id: string;
  name: string;
  clusterName: string;
  path?: string;
  filesystem?: string;
  nids?: string;
  options?: string;
  pool?: string;
  tier?: PoolTier | 'none';
};

interface Props {
  resource?: ResourceRegistration;
  pools?: string[];
  mounted?: boolean;
  clusterNames?: string[];
  retryOnly?: boolean;
  tierOnly?: boolean;
  /** 只渲染「编辑名称」入口（列表操作列使用），表单仍走默认中弹。 */
  renameOnly?: boolean;
  /** 展示形态：默认弹窗；drawer 用 680px 右滑抽屉承载登记表单 */
  presentation?: 'modal' | 'drawer';
  /** 仅「编辑名称」改用 680 右滑抽屉（嵌套在详情抽屉之上），挂载/重试挂载仍走中弹 */
  renameDrawer?: boolean;
  onRefresh: () => void;
}

export default function ResourceManagement({
  resource, pools = [], mounted, clusterNames = [], retryOnly, tierOnly, renameOnly, presentation = 'modal', renameDrawer, onRefresh,
}: Props) {
  const [form] = Form.useForm<Values>();
  const [action, setAction] = useState<Action>();
  const [operation, setOperation] = useState<'check' | 'save'>();
  const [retry, setRetry] = useState<'check' | 'save'>();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const pending = useRef<AbortController>();
  const clusterName = Form.useWatch('clusterName', form)?.trim();
  const clusterHint = clusterName && (clusterNames.includes(clusterName)
    ? '加入已有集群' : '创建新集群');
  const retryMount = retryOnly || !!resource?.lastMountError;
  const actionLabel = action === 'mount' && retryMount ? '重试挂载' : action && labels[action];
  // 重命名是「表单」类操作，可在详情抽屉内改用 680 右滑抽屉；其它操作保持中弹。
  const drawerMode = presentation === 'drawer' || (renameDrawer === true && action === 'rename');
  useEffect(() => () => pending.current?.abort(), []);

  function open(value: Action) {
    form.resetFields();
    form.setFieldsValue({ id: '', name: resource?.name ?? '' });
    setAction(value);
  }

  function close() {
    setAction(undefined);
    setToken('');
    setRetry(undefined);
    setError(undefined);
    setNotice(undefined);
  }

  async function submit(command: 'check' | 'save') {
    if (!action || pending.current || (retry && !token.trim())) return;
    let values;
    try {
      values = await form.validateFields();
    } catch { return; }
    if (pending.current) return;
    const path = action === 'add' ? (command === 'check' ? '/check' : '') : `/${encodeURIComponent(resource!.id)}`;
    const data = action === 'add' ? {
      id: values.id, clusterName: values.clusterName.trim(),
      mount: {
        type: 'managed', filesystem: values.filesystem, mgsNids: values.nids?.trim(), path: values.path?.trim() || undefined,
        options: values.options?.split(',').map((value) => value.trim()).filter(Boolean),
        autoMount: true, mountNow: true,
      },
    } : {
      action,
      ...(action === 'rename' && { name: values.name }),
      ...(action === 'set_tier' && { pool: values.pool, tier: values.tier === 'none' ? null : values.tier }),
    };
    const request = new AbortController();
    pending.current = request;
    setOperation(command);
    setNotice(undefined);
    setError(undefined);
    try {
      await writeResource(path, data, request.signal, retry ? token.trim() : undefined);
      if (request.signal.aborted) return;
      if (command === 'check') {
        setRetry(undefined);
        setToken('');
        setNotice('MGS NID 可达。添加时将尝试挂载文件系统。');
      } else {
        close();
        onRefresh();
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (writeError(cause)?.status === 401 && writerTransportAllowed()) {
        if (retry) setError('写入凭据未获后端接受');
        setRetry(command);
        setToken('');
      } else {
        setError(requestError(cause));
      }
    } finally {
      pending.current = undefined;
      if (!request.signal.aborted) setOperation(undefined);
    }
  }

  // 字段、提示与底部操作三块只写一份，Modal 与 RightDrawerForm 共用。
  const fields = (
    <>
      {action === 'add' && (
        <Form.Item name="id" label="文件系统 ID" rules={[{ required: true, pattern: /^[A-Za-z0-9_.-]{1,64}$/ }]}>
          <Input />
        </Form.Item>
      )}
      {action === 'rename' && <Form.Item name="name" label="文件系统名称" rules={[{ required: true, whitespace: true }]}>
        <Input maxLength={255} />
      </Form.Item>}
      {action === 'add' && <>
        <Form.Item name="clusterName" label="集群名称" extra={<span aria-live="polite">{clusterHint}</span>}
          rules={[
            { required: true, whitespace: true },
            { validator: (_, value: string | undefined) => {
              const name = value?.trim() ?? '';
              return new TextEncoder().encode(name).length <= 255 && !/[\p{Cc}]/u.test(name)
                ? Promise.resolve() : Promise.reject(new Error('请输入有效的集群名称'));
            } },
          ]}>
          <AutoComplete virtual={false} options={clusterNames.map((value) => ({ value }))}
            filterOption={(value, option) => option?.value.includes(value.trim()) ?? false}
            placeholder="选择已有集群或输入新名称" />
        </Form.Item>
        <Form.Item name="filesystem" label="Lustre 文件系统名称" rules={[{ required: true, pattern: /^[A-Za-z0-9_-]{1,8}$/ }]}><Input /></Form.Item>
        <Form.Item name="nids" label="MGS NID" rules={[{ required: true }]}><Input placeholder="10.0.0.10@tcp" /></Form.Item>
        <Form.Item name="path" label="挂载路径"><Input placeholder="留空时使用部署挂载目录下的文件系统 ID" /></Form.Item>
        <Form.Item name="options" label="挂载参数"><Input placeholder="例如 flock,noatime" /></Form.Item>

      </>}
      {action === 'set_tier' && <>
        <Form.Item name="pool" label="Pool" rules={[{ required: true }]}>
          <Select virtual={false} options={pools.map((pool) => ({ value: pool, label: pool }))}
            onChange={(pool) => form.setFieldValue('tier', resource?.tiers[pool] ?? 'none')} />
        </Form.Item>
        <Form.Item name="tier" label="应用侧层级标签" rules={[{ required: true }]}>
          <Select virtual={false} options={[{ value: 'none', label: '未分类' }, ...Object.entries(poolTiers).map(([value, label]) => ({ value, label }))]} />
        </Form.Item>
      </>}
      {retry && <label>写入令牌<Input.Password disabled={!!operation} value={token} autoComplete="off"
        onChange={(event) => setToken(event.target.value)} /></label>}
    </>
  );

  const alerts = (
    <>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type="success" showIcon message={notice} />}
    </>
  );

  const footer = (
    <Flex align="center" gap={8} justify="end">
      {action === 'add' && !retry && <Button disabled={!!operation} loading={operation === 'check'}
        onClick={() => submit('check')}>测试连接</Button>}
      <Button onClick={close} disabled={!!operation}>返回</Button>
      <Button type="primary"
        loading={!!operation} disabled={!!retry && !token.trim()}
        onClick={() => submit(retry ?? 'save')}>{retry ? '验证并继续' : action === 'add' ? '添加' : '确认'}</Button>
    </Flex>
  );

  return (
    <>
      {tierOnly ? <Button disabled={!resource || !pools.length} onClick={() => open('set_tier')}>{labels.set_tier}</Button>
        : renameOnly ? <Button type="link" size="small" className="lustre-table-button"
          disabled={!resource} onClick={() => open('rename')}>{labels.rename}</Button>
        : retryOnly ? <Button type="link" size="small" className="lustre-table-button" onClick={() => open('mount')}>
        重试挂载
      </Button> : resource ? <Space wrap>
        <Button onClick={() => open('rename')}>{labels.rename}</Button>
        {resource.owner === 'daemon' && !mounted &&
          <Button onClick={() => open('mount')}>{retryMount ? '重试挂载' : labels.mount}</Button>}
      </Space> : <Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={() => open('add')}>{labels.add}</Button>}
      {drawerMode ? (
        <RightDrawerForm
          form={form}
          title={actionLabel}
          open={action !== undefined}
          onOpenChange={(next) => { if (!next) close(); }}
          // DrawerForm 会无条件接管 drawerProps.footer，自定义底部只能经 submitter.render 注入
          submitter={{ render: () => footer }}
          layout="vertical"
          disabled={!!operation}
          autoFocusFirstInput={false}
          onValuesChange={() => setNotice(undefined)}
          drawerProps={{
            // 登记表单可以预渲染；嵌套在详情抽屉里的重命名抽屉按需挂载，避免与中弹共用同一 form。
            forceRender: presentation === 'drawer',
            destroyOnHidden: presentation !== 'drawer',
            keyboard: !operation,
            maskClosable: false,
            closable: !operation,
          }}
        >
          <Card variant="outlined" className="rbh-card" styles={{ body: { padding: 16 } }}>
            {fields}
          </Card>
          {alerts}
        </RightDrawerForm>
      ) : (
        <Modal title={actionLabel} open={action !== undefined} onCancel={close}
          closable={!operation} maskClosable={false} keyboard={!operation} destroyOnHidden
          footer={footer}>
          <Form form={form} layout="vertical" disabled={!!operation} onValuesChange={() => setNotice(undefined)} preserve={false}>
            {fields}
          </Form>
          {alerts}
        </Modal>
      )}
    </>
  );
}
