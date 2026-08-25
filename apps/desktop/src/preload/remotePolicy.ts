import {
  parseRemoteDesktopCapabilitiesArgument,
  parseRemoteDesktopWatermarkArgument,
  remoteDesktopRuntimeArgument,
  type RemoteDesktopCapability
} from "../shared/contracts/runtime.ts";

interface RemoteMainWorldExecutor {
  executeInMainWorld(input: {
    args?: unknown[];
    func: (...args: never[]) => unknown;
  }): unknown;
}

export function isRemotePreloadRuntime(
  argv: readonly string[] = process.argv
): boolean {
  return (
    argv.filter((value) => value === remoteDesktopRuntimeArgument).length === 1
  );
}

export function resolveRemotePreloadCapabilities(
  argv: readonly string[] = process.argv
): RemoteDesktopCapability[] {
  return parseRemoteDesktopCapabilitiesArgument(argv);
}

export function resolveRemotePreloadWatermark(
  argv: readonly string[] = process.argv
): string {
  return parseRemoteDesktopWatermarkArgument(argv);
}

export function installRemotePreloadWatermark(
  watermarkText: string,
  documentTarget: Document = document
): void {
  const text = watermarkText.trim();
  if (!text || documentTarget.getElementById("tutti-remote-watermark")) {
    return;
  }
  const watermark = documentTarget.createElement("div");
  watermark.id = "tutti-remote-watermark";
  watermark.setAttribute("aria-hidden", "true");
  watermark.textContent = text;
  Object.assign(watermark.style, {
    color: "rgba(80, 80, 80, 0.16)",
    fontFamily: "system-ui, sans-serif",
    fontSize: "13px",
    inset: "0",
    letterSpacing: "0.08em",
    lineHeight: "180px",
    overflow: "hidden",
    pointerEvents: "none",
    position: "fixed",
    textAlign: "center",
    textShadow:
      "260px 120px currentColor, -260px 240px currentColor, 0 360px currentColor",
    transform: "rotate(-20deg) scale(1.35)",
    transformOrigin: "center",
    userSelect: "none",
    whiteSpace: "nowrap",
    zIndex: "2147483647"
  });
  let observedRoot: Element | null = null;
  let rootObserver: MutationObserver | null = null;
  const append = (): void => {
    const root = documentTarget.documentElement;
    if (root && !watermark.isConnected) {
      root.append(watermark);
    }
    if (root && rootObserver && observedRoot !== root) {
      rootObserver.disconnect();
      observedRoot = root;
      rootObserver.observe(root, { childList: true });
    }
  };
  const MutationObserverConstructor =
    documentTarget.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof MutationObserverConstructor === "function") {
    rootObserver = new MutationObserverConstructor(append);
    const documentObserver = new MutationObserverConstructor(append);
    documentObserver.observe(documentTarget, { childList: true });
  }
  append();
  // A sandboxed preload runs before the initial document element exists, and
  // renderer boot may replace that element. Attach (or re-attach) the
  // non-interactive overlay after DOM construction, and keep isolated-world
  // observers on the document/root so later replacement or removal cannot
  // accidentally leave the window unmarked.
  documentTarget.addEventListener("DOMContentLoaded", append, { once: true });
}

export function installRemotePreloadInteractionPolicy(
  documentTarget: Document = document
): void {
  const block = (event: Event): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  for (const eventName of [
    "contextmenu",
    "copy",
    "cut",
    "dragover",
    "dragstart",
    "drop",
    "paste"
  ]) {
    documentTarget.addEventListener(eventName, block, true);
  }

  documentTarget.addEventListener(
    "click",
    (event) => {
      const inputConstructor =
        documentTarget.defaultView?.HTMLInputElement ??
        globalThis.HTMLInputElement;
      const labelConstructor =
        documentTarget.defaultView?.HTMLLabelElement ??
        globalThis.HTMLLabelElement;
      const path =
        typeof event.composedPath === "function"
          ? event.composedPath()
          : [event.target];
      if (
        path.some((target) => {
          if (
            inputConstructor &&
            target instanceof inputConstructor &&
            target.type.toLowerCase() === "file"
          ) {
            return true;
          }
          if (
            !inputConstructor ||
            !labelConstructor ||
            !(target instanceof labelConstructor)
          ) {
            return false;
          }
          if (
            target.control instanceof inputConstructor &&
            target.control.type.toLowerCase() === "file"
          ) {
            return true;
          }
          const nestedInput = target.querySelector('input[type="file" i]');
          return nestedInput instanceof inputConstructor;
        })
      ) {
        block(event);
      }
    },
    true
  );

  documentTarget.addEventListener(
    "keydown",
    (event) => {
      const inputConstructor =
        documentTarget.defaultView?.HTMLInputElement ??
        globalThis.HTMLInputElement;
      const path =
        typeof event.composedPath === "function"
          ? event.composedPath()
          : [event.target];
      if (
        inputConstructor &&
        [" ", "Enter"].includes(event.key) &&
        path.some(
          (target) =>
            target instanceof inputConstructor &&
            target.type.trim().toLowerCase() === "file"
        )
      ) {
        block(event);
      }
    },
    true
  );
}

export function installRemoteMainWorldInteractionPolicy(
  executor: RemoteMainWorldExecutor
): void {
  executor.executeInMainWorld({
    func: applyRemoteMainWorldInteractionPolicy
  });
}

// Electron serializes this function before running it in the renderer's main
// world. Keep it self-contained: it cannot depend on module scope.
export function applyRemoteMainWorldInteractionPolicy(): void {
  const denied = (): Promise<never> =>
    Promise.reject(new DOMException("", "NotAllowedError"));
  const deniedSync = (): never => {
    throw new DOMException("", "NotAllowedError");
  };
  const clipboard = Object.freeze({
    read: denied,
    readText: denied,
    write: denied,
    writeText: denied
  });

  try {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: false,
      enumerable: true,
      get: () => clipboard
    });
  } catch {
    const current = globalThis.navigator.clipboard;
    if (current) {
      for (const method of [
        "read",
        "readText",
        "write",
        "writeText"
      ] as const) {
        try {
          Object.defineProperty(current, method, {
            configurable: false,
            value: denied,
            writable: false
          });
        } catch {
          // The main-process permission handler remains the final fail-closed
          // boundary when Chromium exposes a non-configurable implementation.
        }
      }
    }
  }

  if (typeof globalThis.document.execCommand === "function") {
    const originalExecCommand = globalThis.document.execCommand.bind(
      globalThis.document
    );
    Object.defineProperty(globalThis.document, "execCommand", {
      configurable: false,
      value(commandId: string, ...args: unknown[]) {
        if (["copy", "cut", "paste"].includes(commandId.trim().toLowerCase())) {
          return false;
        }
        return Reflect.apply(originalExecCommand, globalThis.document, [
          commandId,
          ...args
        ]);
      },
      writable: false
    });
  }

  Object.defineProperty(globalThis, "print", {
    configurable: false,
    value: () => undefined,
    writable: false
  });

  for (const pickerName of [
    "showDirectoryPicker",
    "showOpenFilePicker",
    "showSaveFilePicker"
  ]) {
    Object.defineProperty(globalThis, pickerName, {
      configurable: false,
      value: denied,
      writable: false
    });
  }

  const inputPrototype = globalThis.HTMLInputElement?.prototype;
  if (inputPrototype) {
    const originalShowPicker = inputPrototype.showPicker;
    Object.defineProperty(inputPrototype, "showPicker", {
      configurable: false,
      value(this: HTMLInputElement) {
        if (this.type.trim().toLowerCase() === "file") {
          return deniedSync();
        }
        if (typeof originalShowPicker === "function") {
          return Reflect.apply(originalShowPicker, this, []);
        }
        return undefined;
      },
      writable: false
    });
  }

  const htmlElementPrototype = globalThis.HTMLElement?.prototype;
  const inputConstructor = globalThis.HTMLInputElement;
  if (htmlElementPrototype && inputConstructor) {
    const originalClick = htmlElementPrototype.click;
    Object.defineProperty(htmlElementPrototype, "click", {
      configurable: false,
      value(this: HTMLElement) {
        if (
          this instanceof inputConstructor &&
          this.type.trim().toLowerCase() === "file"
        ) {
          return deniedSync();
        }
        if (typeof originalClick === "function") {
          return Reflect.apply(originalClick, this, []);
        }
        return undefined;
      },
      writable: false
    });
  }

  const elementPrototype = globalThis.Element?.prototype;
  if (elementPrototype && typeof elementPrototype.attachShadow === "function") {
    const originalAttachShadow = elementPrototype.attachShadow;
    Object.defineProperty(elementPrototype, "attachShadow", {
      configurable: false,
      value(this: Element, init: ShadowRootInit) {
        if (init?.mode === "closed") {
          return deniedSync();
        }
        return Reflect.apply(originalAttachShadow, this, [init]);
      },
      writable: false
    });
  }

  const labelPrototype = globalThis.HTMLLabelElement?.prototype;
  if (labelPrototype) {
    const originalClick = labelPrototype.click;
    const controlGetter = Object.getOwnPropertyDescriptor(
      labelPrototype,
      "control"
    )?.get;
    const querySelector = elementPrototype?.querySelector;
    Object.defineProperty(labelPrototype, "click", {
      configurable: false,
      value(this: HTMLLabelElement) {
        const control =
          typeof controlGetter === "function"
            ? Reflect.apply(controlGetter, this, [])
            : this.control;
        const nestedInput =
          typeof querySelector === "function"
            ? Reflect.apply(querySelector, this, ['input[type="file" i]'])
            : this.querySelector('input[type="file" i]');
        if (
          (control instanceof globalThis.HTMLInputElement &&
            control.type.trim().toLowerCase() === "file") ||
          nestedInput instanceof globalThis.HTMLInputElement
        ) {
          return deniedSync();
        }
        if (typeof originalClick === "function") {
          return Reflect.apply(originalClick, this, []);
        }
        return undefined;
      },
      writable: false
    });
  }

  const deniedNetworkConstructor = function (): never {
    return deniedSync();
  };
  for (const constructorName of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "WebTransport"
  ]) {
    try {
      Object.defineProperty(globalThis, constructorName, {
        configurable: false,
        value: deniedNetworkConstructor,
        writable: false
      });
    } catch {
      // The session WebRTC policy and main-process CSP remain the final
      // fail-closed boundary if Chromium exposes a non-configurable alias.
    }
  }
}
