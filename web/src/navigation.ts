/**
 * 导航分组与控制台路由的纯数据基线。
 *
 * 该文件同时被 `web/config/config.ts`（构建期）与布局壳（运行期）引用，
 * 因此保持零运行时 import，且不使用 `as const`，避免把构建期配置的推导
 * 类型带进 Umi 配置编译链。
 */

export interface NavItem {
  key: string;
  title: string;
}

export interface NavSection {
  key: string;
  title: string;
  items: NavItem[];
}

export interface ConsoleRoute {
  path: string;
  redirect?: string;
  component?: string;
}

/** 侧栏分组与菜单项，文本与顺序为控制台约定的稳定契约。 */
export const NAV_SECTIONS: NavSection[] = [
  {
    key: 'storage',
    title: '存储资源',
    items: [{ key: '/resources', title: 'Lustre 文件系统' }],
  },
  {
    key: 'tiering',
    title: '数据分层',
    items: [
      { key: '/policies', title: '分层策略' },
      { key: '/runs', title: '执行记录' },
    ],
  },
];

/** 控制台路由表，与 `web/config/config.ts` 的 routes 保持一一对应。 */
export const ROUTES: ConsoleRoute[] = [
  { path: '/', redirect: '/policies' },
  { path: '/policies', component: '@/pages/Policies' },
  { path: '/policies/preview', component: '@/pages/PolicyPreview' },
  { path: '/policies/new', component: '@/pages/PolicyWizard' },
  { path: '/policies/:id/edit', component: '@/pages/PolicyWizard' },
  { path: '/policies/:id/revisions/:revision', component: '@/pages/PolicyDetails' },
  { path: '/policies/:id', component: '@/pages/PolicyDetails' },
  // 列表与详情必须合并成「一条」路由：Umi 会为每条路由单独生成 React.lazy，
  // 即使 component 相同，两条路由也是两个组件类型，切换时仍会卸载重挂。
  // 使用 splat 路由让 /runs ↔ /runs/:id、/resources ↔ /resources/detail
  // 落在同一条路由上，React 才能复用列表实例，避免整页 loading、重复首读
  // 与 EventSource 反复重建（URL 语义不变，splat 只影响匹配）。
  { path: '/runs/*', component: '@/pages/Runs' },
  { path: '/resources/*', component: '@/pages/Resources' },
];