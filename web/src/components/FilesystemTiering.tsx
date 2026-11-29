import { Alert, Button, Card, Flex, Select, Spin, Table, Tag, Typography } from 'antd';
import ResourceManagement, { useResourceManagement } from '@/components/ResourceManagement';
import { Availability } from '@/components/ResourceStatus';
import { Reason } from '@/services/resourceHealth';
import { poolTiers, withLiveMountStatus } from '@/services/resourceManagement';
import { listFilesystems } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';

interface Props {
  filesystem: string | null;
  onChange: (filesystem: string | undefined) => void;
}

export default function FilesystemTiering({ filesystem, onChange }: Props) {
  const { state, refresh } = useInventory(listFilesystems, listFilesystems, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  useResourceEvents(refresh, reloadManagement, filesystem ?? undefined);
  const resources = state.status === 'ready' ? state.data : [];
  const registrations = new Map(management?.resources.map((entry) => [entry.id, entry]));
  const options = [...new Set([...resources.map(({ id }) => id), ...registrations.keys()])];
  const registration = filesystem ? registrations.get(filesystem) : undefined;
  const snapshot = resources.find(({ id }) => id === filesystem);
  const resource = snapshot && withLiveMountStatus(snapshot, registration);
  const pools = new Map(resource?.pools?.map((pool) => [pool.name, pool]));
  const poolNames = [...new Set([...pools.keys(), ...Object.keys(registration?.tiers ?? {})])];
  const snapshotError = state.status === 'error' ? state.message : state.status === 'ready' ? state.refreshError : undefined;

  return (
    <Card size="small" title="文件系统分层配置" style={{ marginBottom: 16 }}>
      <Flex vertical gap={12}>
        <Flex gap={12} align="center" wrap>
          <Typography.Text>文件系统</Typography.Text>
          <Select aria-label="筛选文件系统" allowClear virtual={false} placeholder="选择文件系统"
            style={{ minWidth: 170, maxWidth: '100%' }} value={filesystem ?? undefined} onChange={onChange}
            loading={state.status === 'loading'} options={options.map((id) => {
              const name = registrations.get(id)?.name;
              return { value: id, label: name && name !== id ? `${name} (${id})` : id };
            })} />
        </Flex>
        {snapshotError && <Alert type="warning" showIcon message="分层可用性读取失败"
          description={snapshotError} action={<Button onClick={refresh}>重试</Button>} />}
        {filesystem && managementError && <Alert type="warning" showIcon message="池层级读取失败"
          description={managementError} action={<Button onClick={reloadManagement}>重试</Button>} />}
        {filesystem && state.status === 'loading' && <Flex gap={8} role="status"><Spin size="small" />正在读取分层可用性</Flex>}
        {filesystem && state.status === 'ready' && !resource && <Typography.Text type="secondary">未取得文件系统资源信息</Typography.Text>}
        {resource && <Flex gap={8} wrap align="baseline">
          <Typography.Text>分层可用性</Typography.Text>
          <div><Availability resource={resource} /></div>
        </Flex>}
        {filesystem && poolNames.length > 0 && (
          <Table size="small" rowKey="name" pagination={false}
            dataSource={poolNames.map((name) => ({ name, pool: pools.get(name) }))}
            columns={[
              { title: '存储池', dataIndex: 'name', render: (name) => <span className="console-mono">{name}</span> },
              { title: '分层资格', render: (_, { pool }) => <>
                <Tag color={pool?.eligible ? 'success' : 'default'}>{pool?.eligible ? '可用' : pool ? '不可用' : '未取得'}</Tag>
                {pool && <Reason reason={pool.reason} />}
              </> },
              { title: '应用侧层级', render: (_, { name }) => registration ? poolTiers[registration.tiers[name]] ?? '未分类' : '—' },
            ]} />
        )}
        {resource && poolNames.length === 0 && <Typography.Text type="secondary">
          {resource.pools === null ? '未取得 OST 池信息' : '尚未发现 OST 池'}
        </Typography.Text>}
        {registration && poolNames.length > 0 && <div>
          <ResourceManagement key={registration.id} resource={registration} pools={poolNames} tierOnly onRefresh={reloadManagement} />
        </div>}
      </Flex>
    </Card>
  );
}
