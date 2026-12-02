import { Link, Outlet, useLocation } from '@umijs/max';
import type { ProLayoutProps } from '@ant-design/pro-components';
import { ProLayout } from '@ant-design/pro-components';
import type { ThemeConfig } from 'antd';
import { ConfigProvider, Grid } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { useEffect, useState } from 'react';
import { NAV_SECTIONS } from '../navigation';
import '../styles/tokens.css';
import '../styles/page.css';
import '../styles/tags.css';
import './layout.css';

const FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Noto Color Emoji'";

/** 侧栏菜单只表达导航分组，真实页面路由仍由 config.ts 的 ROUTES 承担。 */
const menuRoute: ProLayoutProps['route'] = {
  path: '/',
  children: NAV_SECTIONS.map((section) => ({
    path: `/${section.key}`,
    name: section.title,
    children: section.items.map((item) => ({ path: item.key, name: item.title })),
  })),
};

const theme: ThemeConfig = {
  token: {
    colorPrimary: '#2A68BF',
    colorLink: '#2A68BF',
    colorInfo: '#2A68BF',
    colorWarning: '#F2AF00',
    colorError: '#CE1126',
    colorSuccess: '#869C4D',
    borderRadius: 6,
    colorText: 'rgba(0, 0, 0, 0.85)',
    colorTextHeading: 'rgba(0, 0, 0, 0.85)',
    fontSize: 14,
    fontFamily: FONT_FAMILY,
  },
  components: {
    Menu: {
      itemSelectedColor: '#2A68BF',
    },
  },
};

export default function ConsoleLayout() {
  const { pathname } = useLocation();
  const [openKeys, setOpenKeys] = useState<string[]>(() => NAV_SECTIONS.map(({ key }) => `/${key}`));
  const screens = Grid.useBreakpoint();
  // ProLayout 在移动端只认 menuHeaderRender 作为顶栏品牌，桌面端仍由 headerTitleRender 输出。
  const isMobile = !screens.md;
  const brand = (
    <Link to="/policies" className="console-brand" aria-label="Robinhood">
      <span aria-hidden="true">Robinhood</span>
    </Link>
  );

  useEffect(() => {
    document.documentElement.lang = 'zh-CN';
  }, []);

  return (
    <ConfigProvider locale={zhCN} button={{ autoInsertSpace: false }} theme={theme}>
      <ProLayout
        className="console-shell"
        layout="mix"
        navTheme="light"
        splitMenus={false}
        fixedHeader={false}
        fixSiderbar
        contentWidth="Fluid"
        siderWidth={215}
        breadcrumbRender={false}
        footerRender={false}
        colorPrimary="#2A68BF"
        token={{
          header: {
            colorBgHeader: '#001529',
            colorHeaderTitle: '#ffffff',
            colorTextRightActionsItem: '#ffffff',
            heightLayoutHeader: 64,
          },
        }}
        route={menuRoute}
        // 显式控制初始展开与用户折叠，避免 BaseMenu 路由同步覆盖默认展开状态。
        menuProps={{ openKeys, onOpenChange: setOpenKeys, mode: 'inline', inlineCollapsed: false }}
        location={{ pathname }}
        actionsRender={() => []}
        headerTitleRender={() => brand}
        menuHeaderRender={isMobile ? () => brand : undefined}
        menuRender={(_props, dom) => <nav aria-label="控制台导航">{dom}</nav>}
        menuItemRender={(item, dom) => (
          <Link
            to={item.path ?? '/'}
            onClick={() => {
              // 移动端侧栏由 ProLayout 渲染成 Drawer，自定义 Link 需转调 item.onClick
              //（内部 onCollapse(true)）才会随导航收起；桌面端不转调，侧栏展开/收起行为不变。
              if (isMobile) item.onClick();
            }}
            aria-current={pathname === item.path ? 'page' : undefined}
          >
            {dom}
          </Link>
        )}
      >
        <Outlet />
      </ProLayout>
    </ConfigProvider>
  );
}
