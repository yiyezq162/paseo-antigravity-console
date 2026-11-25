import { Platform } from "react-native";

export interface WebNodeLike {
  contains?(target: unknown): boolean;
}

export interface WebEventLike {
  target?: unknown;
  key?: string;
  preventDefault?(): void;
}

export type WebEventListener = (event: WebEventLike) => void;

export interface WebDocumentLike {
  addEventListener(type: string, listener: WebEventListener, options?: boolean): void;
  removeEventListener(type: string, listener: WebEventListener, options?: boolean): void;
}

export interface WebMenuDismissOptions {
  getContainedNodes(): ReadonlyArray<unknown>;
  onDismiss(): void;
  doc?: WebDocumentLike | null;
  isWeb?: boolean;
  hasPointerEvent?: boolean;
}

function defaultDocument(): WebDocumentLike | null {
  const candidate = (globalThis as { document?: unknown }).document;
  if (
    candidate &&
    typeof candidate === "object" &&
    typeof (candidate as WebDocumentLike).addEventListener === "function" &&
    typeof (candidate as WebDocumentLike).removeEventListener === "function"
  ) {
    return candidate as WebDocumentLike;
  }
  return null;
}

function hasContains(node: unknown): node is Required<WebNodeLike> {
  return Boolean(node && typeof node === "object" && typeof (node as WebNodeLike).contains === "function");
}

/**
 * Listens on the web document for outside pointer presses (capture phase) and Escape key presses
 * to dismiss an inline floating menu without needing a full-screen overlay that could swallow clicks.
 */
export function subscribeWebMenuDismiss(options: WebMenuDismissOptions): () => void {
  const isWeb = options.isWeb ?? Platform.OS === "web";
  const doc = options.doc !== undefined ? options.doc : defaultDocument();
  if (!isWeb || !doc) return () => {};

  const hasPointerEvent = options.hasPointerEvent ?? "PointerEvent" in globalThis;
  const pointerEventName = hasPointerEvent ? "pointerdown" : "mousedown";

  const onPointerDown: WebEventListener = (event) => {
    const nodes = options.getContainedNodes().filter(hasContains);
    if (nodes.length === 0) return;
    if (nodes.some((node) => node.contains(event.target))) return;
    options.onDismiss();
  };

  const onKeyDown: WebEventListener = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault?.();
    options.onDismiss();
  };

  doc.addEventListener(pointerEventName, onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, false);

  return () => {
    doc.removeEventListener(pointerEventName, onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, false);
  };
}
