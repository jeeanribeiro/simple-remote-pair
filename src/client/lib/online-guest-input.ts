import type { InputEvent, MouseButton } from '../../shared/protocol.js';

type Point = { x: number; y: number };
type InputMode = 'touch' | 'trackpad';
type Drag = {
  pointerId: number;
  start: Point;
  last: Point;
  kind: 'pan' | 'touch' | 'trackpad';
  pressed: boolean;
  moved: boolean;
};

interface Pinch {
  distance: number;
  midpoint: Point;
  zoom: number;
  pan: Point;
}

interface GuestInputOptions {
  send: (event: InputEvent) => void;
  releaseRemote: () => void;
  onRelease: () => void;
  onZoom: (zoom: number) => void;
}

const MIN_DRAG_DISTANCE = 8;
const MAX_ZOOM = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function pointerPoint(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

/** Translate input against the painted video, including zoom and letterbox bars. */
export class OnlineGuestInput {
  private readonly abort = new AbortController();
  private readonly fingers = new Map<number, Point>();
  private readonly keys = new Set<string>();
  private readonly buttons = new Set<MouseButton>();
  private readonly resizeObserver: ResizeObserver;
  private controlling = false;
  private mode: InputMode = 'touch';
  private zoomLevel = 1;
  private pan: Point = { x: 0, y: 0 };
  private cursor: Point = { x: 0.5, y: 0.5 };
  private drag: Drag | null = null;
  private pinch: Pinch | null = null;
  private pendingMove: Point | null = null;
  private frame = 0;

  constructor(
    private readonly stage: HTMLElement,
    private readonly video: HTMLVideoElement,
    private readonly marker: HTMLElement,
    private readonly options: GuestInputOptions,
  ) {
    const signal = this.abort.signal;
    stage.addEventListener('pointerdown', (event) => this.pointerDown(event), { signal });
    stage.addEventListener('pointermove', (event) => this.pointerMove(event), { signal });
    stage.addEventListener('pointerup', (event) => this.pointerUp(event), { signal });
    stage.addEventListener('pointercancel', (event) => this.cancelPointer(event.pointerId), {
      signal,
    });
    stage.addEventListener('lostpointercapture', (event) => this.cancelPointer(event.pointerId), {
      signal,
    });
    stage.addEventListener(
      'wheel',
      (event) => {
        if (!this.controlling) return;
        event.preventDefault();
        const perNotch = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 3 : 100;
        this.options.send({
          k: 'wheel',
          dx: event.deltaX / perNotch,
          dy: -event.deltaY / perNotch,
        });
      },
      { signal, passive: false },
    );
    stage.addEventListener(
      'contextmenu',
      (event) => {
        if (this.controlling) event.preventDefault();
      },
      { signal },
    );
    stage.addEventListener('keydown', (event) => this.keyEvent(event, true), { signal });
    stage.addEventListener('keyup', (event) => this.keyEvent(event, false), { signal });
    stage.addEventListener('blur', () => this.releaseKeys(), { signal });
    window.addEventListener('blur', () => this.release(), { signal });
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) this.release();
      },
      { signal },
    );
    video.addEventListener('resize', () => this.renderViewport(), { signal });
    this.resizeObserver = new ResizeObserver(() => this.setZoom(this.zoomLevel, this.pan));
    this.resizeObserver.observe(stage);
  }

  get active(): boolean {
    return this.controlling;
  }

  take(): void {
    this.controlling = true;
    this.stage.classList.add('stage-controlling');
    this.renderCursor();
    this.stage.focus({ preventScroll: true });
  }

  release(): void {
    if (!this.controlling) return;
    this.controlling = false;
    this.stage.classList.remove('stage-controlling');
    this.releaseAll();
    this.drag = null;
    this.renderCursor();
    this.options.onRelease();
  }

  dispose(): void {
    this.release();
    this.abort.abort();
    this.resizeObserver.disconnect();
  }

  setMode(mode: InputMode): void {
    if (this.mode === mode) return;
    if (this.controlling) this.releaseAll();
    this.drag = null;
    this.mode = mode;
    this.renderCursor();
  }

  setZoom(zoom: number, pan: Point = this.pan): void {
    const previous = this.zoomLevel;
    this.zoomLevel = clamp(zoom, 1, MAX_ZOOM);
    const maxX = (this.stage.clientWidth * (this.zoomLevel - 1)) / 2;
    const maxY = (this.stage.clientHeight * (this.zoomLevel - 1)) / 2;
    this.pan = { x: clamp(pan.x, -maxX, maxX), y: clamp(pan.y, -maxY, maxY) };
    this.renderViewport();
    if (previous !== this.zoomLevel) this.options.onZoom(this.zoomLevel);
  }

  clickCursor(button: MouseButton): void {
    if (!this.controlling || this.buttons.size > 0) return;
    this.options.send({ k: 'down', ...this.cursor, button });
    this.options.send({ k: 'up', button });
  }

  scroll(dy: number): void {
    if (this.controlling) this.options.send({ k: 'wheel', dx: 0, dy });
  }

  stroke(key: string, modifiers: readonly string[] = []): void {
    if (!this.controlling) return;
    for (const modifier of modifiers) this.options.send({ k: 'key', key: modifier, down: true });
    this.options.send({ k: 'key', key, down: true });
    this.options.send({ k: 'key', key, down: false });
    for (const modifier of [...modifiers].reverse()) {
      this.options.send({ k: 'key', key: modifier, down: false });
    }
  }

  private releaseAll(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pendingMove = null;
    this.buttons.clear();
    this.keys.clear();
    this.options.releaseRemote();
  }

  private releaseKeys(): void {
    for (const key of this.keys) this.options.send({ k: 'key', key, down: false });
    this.keys.clear();
  }

  private contentBounds(): { left: number; top: number; width: number; height: number } | null {
    const { videoWidth, videoHeight } = this.video;
    const rect = this.video.getBoundingClientRect();
    if (!videoWidth || !videoHeight || !rect.width || !rect.height) return null;
    const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight);
    const width = videoWidth * scale;
    const height = videoHeight * scale;
    return {
      left: rect.left + (rect.width - width) / 2,
      top: rect.top + (rect.height - height) / 2,
      width,
      height,
    };
  }

  private mapPoint(point: Point): Point | null {
    const bounds = this.contentBounds();
    if (!bounds) return null;
    const x = (point.x - bounds.left) / bounds.width;
    const y = (point.y - bounds.top) / bounds.height;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
  }

  private renderViewport(): void {
    this.video.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px) scale(${this.zoomLevel})`;
    this.renderCursor();
  }

  private renderCursor(): void {
    if (!this.controlling || this.mode !== 'trackpad') {
      this.marker.hidden = true;
      return;
    }
    const bounds = this.contentBounds();
    this.marker.hidden = !bounds;
    if (!bounds) return;
    const { left, top } = this.stage.getBoundingClientRect();
    this.marker.style.left = `${bounds.left - left + bounds.width * this.cursor.x}px`;
    this.marker.style.top = `${bounds.top - top + bounds.height * this.cursor.y}px`;
  }

  private move(point: Point): void {
    this.cursor = point;
    this.renderCursor();
    this.pendingMove = point;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const pending = this.pendingMove;
      this.pendingMove = null;
      if (pending && this.controlling) this.options.send({ k: 'move', ...pending });
    });
  }

  private press(point: Point, button: MouseButton): void {
    this.pendingMove = null;
    this.buttons.add(button);
    this.cursor = point;
    this.options.send({ k: 'down', ...point, button });
  }

  private releaseButton(button: MouseButton): void {
    if (!this.buttons.has(button)) return;
    const pending = this.pendingMove;
    this.pendingMove = null;
    if (pending) this.options.send({ k: 'move', ...pending });
    this.buttons.delete(button);
    this.options.send({ k: 'up', button });
  }

  private pointerDown(event: PointerEvent): void {
    const point = pointerPoint(event);
    if (event.pointerType === 'touch') {
      this.fingers.set(event.pointerId, point);
      this.stage.setPointerCapture(event.pointerId);
      if (this.fingers.size === 2) {
        this.drag = null;
        if (this.controlling) this.releaseAll();
        this.pinch = this.readPinch();
        return;
      }
      if (this.fingers.size > 1) return;
      this.startDrag(event, point, this.controlling ? this.mode : 'pan');
      return;
    }
    if (this.fingers.size || (event.button !== 0 && event.button !== 1 && event.button !== 2))
      return;
    if (!this.controlling) {
      if (event.button === 0 && this.zoomLevel > 1) this.startDrag(event, point, 'pan');
      return;
    }
    const remote = this.mapPoint(point);
    if (!remote) return;
    event.preventDefault();
    this.stage.focus({ preventScroll: true });
    this.stage.setPointerCapture(event.pointerId);
    this.press(remote, event.button);
  }

  private startDrag(event: PointerEvent, point: Point, kind: Drag['kind']): void {
    if (this.drag) return;
    event.preventDefault();
    this.stage.setPointerCapture(event.pointerId);
    this.drag = {
      pointerId: event.pointerId,
      start: point,
      last: point,
      kind,
      pressed: false,
      moved: false,
    };
  }

  private readPinch(): Pinch | null {
    const [a, b] = this.fingers.values();
    if (!a || !b) return null;
    return {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      zoom: this.zoomLevel,
      pan: this.pan,
    };
  }

  private pointerMove(event: PointerEvent): void {
    const point = pointerPoint(event);
    if (event.pointerType === 'touch') {
      if (!this.fingers.has(event.pointerId)) return;
      this.fingers.set(event.pointerId, point);
    }
    if (this.pinch) {
      const next = this.readPinch();
      if (!next) return;
      const zoom = clamp((next.distance / this.pinch.distance) * this.pinch.zoom, 1, MAX_ZOOM);
      const ratio = zoom / this.pinch.zoom;
      const rect = this.stage.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      this.setZoom(zoom, {
        x: next.midpoint.x - x - (this.pinch.midpoint.x - x - this.pinch.pan.x) * ratio,
        y: next.midpoint.y - y - (this.pinch.midpoint.y - y - this.pinch.pan.y) * ratio,
      });
      return;
    }
    if (this.drag?.pointerId === event.pointerId) {
      this.moveDrag(this.drag, point);
      return;
    }
    if (this.controlling && event.pointerType !== 'touch') {
      const target = this.mapPoint(point);
      if (target) this.move(target);
    }
  }

  private moveDrag(drag: Drag, point: Point): void {
    if (
      !drag.moved &&
      Math.hypot(drag.start.x - point.x, drag.start.y - point.y) < MIN_DRAG_DISTANCE
    )
      return;
    drag.moved = true;
    const dx = point.x - drag.last.x;
    const dy = point.y - drag.last.y;
    drag.last = point;
    if (drag.kind === 'pan') {
      this.setZoom(this.zoomLevel, { x: this.pan.x + dx, y: this.pan.y + dy });
    } else if (this.controlling && drag.kind === 'trackpad') {
      this.move({
        x: clamp(this.cursor.x + dx / Math.max(1, this.stage.clientWidth), 0, 1),
        y: clamp(this.cursor.y + dy / Math.max(1, this.stage.clientHeight), 0, 1),
      });
    } else if (this.controlling) {
      const start = this.mapPoint(drag.start);
      if (!start) return;
      if (!drag.pressed) {
        this.press(start, 0);
        drag.pressed = true;
      }
      const target = this.mapPoint(point);
      if (target) this.move(target);
    }
  }

  private pointerUp(event: PointerEvent): void {
    this.fingers.delete(event.pointerId);
    if (this.fingers.size < 2) this.pinch = null;
    if (this.drag?.pointerId === event.pointerId) {
      const drag = this.drag;
      this.drag = null;
      if (drag.kind === 'pan' || !this.controlling) return;
      if (drag.pressed) this.releaseButton(0);
      if (drag.moved) return;
      const point = drag.kind === 'trackpad' ? this.cursor : this.mapPoint(drag.start);
      if (point) {
        this.press(point, 0);
        this.releaseButton(0);
      }
      return;
    }
    if (
      this.controlling &&
      event.pointerType !== 'touch' &&
      (event.button === 0 || event.button === 1 || event.button === 2)
    ) {
      this.releaseButton(event.button);
    }
  }

  private cancelPointer(pointerId: number): void {
    this.fingers.delete(pointerId);
    if (this.fingers.size < 2) this.pinch = null;
    if (this.drag?.pointerId === pointerId) this.drag = null;
    if (this.buttons.size > 0) this.releaseAll();
  }

  private keyEvent(event: KeyboardEvent, down: boolean): void {
    if (!this.controlling || event.isComposing || !event.key || event.key.length > 32) return;
    event.preventDefault();
    if (event.key === 'Escape' && down) {
      this.release();
      return;
    }
    if (event.repeat) return;
    if (down) this.keys.add(event.key);
    else if (!this.keys.delete(event.key)) return;
    this.options.send({ k: 'key', key: event.key, down });
  }
}
