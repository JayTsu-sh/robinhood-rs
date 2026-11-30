import Runs from './Runs';

/**
 * `/runs/:id` 的入口。
 *
 * 交互形态改为「执行记录列表 + 自动打开的运行详情抽屉」后，该路由不再整页替换列表：
 * 直接复用列表页，由 `Runs` 通过 `useParams()` 拿到 `:id` 决定抽屉开关，
 * 因而直接访问/刷新本 URL 与从列表点运行 ID 走的是同一条渲染路径。
 */
export default function RunDetails() {
  return <Runs />;
}
