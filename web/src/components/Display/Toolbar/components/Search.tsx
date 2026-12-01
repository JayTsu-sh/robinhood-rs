import { Input } from 'antd';
import { useEffect, useState } from 'react';
import type { ToolbarSearchConfig } from '../typing';
import { isToolHidden } from '../typing';

/**
 * 工具栏「搜索」：半受控输入框（外部 value 变化时回写内部值），
 * type=frontend 时输入即触发，type=backend 时回车/点击图标才触发。
 */
export default function Search({
  value,
  trigger,
  onChange,
  placeholder = '请输入关键字搜索',
  width = 260,
  type = 'backend',
  hidden,
  show,
}: ToolbarSearchConfig) {
  const [searchValue, setSearchValue] = useState(value ?? '');

  useEffect(() => {
    setSearchValue(value ?? '');
  }, [value]);

  if (isToolHidden({ hidden, show })) {
    return null;
  }

  function handleTrigger(next: string) {
    setSearchValue(next);
    trigger?.(next);
  }

  return (
    <Input.Search
      value={searchValue}
      allowClear
      placeholder={placeholder}
      style={{ width }}
      onChange={(event) => {
        const next = event.target.value;
        setSearchValue(next);
        onChange?.(next);
        if (type === 'frontend') {
          handleTrigger(next);
        }
      }}
      onSearch={handleTrigger}
    />
  );
}
