import { expect, test, type WebSocketRoute } from '@playwright/test';

test('an unexpected guest is admitted separately from control over a direct connection', async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) throw new Error('Missing Worker address');
  const hostOrigin = process.env.SCREENINVITE_TEST_HOST_ORIGIN || baseURL;
  const hostContext = await browser.newContext();
  await hostContext.addInitScript(() => {
    Object.defineProperty(window, '__screenInviteDesktopToken__', { value: 'test-native-bridge' });
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const draw = () => {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#3355aa';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(Math.floor(performance.now() / 10) % canvas.width, 50, 25, 25);
        }
        requestAnimationFrame(draw);
      };
      draw();
      return canvas.captureStream(20);
    };
  });
  const nativeMessages: { t: string; enabled?: boolean }[] = [];
  await hostContext.routeWebSocket('**/ws/online-control', (socket) => {
    socket.onMessage((message) => {
      if (typeof message === 'string') nativeMessages.push(JSON.parse(message));
    });
    socket.send(JSON.stringify({ t: 'injector:status', available: true }));
  });
  const guestContext = await browser.newContext();
  if (process.env.SCREENINVITE_TEST_SIGNALING_DOUBLE === '1') {
    let hostSocket: WebSocketRoute | undefined;
    let guestSocket: WebSocketRoute | undefined;
    let admitted = false;
    await hostContext.routeWebSocket('**/api/rooms/*', (socket) => {
      hostSocket = socket;
      socket.onMessage((raw) => {
        if (typeof raw !== 'string') return;
        const message = JSON.parse(raw);
        if (message.t === 'host') socket.send(JSON.stringify({ t: 'ready' }));
        else if (message.t === 'accept') {
          admitted = true;
          guestSocket?.send(JSON.stringify({ t: 'admitted' }));
          socket.send(JSON.stringify({ t: 'admitted' }));
        } else if (message.t === 'signal' && admitted) guestSocket?.send(raw);
      });
      socket.onClose(() => guestSocket?.send(JSON.stringify({ t: 'peer-left' })));
    });
    await guestContext.routeWebSocket('**/api/rooms/*', (socket) => {
      guestSocket = socket;
      socket.onMessage((raw) => {
        if (typeof raw !== 'string') return;
        const message = JSON.parse(raw);
        if (message.t === 'join') {
          socket.send(JSON.stringify({ t: 'waiting' }));
          hostSocket?.send(JSON.stringify({ t: 'join-request', name: message.name }));
        } else if (message.t === 'signal' && admitted) hostSocket?.send(raw);
      });
    });
  }
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  try {
    await host.goto(new URL('/#/online', hostOrigin).href);
    const service = host.getByLabel('ScreenInvite service');
    if ((await service.inputValue()) !== baseURL) await service.fill(baseURL);
    await host.getByRole('button', { name: 'Share screen and create link' }).click();
    const invite = host.getByLabel('Guest invitation link');
    await expect(invite).toHaveValue(/#\/invite\/[\w-]+\/[\w-]+\/[\w-]+$/);
    await guest.goto(await invite.inputValue());
    await guest.getByRole('textbox').fill('Taylor');
    await guest.getByRole('button', { name: /join/i }).click();
    await expect(host.getByText('Join request')).toBeVisible();
    expect(
      await guest.locator('video').evaluate((video) => (video as HTMLVideoElement).videoWidth),
    ).toBe(0);
    expect(nativeMessages.some((message) => message.enabled)).toBe(false);

    await host.getByRole('button', { name: 'Let in' }).click();
    await expect
      .poll(() =>
        guest.locator('video').evaluate((video) => (video as HTMLVideoElement).videoWidth),
      )
      .toBeGreaterThan(0);
    await expect(host.getByText('Direct', { exact: true })).toBeVisible();
    expect(nativeMessages.some((message) => message.enabled)).toBe(false);
    if (new URL(hostOrigin).protocol === 'http:') {
      await host.getByLabel('I shared my entire primary monitor').check();
      await host.getByRole('button', { name: 'Allow control' }).click();
      await expect
        .poll(() => nativeMessages.some((message) => message.t === 'control' && message.enabled))
        .toBe(true);
      const takeControl = guest.getByRole('button', { name: 'Take control' });
      await expect(takeControl).toHaveClass(/\bbtn-primary\b/);
      await expect(takeControl).not.toHaveClass(/\bbtn-ghost\b/);
      await takeControl.click();
      await guest.getByLabel(/press escape to release control/i).click();
      await expect.poll(() => nativeMessages.some((message) => message.t === 'input')).toBe(true);
      await host.getByRole('button', { name: 'Pause control' }).click();
      await expect
        .poll(() => nativeMessages.filter((message) => message.t === 'control').at(-1)?.enabled)
        .toBe(false);
      await expect(guest.getByRole('button', { name: /^(take|release) control$/i })).toBeHidden();
    }
    await host.getByRole('button', { name: 'End session' }).click();
    await expect(guest.getByText(/host ended|session connection closed/i)).toBeVisible();
  } finally {
    await guestContext.close();
    await hostContext.close();
  }
});
