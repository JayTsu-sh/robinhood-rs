import type { Page } from '@playwright/test';

async function installMockEventSource(page: Page) {
  await page.addInitScript(() => {
    if ((window as unknown as { __mockEventSourceInstalled?: boolean }).__mockEventSourceInstalled) return;
    (window as unknown as { __mockEventSourceInstalled?: boolean }).__mockEventSourceInstalled = true;
    const reconnecting = new Set<string>();
    const streamEvents: Record<string, string> = {
      '/api/filesystems/events': 'test-resource-event',
      '/api/policies/events': 'test-policy-event',
    };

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
        const channel = streamEvents[url];
        if (!channel) throw new Error(`Unexpected stream: ${url}`);
        this.url = url;
        this.channel = channel;
        window.addEventListener(channel, this.forward);
        if (reconnecting.has(url)) queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      close() {
        this.readyState = MockEventSource.CLOSED;
        window.removeEventListener(this.channel, this.forward);
      }
    }

    Object.defineProperty(window, 'EventSource', { value: MockEventSource });
  });
}

export async function controlResourceEvents(page: Page) {
  await installMockEventSource(page);
  return (type: 'snapshot' | 'management' | 'disconnect' | 'resync', data = '') => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('test-resource-event', { detail }));
  }, { type, data });
}

export async function controlPolicyEvents(page: Page) {
  await installMockEventSource(page);
  return (type: 'open' | 'policy' | 'run' | 'disconnect' | 'resync', data = '') => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('test-policy-event', { detail }));
  }, { type, data });
}
