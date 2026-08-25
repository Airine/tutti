import type { EnterpriseDesktopComposition } from "../../src/main/enterprise/entrypoint.ts";

// Compile/package fixture only. Real enterprise products inject their private,
// synchronous composition module at build time and never ship this source.
export function createEnterpriseDesktopComposition(): EnterpriseDesktopComposition {
  throw new Error("Enterprise product fixture has no private runtime peers.");
}
