// @ts-ignore vitest is run via npx and is not a local dependency in package.json
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
}));

import {
  subscribeWebMenuDismiss,
  type WebDocumentLike,
  type WebEventLike,
  type WebEventListener,
  type WebNodeLike,
} from "./web";

interface RegisteredListener {
  type: string;
  listener: WebEventListener;
  capture: boolean;
}

class FakeDocument implements WebDocumentLike {
  readonly listeners: RegisteredListener[] = [];

  addEventListener(type: string, listener: WebEventListener, options?: boolean): void {
    this.listeners.push({ type, listener, capture: Boolean(options) });
  }

  removeEventListener(type: string, listener: WebEventListener, options?: boolean): void {
    const capture = Boolean(options);
    const index = this.listeners.findIndex(
      (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
    );
    if (index >= 0) this.listeners.splice(index, 1);
  }

  dispatch(type: string, event: WebEventLike, capture?: boolean): void {
    for (const entry of [...this.listeners]) {
      if (entry.type !== type) continue;
      if (capture !== undefined && entry.capture !== capture) continue;
      entry.listener(event);
    }
  }
}

function createNode(contained: ReadonlySet<unknown>): WebNodeLike {
  return {
    contains: (target: unknown) => contained.has(target),
  };
}

describe("subscribeWebMenuDismiss", () => {
  it("does not register listeners and returns a safe cleanup when isWeb is false", () => {
    const doc = new FakeDocument();
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [createNode(new Set())],
      onDismiss,
      doc,
      isWeb: false,
      hasPointerEvent: true,
    });

    expect(doc.listeners).toHaveLength(0);
    expect(() => cleanup()).not.toThrow();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("returns a safe no-op cleanup when document is unavailable", () => {
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [createNode(new Set())],
      onDismiss,
      doc: null,
      isWeb: true,
      hasPointerEvent: true,
    });

    expect(() => cleanup()).not.toThrow();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("does not dismiss when pointerdown hits inside the menu node", () => {
    const doc = new FakeDocument();
    const menuItem = { label: "remove" };
    const menuNode = createNode(new Set([menuItem]));
    const triggerNode = createNode(new Set());
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [menuNode, triggerNode],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    doc.dispatch("pointerdown", { target: menuItem }, true);
    expect(onDismiss).not.toHaveBeenCalled();
    cleanup();
  });

  it("does not dismiss when pointerdown hits inside the trigger node", () => {
    const doc = new FakeDocument();
    const triggerIcon = { label: "ellipsis" };
    const menuNode = createNode(new Set());
    const triggerNode = createNode(new Set([triggerIcon]));
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [menuNode, triggerNode],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    doc.dispatch("pointerdown", { target: triggerIcon }, true);
    expect(onDismiss).not.toHaveBeenCalled();
    cleanup();
  });

  it("dismisses on outside pointerdown in the capture phase", () => {
    const doc = new FakeDocument();
    const menuNode = createNode(new Set([{ id: "menu" }]));
    const triggerNode = createNode(new Set([{ id: "trigger" }]));
    const outsideTarget = { id: "outside" };
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [menuNode, triggerNode],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    expect(doc.listeners.some((entry) => entry.type === "pointerdown" && entry.capture === true)).toBe(true);
    doc.dispatch("pointerdown", { target: outsideTarget }, true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("dismisses and prevents default on Escape key, ignoring other keys", () => {
    const doc = new FakeDocument();
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [createNode(new Set())],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    const enterPrevent = vi.fn();
    doc.dispatch("keydown", { key: "Enter", preventDefault: enterPrevent });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(enterPrevent).not.toHaveBeenCalled();

    const escPrevent = vi.fn();
    doc.dispatch("keydown", { key: "Escape", preventDefault: escPrevent });
    expect(escPrevent).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("does not falsely dismiss when no valid nodes with contains() are mounted yet", () => {
    const doc = new FakeDocument();
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [null, undefined, {}],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    doc.dispatch("pointerdown", { target: { id: "anywhere" } }, true);
    expect(onDismiss).not.toHaveBeenCalled();
    cleanup();
  });

  it("falls back to mousedown in capture phase when PointerEvent is unavailable", () => {
    const doc = new FakeDocument();
    const menuNode = createNode(new Set());
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [menuNode],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: false,
    });

    expect(doc.listeners.some((entry) => entry.type === "mousedown" && entry.capture === true)).toBe(true);
    expect(doc.listeners.some((entry) => entry.type === "pointerdown")).toBe(false);

    doc.dispatch("mousedown", { target: { id: "outside" } }, true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("removes both pointer and keydown listeners on cleanup", () => {
    const doc = new FakeDocument();
    const menuNode = createNode(new Set());
    const onDismiss = vi.fn();

    const cleanup = subscribeWebMenuDismiss({
      getContainedNodes: () => [menuNode],
      onDismiss,
      doc,
      isWeb: true,
      hasPointerEvent: true,
    });

    expect(doc.listeners).toHaveLength(2);
    cleanup();
    expect(doc.listeners).toHaveLength(0);

    doc.dispatch("pointerdown", { target: { id: "outside" } }, true);
    doc.dispatch("keydown", { key: "Escape" });
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
