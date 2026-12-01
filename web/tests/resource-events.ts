import type { Page } from '@playwright/test';

/**
 * 可控 EventSource 桩：同一套实现覆盖两条 SSE 通道。
 *
 * 建连是否自动派发 `open` 按通道区分：
 * - 资源通道默认派发，与生产语义一致（资源组件用「首次 open 门闩」去重，不重复首读）；
 *   需要冻结连接时序、精确计数的用例显式传 `openOnConnect: false`。
 * - 策略通道默认不派发，让刷新只来自用例的显式通知（与上游 console.spec 的请求计数口径一致）。
 * 断线重建（`disconnect` → error → 组件重连）时两个通道都按生产语义派发 `open`。
 *
 * 每个页面只安装一次：多个 helper 先后调用时以第一次的选项为准。
 */
export async function installMockEventSource(page: Page, {
  resourceOpen = true, policyOpen = false,
}: { resourceOpen?: boolean; policyOpen?: boolean } = {}) {
  await page.addInitScript(({ resourceOpen, policyOpen }) => {
    const installed = (window as unknown as { __mockEventSourceInstalled?: boolean });
    if (installed.__mockEventSourceInstalled) return;
    installed.__mockEventSourceInstalled = true;
    const channels: Record<string, { event: string; open: boolean }> = {
      '/api/filesystems/events': { event: 'test-resource-event', open: resourceOpen },
      '/api/policies/events': { event: 'test-policy-event', open: policyOpen },
    };
    const reconnecting = new Set<string>();

    class MockEventSource extends EventTarget {
      static readonly CLOSED = 2;
      readyState = 1;
      private readonly channel: string;
      private readonly url: string;
      private forward = (event: Event) => {
        const { type, data } = (event as CustomEvent<{ type: string; data: string }>).detail;
        if (type === 'disconnect') {
          reconnecting.add(this.url);
          this.close();
          this.dispatchEvent(new Event('error'));
        } else if (type === 'open') {
          this.dispatchEvent(new Event('open'));
        } else {
          this.dispatchEvent(new MessageEvent(type, { data }));
        }
      };

      constructor(url: string) {
        super();
        const channel = channels[url];
        if (!channel) throw new Error(`Unexpected stream: ${url}`);
        this.url = url;
        this.channel = channel.event;
        window.addEventListener(this.channel, this.forward);
        // 生产中的 EventSource 建连后一定派发 open；断线重建的 open 同样会派发。
        if (channel.open || reconnecting.has(url)) queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      close() {
        this.readyState = MockEventSource.CLOSED;
        window.removeEventListener(this.channel, this.forward);
      }
    }

    Object.defineProperty(window, 'EventSource', { value: MockEventSource });
  }, { resourceOpen, policyOpen });
}

/** 资源通道（/api/filesystems/events）的事件注入入口。 */
export async function controlResourceEvents(page: Page, { openOnConnect = true } = {}) {
  await installMockEventSource(page, { resourceOpen: openOnConnect });
  return (type: 'snapshot' | 'management' | 'disconnect' | 'resync', data = '') => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('test-resource-event', { detail }));
  }, { type, data });
}

/** 策略通道（/api/policies/events）的事件注入入口。 */
export async function controlPolicyEvents(page: Page, { openOnConnect = false } = {}) {
  await installMockEventSource(page, { policyOpen: openOnConnect });
  return (type: 'open' | 'policy' | 'run' | 'disconnect' | 'resync', data = '') => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('test-policy-event', { detail }));
  }, { type, data });
}
