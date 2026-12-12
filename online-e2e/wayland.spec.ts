import { expect, test, type WebSocketRoute } from '@playwright/test';

function frame(sequence: number, width: number, height: number): Buffer {
  const bytes = Buffer.alloc(12 + width * height * 4);
  bytes.writeUInt32LE(sequence, 0);
  bytes.writeUInt32LE(width, 4);
  bytes.writeUInt32LE(height, 8);
  bytes.fill(Buffer.from([30, (170 + sequence) % 256, 140, 255]), 12);
  return bytes;
}

test('the experimental Wayland bridge requires native approval and stops on invalid geometry', async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) throw new Error('Missing Worker origin.');
  const hostOrigin = process.env.SCREENINVITE_TEST_HOST_ORIGIN || baseURL;
  const address = new URL(hostOrigin);
  test.skip(
    address.protocol !== 'http:' ||
      address.hostname !== 'localhost' ||
      process.env.SCREENINVITE_TEST_SIGNALING_DOUBLE === '1',
    'Requires a localhost desktop fixture and the signaling Worker.',
  );
  const hostContext = await browser.newContext();
  const guestContext = await browser.newContext();
  let sequence = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let sendInvalidFrame: (() => void) | undefined;
  let confirmControl: (() => void) | undefined;
  const received: Array<{ t: string; enabled?: boolean; guestId?: string }> = [];
  try {
    await hostContext.addInitScript(() => {
      Object.defineProperty(window, '__screenInviteDesktopToken__', {
        value: 'wayland-test-token',
      });
      Object.defineProperty(window, '__screenInviteWaylandCapture__', { value: true });
    });
    await hostContext.routeWebSocket('**/ws/wayland-capture', (socket: WebSocketRoute) => {
      sendInvalidFrame = () => {
        clearInterval(timer);
        socket.send(frame(++sequence, 161, 90));
      };
      let acknowledged = false;
      socket.onMessage((raw) => {
        if (typeof raw !== 'string') return;
        const message = JSON.parse(raw);
        received.push(message);
        if (message.t === 'capture:start') {
          // Frame content changes over time so video can start even if the first
          // canvas paint occurred before the outgoing MediaStream was attached.
          timer = setInterval(() => socket.send(frame(++sequence, 160, 90)), 80);
        } else if (message.t === 'frame:ack' && !acknowledged) {
          acknowledged = true;
          socket.send(JSON.stringify({ t: 'injector:status', available: true }));
        } else if (message.t === 'control' && message.enabled) {
          confirmControl = () =>
            socket.send(
              JSON.stringify({
                t: 'control:status',
                enabled: true,
                guestId: message.guestId,
              }),
            );
        }
      });
      socket.onClose(() => clearInterval(timer));
    });
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    await host.goto(new URL('/#/online', hostOrigin).href);
    await host.getByLabel('ScreenInvite service').fill(baseURL);
    await host.getByLabel('Use the experimental Wayland capture and control').check();
    await host.getByRole('button', { name: 'Share screen and create link' }).click();
    const invite = host.getByLabel('Guest invitation link');
    await expect(invite).toHaveValue(/#\/invite\//);
    await guest.goto(await invite.inputValue());
    await guest.getByRole('textbox').fill('Portal fixture');
    await guest.getByRole('button', { name: /join/i }).click();
    await host.getByRole('button', { name: 'Let in' }).click();
    await expect
      .poll(() =>
        guest.locator('video').evaluate((video) => (video as HTMLVideoElement).videoWidth),
      )
      .toBe(160);
    await expect(host.getByLabel('I shared my entire primary monitor')).toBeHidden();

    await host.getByRole('button', { name: 'Allow control' }).click();
    await expect.poll(() => typeof confirmControl).toBe('function');
    await expect(guest.getByRole('button', { name: 'Take control' })).toBeHidden();
    confirmControl?.();
    await guest.getByRole('button', { name: 'Take control' }).click();
    await guest.getByLabel(/press escape to release control/i).click();
    await expect.poll(() => received.some((message) => message.t === 'input')).toBe(true);

    await expect.poll(() => typeof sendInvalidFrame).toBe('function');
    sendInvalidFrame?.();
    await expect.poll(() => received.some((message) => message.t === 'capture:stop')).toBe(true);
    await expect(guest.getByText(/host ended|session connection closed/i)).toBeVisible();
  } finally {
    clearInterval(timer);
    await Promise.all([hostContext.close(), guestContext.close()]);
  }
});
