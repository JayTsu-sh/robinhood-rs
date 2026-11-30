import { WarningOutlined } from '@ant-design/icons';
import { Input, Modal, Space, Typography } from 'antd';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useControllableOpen } from '../../utils/useControllableOpen';

const RISK_WORD = '风险已知悉';

export type RiskConfirmProps = {
  children?: ReactNode;
  content: ReactNode;
  /** 保留 LISA 语义：返回 true 才关闭 */
  callback: () => Promise<boolean>;
  confirmLoading?: boolean;
  open?: boolean;
  /** 兼容 LISA 的 visible 写法 */
  visible?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/**
 * 风险确认：需要手动输入「风险已知悉」才允许提交，移植自 LISA `Feedback/RiskConfirm`，
 * 去掉 umi getLocale/FormattedMessage，验证口令固定为中文。
 */
export default function RiskConfirm(props: RiskConfirmProps) {
  const {
    children,
    content,
    callback,
    confirmLoading,
    open: openProp,
    visible,
    onOpenChange,
  } = props;
  const [open, setOpen] = useControllableOpen(openProp ?? visible, onOpenChange);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [inputStatus, setInputStatus] = useState<'error' | 'warning'>();

  const isValid = text === RISK_WORD;

  useEffect(() => {
    if (open) {
      setText('');
      setInputStatus(undefined);
    }
  }, [open]);

  function handleTextChange(value: string) {
    setText(value);
    setInputStatus(value === RISK_WORD ? undefined : 'error');
  }

  async function handleOk() {
    if (!isValid) {
      setInputStatus('error');
      return;
    }
    setLoading(true);
    let success = false;
    try {
      success = await callback();
    } catch {
      success = false;
    } finally {
      setLoading(false);
    }
    if (success) {
      setText('');
      setOpen(false);
    }
  }

  return (
    <div>
      <div onClick={() => setOpen(true)}>{children}</div>
      <Modal
        open={open}
        onOk={handleOk}
        onCancel={() => setOpen(false)}
        confirmLoading={confirmLoading ?? loading}
        okText="确认"
        cancelText="取消"
        destroyOnHidden
        maskClosable={false}
        keyboard={false}
      >
        <Typography.Title level={5}>
          <Space>
            <WarningOutlined style={{ color: '#ce1126', fontSize: 20 }} />
            <Typography.Text>操作确认</Typography.Text>
          </Space>
        </Typography.Title>
        <div style={{ margin: '14px 0' }}>{content}</div>
        <p style={{ marginBottom: 10 }}>
          如果确认，请在如下输入框输入
          <Typography.Text code>{RISK_WORD}</Typography.Text>
          文字并点击“确认”继续操作
        </p>
        <Input value={text} status={inputStatus} onChange={(event) => handleTextChange(event.target.value)} />
      </Modal>
    </div>
  );
}
