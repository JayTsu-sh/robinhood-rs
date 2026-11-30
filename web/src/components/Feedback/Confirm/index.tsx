import { Modal } from 'antd';
import type { ModalProps } from 'antd';
import type { ReactNode } from 'react';
import { useState } from 'react';
import DoubleConfirm from '../DoubleConfirm';
import RiskConfirm from '../RiskConfirm';
import { actionLabel, actionTitle } from '../../utils/labels';
import { useControllableOpen } from '../../utils/useControllableOpen';

export type ConfirmDoubleConfig = {
  type: 'double' | 'risk';
  content: ReactNode;
};

export type ConfirmProps = Omit<ModalProps, 'title' | 'onOk' | 'open' | 'okText' | 'cancelText'> & {
  title?: ReactNode;
  actionType?: 'delete' | 'add' | 'edit' | 'change' | string;
  /** 操作对象，用于拼「删除策略」这类标题 */
  subject?: string;
  open?: boolean;
  /** 兼容 LISA 的 visible 写法 */
  visible?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 保留 LISA 语义：返回 true 才关闭弹框，false/抛错则停留在弹框 */
  onOk: () => Promise<boolean>;
  /** 链式二次确认：type 决定输入「确认」还是「风险已知悉」 */
  doubleConfirm?: ConfirmDoubleConfig | false;
  okText?: ReactNode;
  cancelText?: ReactNode;
};

/**
 * 确认弹框：移植自 LISA `Feedback/Confirm`，保留 onOk 返回 Promise<boolean> 的语义
 * 与链式二次确认能力，去掉 umi intl（默认文案中文）。
 */
export default function Confirm(props: ConfirmProps) {
  const {
    title,
    actionType,
    subject,
    open: openProp,
    visible,
    onOpenChange,
    onOk,
    doubleConfirm = false,
    okText,
    cancelText,
    children,
    ...modalProps
  } = props;
  const [open, setOpen] = useControllableOpen(openProp ?? visible, onOpenChange);
  const [loading, setLoading] = useState(false);
  const [doubleOpen, setDoubleOpen] = useState(false);

  /** 最终提交：异步自 loading，成功才关闭（含二次确认弹框） */
  async function handleSubmit(): Promise<boolean> {
    setLoading(true);
    let success = false;
    try {
      success = await onOk();
    } catch {
      success = false;
    } finally {
      setLoading(false);
    }
    if (success) {
      setDoubleOpen(false);
      setOpen(false);
    }
    return success;
  }

  function handleOk() {
    if (doubleConfirm === false) {
      void handleSubmit();
      return;
    }
    setDoubleOpen(true);
  }

  return (
    <>
      <Modal
        title={title ?? actionTitle(actionType, subject, '确认')}
        open={open}
        onOk={handleOk}
        onCancel={() => setOpen(false)}
        okText={okText ?? actionLabel(actionType, '确认')}
        cancelText={cancelText ?? '取消'}
        confirmLoading={loading}
        maskClosable={false}
        keyboard={false}
        destroyOnHidden
        {...modalProps}
      >
        <div style={{ padding: '8px 4px' }}>{children}</div>
      </Modal>

      {doubleConfirm !== false && doubleConfirm.type === 'double' && (
        <DoubleConfirm
          open={doubleOpen}
          onOpenChange={setDoubleOpen}
          callback={handleSubmit}
          content={doubleConfirm.content}
        />
      )}

      {doubleConfirm !== false && doubleConfirm.type === 'risk' && (
        <RiskConfirm
          open={doubleOpen}
          onOpenChange={setDoubleOpen}
          callback={handleSubmit}
          content={doubleConfirm.content}
        />
      )}
    </>
  );
}
