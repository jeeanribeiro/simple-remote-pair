import { expect, test } from '@playwright/test';
import type { InputEvent } from '../src/shared/protocol.js';

test('online viewer guards input and maps pointer coordinates to the painted video', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/client/lib/online-guest-input.ts';
    const { OnlineGuestInput } = await import(modulePath);
    const stage = document.createElement('div');
    const video = document.createElement('video');
    const cursor = document.createElement('span');
    Object.assign(stage.style, {
      position: 'absolute',
      inset: '0 auto auto 0',
      width: '400px',
      height: '200px',
    });
    Object.assign(video.style, { width: '100%', height: '100%', objectFit: 'contain' });
    stage.tabIndex = 0;
    // Synthetic pointers have no browser pointer-capture context.
    stage.setPointerCapture = () => {};
    Object.defineProperties(video, { videoWidth: { value: 200 }, videoHeight: { value: 200 } });
    stage.append(video, cursor);
    document.body.replaceChildren(stage);

    const events: InputEvent[] = [];
    let releases = 0;
    const input = new OnlineGuestInput(stage, video, cursor, {
      send: (message: InputEvent) => events.push(message),
      releaseRemote: () => releases++,
      onRelease: () => {},
      onZoom: () => {},
    });
    const pointer = (
      type: string,
      pointerId: number,
      x: number,
      y: number,
      pointerType = 'mouse',
    ) => {
      stage.dispatchEvent(
        new PointerEvent(type, { pointerId, clientX: x, clientY: y, pointerType, button: 0 }),
      );
    };

    pointer('pointerdown', 1, 140, 80);
    pointer('pointerup', 1, 140, 80);
    const before = [...events];
    input.take();
    pointer('pointerdown', 1, 90, 80); // letterbox
    pointer('pointerup', 1, 90, 80);
    pointer('pointerdown', 1, 140, 80);
    pointer('pointerup', 1, 140, 80);
    const mouse = events.splice(0);
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    const keys = events.splice(0);
    const after = input.active;

    // Pinching in view mode zooms without sending any remote input.
    pointer('pointerdown', 2, 160, 80, 'touch');
    pointer('pointerdown', 3, 240, 80, 'touch');
    pointer('pointermove', 2, 120, 80, 'touch');
    pointer('pointermove', 3, 280, 80, 'touch');
    pointer('pointerup', 2, 120, 80, 'touch');
    pointer('pointerup', 3, 280, 80, 'touch');
    const zoom = video.getBoundingClientRect().width;
    const pinch = events.splice(0);

    input.take();
    input.setMode('trackpad');
    pointer('pointerdown', 4, 200, 100, 'touch');
    pointer('pointermove', 4, 240, 100, 'touch');
    pointer('pointerup', 4, 240, 100, 'touch');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    pointer('pointerdown', 5, 80, 100, 'touch');
    pointer('pointerup', 5, 80, 100, 'touch');
    const trackpad = events.splice(0);
    input.dispose();
    return { before, mouse, keys, after, pinch, zoom, trackpad, releases };
  });

  expect(result.before).toEqual([]);
  expect(result.mouse).toEqual([
    { k: 'down', x: 0.2, y: 0.4, button: 0 },
    { k: 'up', button: 0 },
  ]);
  expect(result.keys).toEqual([{ k: 'key', key: 'Control', down: true }]);
  expect(result.after).toBe(false);
  expect(result.pinch).toEqual([]);
  expect(result.zoom).toBe(800);
  expect(result.trackpad).toEqual([
    { k: 'move', x: expect.closeTo(0.3), y: 0.4 },
    { k: 'down', x: expect.closeTo(0.3), y: 0.4, button: 0 },
    { k: 'up', button: 0 },
  ]);
  expect(result.releases).toBe(3);
});
