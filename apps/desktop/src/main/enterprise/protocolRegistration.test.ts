import assert from "node:assert/strict";
import test from "node:test";
import { registerEnterpriseDesktopProtocolClient } from "./protocolRegistration.ts";

test("enterprise desktop requires packaged custom protocol registration", () => {
  const schemes: string[] = [];

  registerEnterpriseDesktopProtocolClient({
    callbackProtocolScheme: "tutti-enterprise",
    isProtocolClientRegistered() {
      return false;
    },
    isPackaged: true,
    registerProtocolClient(scheme) {
      schemes.push(scheme);
      return true;
    }
  });

  assert.deepEqual(schemes, ["tutti-enterprise"]);
});

test("enterprise desktop fails closed when custom protocol registration fails", () => {
  assert.throws(
    () =>
      registerEnterpriseDesktopProtocolClient({
        callbackProtocolScheme: "tutti-enterprise",
        isProtocolClientRegistered() {
          return false;
        },
        isPackaged: true,
        registerProtocolClient() {
          return false;
        }
      }),
    /could not register its required OIDC callback protocol/u
  );
});

test("enterprise desktop accepts an already registered protocol client", () => {
  registerEnterpriseDesktopProtocolClient({
    callbackProtocolScheme: "tutti-enterprise",
    isProtocolClientRegistered(scheme) {
      return scheme === "tutti-enterprise";
    },
    isPackaged: true,
    registerProtocolClient() {
      return false;
    }
  });
});

test("enterprise desktop skips registration for development and HTTPS callbacks", () => {
  let calls = 0;
  for (const input of [
    { callbackProtocolScheme: "tutti-enterprise", isPackaged: false },
    { callbackProtocolScheme: null, isPackaged: true }
  ] as const) {
    registerEnterpriseDesktopProtocolClient({
      ...input,
      isProtocolClientRegistered() {
        calls += 1;
        return true;
      },
      registerProtocolClient() {
        calls += 1;
        return true;
      }
    });
  }
  assert.equal(calls, 0);
});
