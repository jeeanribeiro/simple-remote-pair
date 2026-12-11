import { expect, test } from '@playwright/test';

type RelayProbeWindow = Window & { screenInviteIceProbe: RTCPeerConnection[] };

// Opt in with a reachable TURN fixture and disposable credentials. This test
// drops the first attempt's ICE candidates; the fallback carries actual media
// over the fixture. No TURN endpoint is contacted in the default test run.
const turnUrl = process.env.SCREENINVITE_TEST_TURN;
const username = process.env.SCREENINVITE_TEST_TURN_USERNAME;
const credential = process.env.SCREENINVITE_TEST_TURN_PASSWORD;

test('a failed direct attempt switches to a real TURN relay and closes both peers', async ({
  browser,
  baseURL,
}) => {
  test.skip(!turnUrl || !username || !credential, 'Requires an opt-in TURN fixture');
  if (!turnUrl || !username || !credential || !baseURL) throw new Error('Missing test fixture');

  const hostContext = await browser.newContext();
  const guestContext = await browser.newContext();
  try {
    for (const context of [hostContext, guestContext]) {
      await context.addInitScript(() => {
        const probe: RTCPeerConnection[] = [];
        (window as RelayProbeWindow).screenInviteIceProbe = probe;
        const RealPeerConnection = globalThis.RTCPeerConnection;
        globalThis.RTCPeerConnection = class extends RealPeerConnection {
          constructor(configuration?: RTCConfiguration) {
            super(configuration);
            probe.push(this);
          }

          override addIceCandidate(candidate?: RTCIceCandidateInit | RTCIceCandidate | null) {
            if (this.getConfiguration().iceTransportPolicy === 'relay') {
              return super.addIceCandidate(candidate);
            }
            return Promise.resolve();
          }
        };
      });
    }
    await hostContext.addInitScript(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas capture unavailable');
        const draw = () => {
          ctx.fillStyle = '#23509a';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#fff';
          ctx.fillRect(Math.floor(performance.now() / 10) % canvas.width, 20, 14, 14);
          requestAnimationFrame(draw);
        };
        draw();
        return canvas.captureStream(10);
      };
    });

    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    await host.goto('/#/online');
    await host.getByLabel('ScreenInvite service').fill(baseURL);
    await host.getByText('Use my own TURN relay', { exact: true }).click();
    await host.getByLabel('TURN URLs').fill(turnUrl);
    await host.getByLabel('Temporary username').fill(username);
    await host.getByLabel('Temporary password').fill(credential);
    await host.getByRole('button', { name: 'Share screen and create link' }).click();
    const invite = host.getByLabel('Guest invitation link');
    await expect(invite).toHaveValue(/#\/invite\//);

    await guest.goto(await invite.inputValue());
    await guest.getByLabel('Your name').fill('Relay test');
    await guest.getByRole('button', { name: 'Ask to join' }).click();
    await host.getByRole('button', { name: 'Let in' }).click();

    for (const page of [host, guest]) {
      await expect
        .poll(() =>
          page.evaluate(() => {
            const first = (window as RelayProbeWindow).screenInviteIceProbe[0]?.getConfiguration();
            return (
              first && {
                policy: first.iceTransportPolicy,
                urls: first.iceServers?.flatMap(({ urls }) => urls),
              }
            );
          }),
        )
        .toEqual({ policy: 'all', urls: ['stun:stun.cloudflare.com:3478'] });
    }

    await expect(guest.getByText('Via relay', { exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(host.getByText('Via relay', { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        guest.locator('video').evaluate((video) => (video as HTMLVideoElement).videoWidth),
      )
      .toBe(160);

    for (const page of [host, guest]) {
      expect(
        await page.evaluate(async () => {
          const [first, second, ...extra] = (window as RelayProbeWindow).screenInviteIceProbe;
          const stats = await second?.getStats();
          const transport =
            stats &&
            [...stats.values()].find(
              (entry) => entry.type === 'transport' && entry.selectedCandidatePairId,
            );
          const pair = transport && stats?.get(transport.selectedCandidatePairId);
          const local = pair && stats?.get(pair.localCandidateId);
          const remote = pair && stats?.get(pair.remoteCandidateId);
          const secondConfig = second?.getConfiguration();
          return {
            firstClosed: first?.connectionState === 'closed',
            relaySelected: local?.candidateType === 'relay' && remote?.candidateType === 'relay',
            relayOnly: secondConfig?.iceTransportPolicy === 'relay',
            relayUrls: secondConfig?.iceServers?.flatMap(({ urls }) => urls),
            extra: extra.length,
          };
        }),
      ).toEqual({
        firstClosed: true,
        relaySelected: true,
        relayOnly: true,
        relayUrls: [turnUrl],
        extra: 0,
      });
    }

    await host.getByRole('button', { name: 'End session' }).click();
    await expect(guest.getByText(/host ended|session connection closed/i)).toBeVisible();
    for (const page of [host, guest]) {
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as RelayProbeWindow).screenInviteIceProbe.every(
              (peer) => peer.connectionState === 'closed',
            ),
          ),
        )
        .toBe(true);
    }
  } finally {
    await guestContext.close();
    await hostContext.close();
  }
});
