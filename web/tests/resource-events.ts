import type { Page } from '@playwright/test';

/**
 * 用可控桩替换 EventSource，避免 e2e 连接真实后端的 SSE。
 *
 * 默认按生产语义在连接建立后派发 open（组件用「首次 open 门闩」去重，不重复首读）；
 * 只有确实需要冻结连接语义、让刷新只来自显式通知的用例，才显式传 openOnConnect: false。
 */
export async function controlResourceEvents(page: Page, { openOnConnect = true } = {}) {
  await page.addInitScript(({ openOnConnect }) => {
    let reconnecting = false;
    class ResourceEventSource extends EventTarget {
      static readonly CLOSED = 2;
      readyState = 1;
      private forward = (event: Event) => {
        const { type, data } = (event as CustomEvent<{ type: string; data: string }>).detail;
        if (type === 'disconnect') {
          reconnecting = true;
          this.close();
          this.dispatchEvent(new Event('error'));
        } else {
          this.dispatchEvent(new MessageEvent(type, { data }));
        }
      };

      constructor(url: string) {
        super();
        if (url !== '/api/filesystems/events') throw new Error(`Unexpected stream: ${url}`);
        window.addEventListener('test-resource-event', this.forward);
        // 生产中的 EventSource 建连后一定派发 open；断线重建的 open 同样会派发。
        if (openOnConnect || reconnecting) queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      close() {
        this.readyState = ResourceEventSource.CLOSED;
        window.removeEventListener('test-resource-event', this.forward);
      }
    }

    Object.defineProperty(window, 'EventSource', { value: ResourceEventSource });
  }, { openOnConnect });

  return (type: 'snapshot' | 'management' | 'disconnect' | 'resync', data = '') => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('test-resource-event', { detail }));
  }, { type, data });
}
