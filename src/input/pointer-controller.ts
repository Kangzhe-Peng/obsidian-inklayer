/**
 * Pointer input plumbing (DOM).
 *
 * Expands `getCoalescedEvents()` to capture the full Apple-Pencil sample rate
 * and `getPredictedEvents()` (where supported) for latency-compensated wet ink.
 * Coordinate mapping to world space is injected so this stays layout-agnostic.
 *
 * Pen and mouse draw; one finger pans and two fingers pan/zoom the surface.
 * Touches that begin while the pen is down or during the post-pen guard are
 * rejected before reaching gesture handling. We drive gestures ourselves
 * because the drawing surface uses `touch-action: none`
 * — on iOS WebKit a pen drag over a scrollable (`pan-y`) surface is otherwise
 * hijacked as a scroll, firing `pointercancel` and cutting the stroke short.
 * The full pen/touch arbitration + pinch-zoom lives in Phase 0.2
 * (`input/palm-rejection.ts`).
 */

import type { Vec2 } from "../canvas/viewport";
import type { DiagnosticSample, PointerEventSource, RawInputRecord } from "./diagnostics";
import { normalizePointerMove } from "./input-normalizer";
import { PalmRejection, kindOf } from "./palm-rejection";

export type PointerSample = DiagnosticSample;

export type PointerDebugType = "down" | "move" | "up" | "cancel";

export type PointerDebugRecord = RawInputRecord;

/** Only a real stylus is isolated from host-app navigation gestures. */
export function shouldIsolateHostGesture(pointerType: string): boolean {
  return pointerType === "pen";
}

/**
 * A pen can emit pointer events while hovering or when a barrel button is
 * pressed. Only the primary tip-contact bit or a positive pressure reading is
 * evidence that the nib is actually touching the screen.
 */
export function isDrawingContact(
  pointerType: string,
  buttons: number,
  pressure: number,
): boolean {
  if (pointerType !== "pen") return true;
  return (buttons & 1) !== 0 || pressure > 0;
}

export interface PointerControllerCallbacks {
  onStart(sample: PointerSample): void;
  /** `coalesced` carries every retained move sample; `predicted` is discarded on commit. */
  onMove(coalesced: PointerSample[], predicted: PointerSample[]): void;
  onEnd(sample: PointerSample): void;
  onCancel(): void;
  /** Single-finger vertical pan; `deltaY` is how far to scroll down, in CSS px. */
  onPan?(deltaY: number): void;
  /** Two-finger pinch: incremental zoom factor about a client-space center, plus midpoint pan. */
  onPinch?(info: {
    scaleFactor: number;
    centerX: number;
    centerY: number;
    dxCss: number;
    dyCss: number;
  }): void;
  /** Raw drawing-pointer events, for the diagnostic HUD. */
  onDebug?(record: PointerDebugRecord): void;
}

export interface PointerControllerOptions {
  /** Prefer early pointerrawupdate events; regular pointermove remains a deduplicated fallback. */
  usePointerRawUpdate?: boolean;
}

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

interface TouchPoint {
  x: number;
  y: number;
}

export class PointerController {
  private activePointerId: number | null = null;
  private readonly touches = new Map<number, TouchPoint>();
  private pinchDist = 0;
  private pinchMid: TouchPoint = { x: 0, y: 0 };
  private readonly palm = new PalmRejection();
  private penCompatibilityActive = false;
  private penCompatibilityReleaseFrame = 0;
  private lastCommittedTimeStamp = -Infinity;

  constructor(
    private readonly el: HTMLElement,
    private readonly toWorld: (clientX: number, clientY: number) => Vec2,
    private readonly callbacks: PointerControllerCallbacks,
    private readonly options: PointerControllerOptions = {},
  ) {}

  attach(): void {
    // Capture at the drawing target so pen events are handled before they can
    // bubble into Obsidian's mobile edge-swipe/sidebar recognizer.
    this.el.addEventListener("pointerdown", this.onPointerDown, true);
    this.el.addEventListener("pointermove", this.onPointerMove, true);
    if (this.options.usePointerRawUpdate) {
      this.el.addEventListener("pointerrawupdate", this.onPointerRawUpdate, true);
    }
    this.el.addEventListener("pointerup", this.onPointerUp, true);
    this.el.addEventListener("pointercancel", this.onPointerCancel, true);
    this.el.addEventListener("touchstart", this.onCompatibilityTouch, {
      capture: true,
      passive: false,
    });
    this.el.addEventListener("touchmove", this.onCompatibilityTouch, {
      capture: true,
      passive: false,
    });
    this.el.addEventListener("touchend", this.onCompatibilityTouch, {
      capture: true,
      passive: false,
    });
    this.el.addEventListener("touchcancel", this.onCompatibilityTouch, {
      capture: true,
      passive: false,
    });
  }

  detach(): void {
    this.el.removeEventListener("pointerdown", this.onPointerDown, true);
    this.el.removeEventListener("pointermove", this.onPointerMove, true);
    if (this.options.usePointerRawUpdate) {
      this.el.removeEventListener("pointerrawupdate", this.onPointerRawUpdate, true);
    }
    this.el.removeEventListener("pointerup", this.onPointerUp, true);
    this.el.removeEventListener("pointercancel", this.onPointerCancel, true);
    this.el.removeEventListener("touchstart", this.onCompatibilityTouch, true);
    this.el.removeEventListener("touchmove", this.onCompatibilityTouch, true);
    this.el.removeEventListener("touchend", this.onCompatibilityTouch, true);
    this.el.removeEventListener("touchcancel", this.onCompatibilityTouch, true);
    if (this.penCompatibilityReleaseFrame) {
      window.cancelAnimationFrame(this.penCompatibilityReleaseFrame);
      this.penCompatibilityReleaseFrame = 0;
    }
    this.penCompatibilityActive = false;
  }

  private isolatePenEvent(event: PointerEvent): void {
    if (!shouldIsolateHostGesture(event.pointerType)) return;
    event.stopPropagation();
  }

  private beginPenCompatibilityBlock(): void {
    if (this.penCompatibilityReleaseFrame) {
      window.cancelAnimationFrame(this.penCompatibilityReleaseFrame);
      this.penCompatibilityReleaseFrame = 0;
    }
    this.penCompatibilityActive = true;
  }

  private endPenCompatibilityBlock(): void {
    if (this.penCompatibilityReleaseFrame) {
      window.cancelAnimationFrame(this.penCompatibilityReleaseFrame);
    }
    // Keep the block through the current frame so a compatibility touchend
    // emitted just after pointerup cannot complete the host's swipe gesture.
    this.penCompatibilityReleaseFrame = window.requestAnimationFrame(() => {
      this.penCompatibilityReleaseFrame = 0;
      this.penCompatibilityActive = false;
    });
  }

  private readonly onCompatibilityTouch = (event: TouchEvent): void => {
    const stylusTouch = Array.from(event.changedTouches).some(
      (touch) => (touch as Touch & { touchType?: string }).touchType === "stylus",
    );
    if (!this.penCompatibilityActive && !stylusTouch) return;
    event.preventDefault();
    event.stopPropagation();
  };

  private toSample(event: PointerEvent): PointerSample {
    const { x, y } = this.toWorld(event.clientX, event.clientY);
    return {
      x,
      y,
      pressure: event.pressure,
      tiltX: event.tiltX,
      tiltY: event.tiltY,
      timeStamp: event.timeStamp,
      pointerType: event.pointerType,
      pointerId: event.pointerId,
      buttons: event.buttons,
      twist: event.twist,
    };
  }

  private emitDebug(
    type: PointerDebugType,
    eventSource: PointerEventSource,
    event: PointerEvent,
    coalescedSamples: PointerSample[] = [],
    predictedSamples: PointerSample[] = [],
    coalescedApiAvailable = false,
    predictedApiAvailable = false,
    handlerStartTimeStamp = now(),
    processingDurationMs = 0,
    committedSamples?: PointerSample[],
  ): void {
    this.callbacks.onDebug?.({
      type,
      eventSource,
      pointerType: event.pointerType,
      pointerId: event.pointerId,
      pressure: event.pressure,
      coalesced: coalescedSamples.length,
      timeStamp: event.timeStamp,
      sample: this.toSample(event),
      coalescedSamples,
      ...(committedSamples ? { committedSamples } : {}),
      predictedSamples,
      coalescedApiAvailable,
      predictedApiAvailable,
      handlerStartTimeStamp,
      processingDurationMs,
    });
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const handlerStart = now();
    // Hover-capable pens with barrel buttons can emit pointerdown without the
    // nib touching the display. Do not turn those button presses into strokes.
    if (!isDrawingContact(event.pointerType, event.buttons, event.pressure)) return;
    const role = this.palm.down(event.pointerId, kindOf(event.pointerType), event.timeStamp);

    if (role === "draw") {
      this.isolatePenEvent(event);
      if (shouldIsolateHostGesture(event.pointerType)) this.beginPenCompatibilityBlock();
      // A stylus landing cancels any in-progress finger gesture.
      this.touches.clear();
      if (this.activePointerId !== null) {
        // A previous stroke never received its pointerup — iOS drops it when you
        // lift and re-touch quickly (e.g. the down-stroke then the bar of a "T").
        // Finalize that stroke so this new one isn't dropped by the guard.
        this.release(this.activePointerId);
        this.callbacks.onCancel();
      }
      this.activePointerId = event.pointerId;
      this.lastCommittedTimeStamp = event.timeStamp;
      this.el.setPointerCapture(event.pointerId);
      event.preventDefault();
      this.callbacks.onStart(this.toSample(event));
      this.emitDebug(
        "down",
        "pointerdown",
        event,
        [],
        [],
        false,
        false,
        handlerStart,
        now() - handlerStart,
      );
      return;
    }

    if (role === "pan" || role === "pinch") {
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.touches.size >= 2) this.initPinch();
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerId === this.activePointerId) {
      this.handleDrawingMove(event, "pointermove");
      return;
    }

    const prev = this.touches.get(event.pointerId);
    if (!prev) return;
    const cur = { x: event.clientX, y: event.clientY };
    this.touches.set(event.pointerId, cur);

    if (this.touches.size === 1) {
      this.callbacks.onPan?.(prev.y - cur.y);
      return;
    }
    // Two fingers: incremental pinch-zoom + midpoint pan.
    const pair = this.firstTwoTouches();
    if (!pair || !this.callbacks.onPinch) return;
    const dist = distance(pair[0], pair[1]);
    const mid = midpoint(pair[0], pair[1]);
    if (this.pinchDist > 0) {
      this.callbacks.onPinch({
        scaleFactor: dist / this.pinchDist,
        centerX: mid.x,
        centerY: mid.y,
        dxCss: mid.x - this.pinchMid.x,
        dyCss: mid.y - this.pinchMid.y,
      });
    }
    this.pinchDist = dist;
    this.pinchMid = mid;
  };

  private readonly onPointerRawUpdate = (rawEvent: Event): void => {
    const event = rawEvent as PointerEvent;
    if (event.pointerId !== this.activePointerId) return;
    this.handleDrawingMove(event, "pointerrawupdate");
  };

  private handleDrawingMove(
    event: PointerEvent,
    eventSource: "pointermove" | "pointerrawupdate",
  ): void {
    const handlerStart = now();
    this.isolatePenEvent(event);
    if (event.cancelable) event.preventDefault();
    const coalescedApiAvailable = typeof event.getCoalescedEvents === "function";
    const predictedApiAvailable = typeof event.getPredictedEvents === "function";
    const coalesced = (coalescedApiAvailable ? event.getCoalescedEvents() : []).map((item) =>
      this.toSample(item),
    );
    const predicted = (predictedApiAvailable ? event.getPredictedEvents() : []).map((item) =>
      this.toSample(item),
    );
    const normalized = normalizePointerMove(this.toSample(event), coalesced, predicted);
    // PE3 specifies that raw coalesced samples reappear in the following
    // pointermove. Timestamp filtering lets pointermove remain a safe fallback
    // without committing the same hardware sample twice.
    const committed = normalized.committed.filter((sample) => {
      if (sample.timeStamp <= this.lastCommittedTimeStamp) return false;
      // Hover-capable Android pens can emit a non-contact tail (buttons=0,
      // pressure=0) before pointerup. Do not let those samples enter document
      // geometry or advance the deduplication timestamp; a later contact sample
      // from pointermove must remain eligible as the safe fallback.
      if (!isDrawingContact(sample.pointerType, sample.buttons, sample.pressure)) return false;
      return true;
    });
    for (const sample of committed) {
      this.lastCommittedTimeStamp = Math.max(this.lastCommittedTimeStamp, sample.timeStamp);
    }
    this.callbacks.onMove(committed, normalized.predicted);
    this.emitDebug(
      "move",
      eventSource,
      event,
      coalesced,
      predicted,
      coalescedApiAvailable,
      predictedApiAvailable,
      handlerStart,
      now() - handlerStart,
      committed,
    );
  }

  private initPinch(): void {
    const pair = this.firstTwoTouches();
    if (!pair) return;
    this.pinchDist = distance(pair[0], pair[1]);
    this.pinchMid = midpoint(pair[0], pair[1]);
  }

  private firstTwoTouches(): [TouchPoint, TouchPoint] | null {
    const it = this.touches.values();
    const a = it.next();
    const b = it.next();
    if (a.done || b.done) return null;
    return [a.value, b.value];
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    const handlerStart = now();
    this.palm.up(event.pointerId, event.timeStamp);
    if (event.pointerId === this.activePointerId) {
      this.isolatePenEvent(event);
      event.preventDefault();
      this.release(event.pointerId);
      this.callbacks.onEnd(this.toSample(event));
      this.emitDebug(
        "up",
        "pointerup",
        event,
        [],
        [],
        false,
        false,
        handlerStart,
        now() - handlerStart,
      );
      if (shouldIsolateHostGesture(event.pointerType)) this.endPenCompatibilityBlock();
      return;
    }
    this.endTouch(event.pointerId);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    const handlerStart = now();
    this.palm.cancel(event.pointerId, event.timeStamp);
    if (event.pointerId === this.activePointerId) {
      this.isolatePenEvent(event);
      this.release(event.pointerId);
      this.callbacks.onCancel();
      this.emitDebug(
        "cancel",
        "pointercancel",
        event,
        [],
        [],
        false,
        false,
        handlerStart,
        now() - handlerStart,
      );
      if (shouldIsolateHostGesture(event.pointerType)) this.endPenCompatibilityBlock();
      return;
    }
    this.endTouch(event.pointerId);
  };

  /** Drop a finger; if one remains, re-seed the pinch baseline for a clean pan. */
  private endTouch(pointerId: number): void {
    if (!this.touches.delete(pointerId)) return;
    if (this.touches.size === 2) this.initPinch();
  }

  private release(pointerId: number): void {
    if (this.el.hasPointerCapture(pointerId)) this.el.releasePointerCapture(pointerId);
    this.activePointerId = null;
    this.lastCommittedTimeStamp = -Infinity;
  }
}

function distance(a: TouchPoint, b: TouchPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpoint(a: TouchPoint, b: TouchPoint): TouchPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
