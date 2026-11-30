import Resources from './Resources';

/**
 * `/resources/detail?filesystem=..` 的入口。
 *
 * 交互形态改为「列表 + 自动打开的详情抽屉」后，该路由不再整页替换列表：
 * 直接复用列表页，由 `Resources` 读取 `?filesystem=` 决定抽屉开关，
 * 因而直接访问/刷新本 URL 与从列表点开详情走的是同一条渲染路径。
 */
export default function ResourceDetails() {
  return <Resources />;
}
