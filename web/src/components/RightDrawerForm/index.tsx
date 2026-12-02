import type { DrawerFormProps } from '@ant-design/pro-components';
import { DrawerForm } from '@ant-design/pro-components';
import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { actionLabel, actionTitle } from '../utils/labels';
import { useControllableOpen } from '../utils/useControllableOpen';
import '../../styles/components.css';

export type RightDrawerFormProps = Omit<
  DrawerFormProps,
  'open' | 'onOpenChange' | 'submitter' | 'title' | 'visible' | 'onVisibleChange' | 'drawerProps'
> & {
  /** 中文标题；不传时按 actionType + subject 自动拼接 */
  title?: ReactNode;
  actionType?: 'add' | 'edit' | 'change' | string;
  subject?: string;
  /** 受控开关：受控时不保留内部状态 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 提交按钮 loading，等价于 LISA 的 submitLoading */
  submitLoading?: boolean;
  submitter?: DrawerFormProps['submitter'];
  drawerProps?: DrawerFormProps['drawerProps'];
};

/**
 * 右侧抽屉表单：LISA `components/RightDrawerForm` 的结构与视觉契约，
 * 宽 680、右侧弹出、footer 左对齐、提交按钮中文化，去掉 umi intl 与权限依赖。
 */
export default function RightDrawerForm(props: RightDrawerFormProps) {
  const {
    title,
    actionType,
    subject,
    open: openProp,
    onOpenChange,
    submitLoading,
    submitter,
    form,
    initialValues,
    drawerProps,
    children,
    ...rest
  } = props;
  const [open, setOpen] = useControllableOpen(openProp, onOpenChange);

  // 与 LISA 一致：关闭后把字段恢复到初始值，避免复用同一表单时残留上一次输入
  useEffect(() => {
    if (!open && form) {
      form.setFieldsValue(initialValues ?? {});
    }
  }, [open, form, initialValues]);

  return (
    <DrawerForm
      autoFocusFirstInput
      scrollToFirstError
      title={title ?? actionTitle(actionType, subject, '编辑')}
      open={open}
      onOpenChange={setOpen}
      form={form}
      initialValues={initialValues}
      submitter={
        submitter === false
          ? false
          : {
              ...(submitter ?? {}),
              searchConfig: {
                submitText: actionLabel(actionType, '确定'),
                ...(submitter?.searchConfig ?? {}),
              },
              submitButtonProps: {
                ...(submitter?.submitButtonProps ?? {}),
                ...(typeof submitLoading === 'boolean' ? { loading: submitLoading } : {}),
              },
            }
      }
      drawerProps={{
        width: 680,
        placement: 'right',
        className: 'rbh-drawer-form',
        destroyOnHidden: true,
        // 窄视口（如 390）下 680 不能撑出页面横向滚动。
        style: { maxWidth: '100vw' },
        ...drawerProps,
        mask: true,
        keyboard: false,
        maskClosable: false,
      }}
      {...rest}
    >
      {children}
    </DrawerForm>
  );
}
