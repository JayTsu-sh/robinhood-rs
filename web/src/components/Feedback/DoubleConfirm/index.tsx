import { Input, Modal, Typography } from 'antd';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useControllableOpen } from '../../utils/useControllableOpen';

const CONFIRM_WORD = '确认';

export type DoubleConfirmProps = {
  title?: ReactNode;
  children?: ReactNode;
  content: ReactNode;
  /** 保留 LISA 语义：返回 true 才关闭，返回 false 停留在当前弹框 */
  callback: () => Promise<boolean>;
  confirmLoading?: boolean;
  open?: boolean;
  /** 兼容 LISA 的 visible 写法 */
  visible?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/**
 * 二次确认：需要手动输入「确认」二字才允许提交，移植自 LISA `Feedback/DoubleConfirm`，
 * 去掉 umi getLocale/FormatMessage，验证口令固定为中文。
 */
export default function DoubleConfirm(props: DoubleConfirmProps) {
  const {
    title = '操作确认',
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

  const isValid = text === CONFIRM_WORD;

  useEffect(() => {
    if (open) {
      setText('');
      setInputStatus(undefined);
    }
  }, [open]);

  function handleTextChange(value: string) {
    setText(value);
    setInputStatus(value === CONFIRM_WORD ? undefined : 'error');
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
        title={title}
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
        <div style={{ margin: '14px 0' }}>{content}</div>
        <p style={{ marginBottom: 10 }}>
          如果确认，请在如下输入框输入
          <Typography.Text code>{CONFIRM_WORD}</Typography.Text>
          后，继续操作
        </p>
        <Input
          value={text}
          status={inputStatus}
          placeholder={CONFIRM_WORD}
          onChange={(event) => handleTextChange(event.target.value)}
        />
      </Modal>
    </div>
  );
}
