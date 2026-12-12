import { expect, test } from '@playwright/test';

test('a saved device requires fresh consent and an old link stops working after replacement', async ({
  browser,
  baseURL,
}) => {
  test.skip(
    process.env.SCREENINVITE_TEST_SIGNALING_DOUBLE === '1',
    'Device requests require the Worker.',
  );
  if (!baseURL) throw new Error('Missing Worker origin.');
  const origin = baseURL;
  const hostContext = await browser.newContext();
  const guestContext = await browser.newContext();
  try {
    await hostContext.addInitScript(() => {
      if (!navigator.mediaDevices) return;
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable.');
        const draw = () => {
          context.fillStyle = performance.now() % 1000 < 500 ? '#123844' : '#4b789f';
          context.fillRect(0, 0, 160, 90);
          requestAnimationFrame(draw);
        };
        draw();
        return canvas.captureStream(15);
      };
    });
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    async function makeAvailable() {
      await host.goto(`${origin}/#/online`);
      const service = host.getByLabel('ScreenInvite service');
      if ((await service.inputValue()) !== origin) await service.fill(origin);
      const details = host.locator('details').filter({ hasText: 'My devices' });
      if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
      await host.getByRole('button', { name: 'Make this device available' }).click();
      await expect(host.getByText('Available for requests.')).toBeVisible();
    }

    await makeAvailable();
    const link = host.getByLabel('Device pairing link');
    const original = await link.inputValue();
    await guest.goto(original);
    await guest.getByLabel('Device name').fill('Office');
    await guest.getByRole('button', { name: 'Save device' }).click();
    await guest.reload();
    await guest.getByLabel('Your name').fill('Riley');
    await guest.getByRole('button', { name: 'Request Office' }).click();
    await expect(host.getByText('Riley wants to start an assistance session.')).toBeVisible();
    await expect(host.getByLabel('Guest invitation link')).toHaveValue('');
    await host.getByRole('button', { name: 'Decline request' }).click();
    await expect(guest.getByText('The host declined your request.')).toBeVisible();

    await host.getByRole('button', { name: 'Stop accepting requests' }).click();
    await makeAvailable();
    await expect(link).toHaveValue(original);
    await guest.getByRole('button', { name: 'Request Office' }).click();
    await host.getByRole('button', { name: 'Approve device request' }).click();
    await expect(host.getByLabel('Guest invitation link')).toHaveValue('');
    await host.getByRole('button', { name: 'Share screen and create link' }).click();
    await expect(guest).toHaveURL(/#\/invite\//);
    await guest.getByRole('textbox').fill('Riley');
    await guest.getByRole('button', { name: /join/i }).click();
    await expect(host.getByText('Join request', { exact: true })).toBeVisible();
    const videoWidth = () =>
      guest.locator('video').evaluate((video) => (video as HTMLVideoElement).videoWidth);
    expect(await videoWidth()).toBe(0);
    await host.getByRole('button', { name: 'Let in' }).click();
    await expect.poll(videoWidth).toBeGreaterThan(0);
    await host.getByRole('button', { name: 'End session' }).click();

    await makeAvailable();
    await host.getByRole('button', { name: 'Replace device link' }).click();
    await expect(host.getByText('Available for requests.')).toBeVisible();
    await expect(link).not.toHaveValue(original);
    await guest.goto(`${origin}/#/devices`);
    await guest.getByRole('button', { name: 'Request Office' }).click();
    await expect(
      guest.getByText('The device is unavailable or this link was replaced.'),
    ).toBeVisible();
  } finally {
    await Promise.all([hostContext.close(), guestContext.close()]);
  }
});
