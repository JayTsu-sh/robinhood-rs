import type { ModalFormProps as ProModalFormProps } from '@ant-design/pro-components';
import { ModalForm as ProModalForm } from '@ant-design/pro-components';
import type { ReactNode } from 'react';
import { actionLabel, actionTitle } from '../utils/labels';
import { useControllableOpen } from '../utils/useControllableOpen';
import '../../styles/components.css';

export type ModalFormProps = Omit<
  ProModalFormProps,
  'open' | 'onOpenChange' | 'submitter' | 'title' | 'visible' | 'onVisibleChange' | 'modalProps' | 'children'
> & {
  /** 中文标题；不传时按 actionType + subject 自动拼接 */
  title?: ReactNode;
  actionType?: 'add' | 'edit' | 'change' | string;
  subject?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  submitter?: ProModalFormProps['submitter'];
  /** handleClose：关闭时统一回调，等价于 LISA 的 modalProps.handleClose */
  modalProps?: ProModalFormProps['modalProps'] & { handleClose?: () => void };
  children?: ReactNode;
};

/**
 * 居中弹窗表单：LISA `components/ModalForm` 的结构与视觉契约，
 * 宽 520、遮罩与 ESC 不关闭、内容区 16px/8px 内边距，去掉 umi intl 与权限依赖。
 */
export default function ModalForm(props: ModalFormProps) {
  const {
    title,
    actionType,
    subject,
    open: openProp,
    onOpenChange,
    modalProps,
    submitter,
    children,
    ...rest
  } = props;
  const { handleClose, ...restModalProps } = modalProps ?? {};
  const [open, setOpen] = useControllableOpen(openProp, onOpenChange);

  return (
    <ProModalForm
      autoFocusFirstInput
      title={title ?? actionTitle(actionType, subject, '编辑')}
      open={open}
      onOpenChange={setOpen}
      submitTimeout={2000}
      submitter={{
        searchConfig: { submitText: actionLabel(actionType, '确定') },
        ...(submitter ?? {}),
      }}
      modalProps={{
        width: 520,
        maskClosable: false,
        keyboard: false,
        destroyOnHidden: true,
        onCancel: () => {
          setOpen(false);
          handleClose?.();
        },
        ...restModalProps,
      }}
      {...rest}
    >
      <div className="rbh-modal-form-body">{children}</div>
    </ProModalForm>
  );
}
