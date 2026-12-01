import { useCallback, useState } from 'react';

/**
 * 弹层开关的受控/非受控统一入口。
 *
 * 替代 LISA 使用的 ahooks `useControllableValue`（本项目不引入该依赖）：
 * - 传入 controlled（open/visible）即以父组件为准；
 * - 未传入时回落到内部状态，仍支持 trigger 一类自开自关的用法；
 * - 任何一次变更都会回调 onChange，便于父组件同步受控值。
 */
export function useControllableOpen(
  controlled: boolean | undefined,
  onChange?: (open: boolean) => void,
  defaultValue = false,
) {
  const [innerOpen, setInnerOpen] = useState(defaultValue);
  const open = controlled ?? innerOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlled === undefined) {
        setInnerOpen(next);
      }
      onChange?.(next);
    },
    [controlled, onChange],
  );

  return [open, setOpen] as const;
}
