import { RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { Alert, Button, Flex, Spin, Tooltip } from 'antd';
import type { ReactNode } from 'react';

interface Props {
  title: string;
  description?: string;
  status: 'loading' | 'ready' | 'error';
  error?: string;
  refreshError?: string;
  refresh?: () => void;
  retry?: () => void;
  refreshLabel?: string;
  refreshing?: boolean;
  children: ReactNode;
  headerContent?: ReactNode;
  action?: ReactNode;
  primaryAction?: ReactNode;
}

/**
 * 页面容器：对外 props 与旧实现完全一致，内部换成 LISA 的 PageContainer 外壳
 * （白底 + 20px 粗体标题 + 右侧操作区 + 统一内容容器）。
 */
export default function InventoryPage({
  title, description, status, error, refreshError, refresh, retry = refresh, refreshLabel = '刷新', refreshing,
  children, headerContent, action, primaryAction,
}: Props) {
  return (
    <PageContainer
      className="whiteBg rbh-page"
      header={{
        title,
        subTitle: description,
        extra: (
          <Flex gap={12} align="center" wrap>
            {action}
            {refresh && (
              <Tooltip title={refreshLabel}>
                <Button
                  className="rbh-page-refresh"
                  type="primary"
                  ghost
                  aria-label={refreshLabel}
                  icon={<RedoOutlined aria-hidden />}
                  loading={status === 'loading' || refreshing}
                  onClick={refresh}
                />
              </Tooltip>
            )}
            {primaryAction}
          </Flex>
        ),
      }}
    >
      <div className="rbh-page-content">
        {headerContent}
        {status === 'error' && (
          <Alert
            type="error"
            showIcon
            message="读取失败"
            description={error}
            action={retry && <Button onClick={retry}>重试</Button>}
          />
        )}
        {status === 'ready' && refreshError && <Alert type="warning" showIcon message="资源快照读取失败"
          description={refreshError} action={retry && <Button onClick={retry}>重试</Button>} />}
        {status === 'loading' && (
          <div className="console-loading" role="status">
            <Spin /> <span>正在读取</span>
          </div>
        )}
        {status === 'ready' && children}
      </div>
    </PageContainer>
  );
}
