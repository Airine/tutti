import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRemoteMainWorldInteractionPolicy,
  installRemotePreloadInteractionPolicy,
  installRemotePreloadWatermark,
  isRemotePreloadRuntime,
  resolveRemotePreloadCapabilities,
  resolveRemotePreloadWatermark
} from "./remotePolicy.ts";

test("remote isolated-world policy blocks export events and file input activation", () => {
  const listeners = new Map<string, EventListener>();
  const documentTarget = {
    addEventListener(name: string, listener: EventListener) {
      listeners.set(name, listener);
    }
  } as unknown as Document;
  const inputDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLInputElement"
  );
  const labelDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLLabelElement"
  );
  class TestHTMLInputElement {
    readonly type: string;

    constructor(type: string) {
      this.type = type;
    }
  }
  Object.defineProperty(globalThis, "HTMLInputElement", {
    configurable: true,
    value: TestHTMLInputElement
  });
  class TestHTMLLabelElement {
    readonly control: TestHTMLInputElement | null;
    readonly nested: TestHTMLInputElement | null;

    constructor(
      control: TestHTMLInputElement | null,
      nested: TestHTMLInputElement | null = null
    ) {
      this.control = control;
      this.nested = nested;
    }

    querySelector(): TestHTMLInputElement | null {
      return this.nested;
    }
  }
  Object.defineProperty(globalThis, "HTMLLabelElement", {
    configurable: true,
    value: TestHTMLLabelElement
  });

  try {
    installRemotePreloadInteractionPolicy(documentTarget);
    for (const eventName of [
      "contextmenu",
      "copy",
      "cut",
      "dragover",
      "dragstart",
      "drop",
      "paste"
    ]) {
      const calls: string[] = [];
      listeners.get(eventName)?.({
        preventDefault: () => calls.push("preventDefault"),
        stopImmediatePropagation: () => calls.push("stopImmediatePropagation")
      } as unknown as Event);
      assert.deepEqual(calls, ["preventDefault", "stopImmediatePropagation"]);
    }

    const blockedClickCalls: string[] = [];
    listeners.get("click")?.({
      preventDefault: () => blockedClickCalls.push("preventDefault"),
      stopImmediatePropagation: () =>
        blockedClickCalls.push("stopImmediatePropagation"),
      target: new TestHTMLInputElement("file")
    } as unknown as Event);
    assert.deepEqual(blockedClickCalls, [
      "preventDefault",
      "stopImmediatePropagation"
    ]);

    const allowedClickCalls: string[] = [];
    listeners.get("click")?.({
      preventDefault: () => allowedClickCalls.push("preventDefault"),
      stopImmediatePropagation: () =>
        allowedClickCalls.push("stopImmediatePropagation"),
      target: new TestHTMLInputElement("text")
    } as unknown as Event);
    assert.deepEqual(allowedClickCalls, []);

    const shadowClickCalls: string[] = [];
    const shadowFileInput = new TestHTMLInputElement("file");
    listeners.get("click")?.({
      composedPath: () => [{}, shadowFileInput],
      preventDefault: () => shadowClickCalls.push("preventDefault"),
      stopImmediatePropagation: () =>
        shadowClickCalls.push("stopImmediatePropagation"),
      target: {}
    } as unknown as Event);
    assert.deepEqual(shadowClickCalls, [
      "preventDefault",
      "stopImmediatePropagation"
    ]);

    for (const key of [" ", "Enter"]) {
      const keyCalls: string[] = [];
      listeners.get("keydown")?.({
        key,
        preventDefault: () => keyCalls.push("preventDefault"),
        stopImmediatePropagation: () =>
          keyCalls.push("stopImmediatePropagation"),
        target: new TestHTMLInputElement("file")
      } as unknown as KeyboardEvent);
      assert.deepEqual(keyCalls, [
        "preventDefault",
        "stopImmediatePropagation"
      ]);
    }

    for (const { key, type } of [
      { key: "a", type: "file" },
      { key: "Enter", type: "text" }
    ]) {
      const keyCalls: string[] = [];
      listeners.get("keydown")?.({
        key,
        preventDefault: () => keyCalls.push("preventDefault"),
        stopImmediatePropagation: () =>
          keyCalls.push("stopImmediatePropagation"),
        target: new TestHTMLInputElement(type)
      } as unknown as KeyboardEvent);
      assert.deepEqual(keyCalls, []);
    }

    for (const label of [
      new TestHTMLLabelElement(new TestHTMLInputElement("file")),
      new TestHTMLLabelElement(null, new TestHTMLInputElement("file"))
    ]) {
      const labelClickCalls: string[] = [];
      listeners.get("click")?.({
        composedPath: () => [label],
        preventDefault: () => labelClickCalls.push("preventDefault"),
        stopImmediatePropagation: () =>
          labelClickCalls.push("stopImmediatePropagation"),
        target: label
      } as unknown as Event);
      assert.deepEqual(labelClickCalls, [
        "preventDefault",
        "stopImmediatePropagation"
      ]);
    }
  } finally {
    if (inputDescriptor) {
      Object.defineProperty(globalThis, "HTMLInputElement", inputDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "HTMLInputElement");
    }
    if (labelDescriptor) {
      Object.defineProperty(globalThis, "HTMLLabelElement", labelDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "HTMLLabelElement");
    }
  }
});

test("remote preload runtime requires the explicit additional argument", () => {
  assert.equal(isRemotePreloadRuntime(["electron", "app"]), false);
  assert.equal(
    isRemotePreloadRuntime(["electron", "app", "--tutti-runtime-mode=remote"]),
    true
  );
  assert.equal(
    isRemotePreloadRuntime([
      "electron",
      "--tutti-runtime-mode=remote",
      "--tutti-runtime-mode=remote"
    ]),
    false,
    "duplicate runtime authority fails closed"
  );
});

test("remote preload parses only typed capabilities and an encoded watermark", () => {
  const argv = [
    "electron",
    "app",
    "--tutti-runtime-mode=remote",
    "--tutti-remote-capabilities=agent,terminal,agent",
    "--tutti-remote-watermark=intern%40example.test%20%C2%B7%20assignment-1"
  ];
  assert.deepEqual(resolveRemotePreloadCapabilities(argv), [
    "agent",
    "terminal"
  ]);
  assert.equal(
    resolveRemotePreloadWatermark(argv),
    "intern@example.test · assignment-1"
  );
  assert.deepEqual(
    resolveRemotePreloadCapabilities([
      "--tutti-remote-capabilities=agent,unknown"
    ]),
    [],
    "unknown argv capabilities fail closed"
  );
  assert.deepEqual(
    resolveRemotePreloadCapabilities([
      "--tutti-remote-capabilities=agent",
      "--tutti-remote-capabilities=agent,terminal"
    ]),
    [],
    "duplicate capability authority fails closed"
  );
  assert.equal(
    resolveRemotePreloadWatermark([
      "--tutti-remote-watermark=trusted",
      "--tutti-remote-watermark=forged"
    ]),
    "",
    "duplicate watermark authority fails closed"
  );
});

test("remote watermark waits for the sandboxed preload document root", () => {
  const listeners = new Map<string, EventListener>();
  const watermark = {
    id: "",
    isConnected: false,
    setAttribute() {},
    style: {},
    textContent: ""
  };
  let appended: typeof watermark | null = null;
  let documentElement: { append(node: typeof watermark): void } | null = null;
  const documentTarget = {
    addEventListener(name: string, listener: EventListener) {
      listeners.set(name, listener);
    },
    createElement() {
      return watermark;
    },
    get documentElement() {
      return documentElement;
    },
    getElementById() {
      return null;
    }
  } as unknown as Document;

  assert.doesNotThrow(() =>
    installRemotePreloadWatermark("smoke assignment", documentTarget)
  );
  assert.equal(appended, null);

  documentElement = {
    append(node) {
      node.isConnected = true;
      appended = node;
    }
  };
  listeners.get("DOMContentLoaded")?.(new Event("DOMContentLoaded"));
  assert.equal(appended, watermark);
  assert.equal(watermark.textContent, "smoke assignment");
});

test("remote main-world policy blocks clipboard, printing, and local file pickers", async () => {
  const calls: string[] = [];
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator"
  );
  const documentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document"
  );
  const elementDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "Element"
  );
  const htmlElementDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLElement"
  );
  const labelDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLLabelElement"
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        readText: async () => "local clipboard",
        writeText: async () => {
          calls.push("clipboard.writeText");
        }
      }
    }
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      execCommand(command: string) {
        calls.push(`execCommand:${command}`);
        return true;
      }
    }
  });
  Object.defineProperty(globalThis, "print", {
    configurable: true,
    value: () => calls.push("print")
  });
  Object.defineProperty(globalThis, "showOpenFilePicker", {
    configurable: true,
    value: async () => calls.push("showOpenFilePicker")
  });
  class TestHTMLElement {
    click(): void {
      calls.push("click:element");
    }
  }
  class TestHTMLInputElement extends TestHTMLElement {
    readonly type: string;

    constructor(type: string) {
      super();
      this.type = type;
    }

    showPicker(): void {
      calls.push(`showPicker:${this.type}`);
    }
  }
  Object.defineProperty(globalThis, "HTMLInputElement", {
    configurable: true,
    value: TestHTMLInputElement
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: TestHTMLElement
  });
  class TestHTMLLabelElement extends TestHTMLElement {
    readonly control: TestHTMLInputElement | null;
    readonly nested: TestHTMLInputElement | null;

    constructor(
      control: TestHTMLInputElement | null,
      nested: TestHTMLInputElement | null = null
    ) {
      super();
      this.control = control;
      this.nested = nested;
    }

    querySelector(): TestHTMLInputElement | null {
      return this.nested;
    }
  }
  Object.defineProperty(globalThis, "HTMLLabelElement", {
    configurable: true,
    value: TestHTMLLabelElement
  });
  class TestElement {
    attachShadow(init: ShadowRootInit): ShadowRootInit {
      calls.push(`attachShadow:${init.mode}`);
      return init;
    }
  }
  Object.defineProperty(globalThis, "Element", {
    configurable: true,
    value: TestElement
  });

  try {
    applyRemoteMainWorldInteractionPolicy();
    await assert.rejects(globalThis.navigator.clipboard.readText(), {
      name: "NotAllowedError"
    });
    await assert.rejects(globalThis.navigator.clipboard.writeText("blocked"), {
      name: "NotAllowedError"
    });
    assert.equal(globalThis.document.execCommand("copy"), false);
    assert.equal(globalThis.document.execCommand("bold"), true);
    assert.equal(globalThis.print(), undefined);
    await assert.rejects(
      Reflect.apply(
        Reflect.get(globalThis, "showOpenFilePicker") as () => Promise<never>,
        globalThis,
        []
      ),
      { name: "NotAllowedError" }
    );
    const FileInput = Reflect.get(globalThis, "HTMLInputElement") as new (
      type: string
    ) => TestHTMLInputElement;
    assert.throws(() => new FileInput("file").showPicker(), {
      name: "NotAllowedError"
    });
    assert.throws(() => new FileInput("file").click(), {
      name: "NotAllowedError"
    });
    const Label = Reflect.get(
      globalThis,
      "HTMLLabelElement"
    ) as unknown as new (
      control: TestHTMLInputElement | null,
      nested?: TestHTMLInputElement | null
    ) => TestHTMLLabelElement;
    assert.throws(() => new Label(new FileInput("file")).click(), {
      name: "NotAllowedError"
    });
    assert.throws(() => new Label(null, new FileInput("file")).click(), {
      name: "NotAllowedError"
    });
    new Label(new FileInput("text")).click();
    new FileInput("text").showPicker();
    new FileInput("text").click();
    const ElementConstructor = Reflect.get(
      globalThis,
      "Element"
    ) as new () => TestElement;
    assert.throws(
      () => new ElementConstructor().attachShadow({ mode: "closed" }),
      { name: "NotAllowedError" }
    );
    new ElementConstructor().attachShadow({ mode: "open" });
    for (const constructorName of [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "WebTransport"
    ]) {
      const Constructor = Reflect.get(
        globalThis,
        constructorName
      ) as new () => unknown;
      assert.throws(() => new Constructor(), { name: "NotAllowedError" });
    }
    assert.deepEqual(calls, [
      "execCommand:bold",
      "click:element",
      "showPicker:text",
      "click:element",
      "attachShadow:open"
    ]);
  } finally {
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
    if (documentDescriptor) {
      Object.defineProperty(globalThis, "document", documentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "document");
    }
    if (elementDescriptor) {
      Object.defineProperty(globalThis, "Element", elementDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "Element");
    }
    if (htmlElementDescriptor) {
      Object.defineProperty(globalThis, "HTMLElement", htmlElementDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "HTMLElement");
    }
    if (labelDescriptor) {
      Object.defineProperty(globalThis, "HTMLLabelElement", labelDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "HTMLLabelElement");
    }
  }
});
