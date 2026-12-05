import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, effectScope, onScopeDispose, ref, watch } from "vue";

import usePromise from "../composables/usePromise";
import useSentrySeniority from "../composables/zksys/useSentrySeniority";

vi.mock("../composables/useSentryLogger", () => ({ useSentryLogger: () => ({ captureException: vi.fn() }) }));

const network = ref({ key: "A" });
const readBridge = vi.fn();
const readRate = vi.fn();
let scope: ReturnType<typeof effectScope>;

beforeEach(() => {
  scope = effectScope();
  network.value = { key: "A" };
  vi.useFakeTimers();
  vi.stubGlobal("ref", ref);
  vi.stubGlobal("watch", watch);
  vi.stubGlobal("onScopeDispose", onScopeDispose);
  vi.stubGlobal("computed", computed);
  vi.stubGlobal("formatError", (e: Error) => e);
  vi.stubGlobal("usePromise", usePromise);
  vi.stubGlobal("storeToRefs", (store: unknown) => store);
  vi.stubGlobal("useNetworkStore", () => ({ selectedNetwork: network }));
  vi.stubGlobal("useZkSysEarnStore", () => ({
    get earnContracts() {
      return { membershipRegistry: `registry-${network.value.key}` };
    },
    getEarnPublicClient: () => ({ readContract: readBridge }),
  }));
  vi.stubGlobal("useOnboardStore", () => ({ getPublicClient: () => ({ readContract: readRate }) }));
  readBridge.mockReset().mockImplementation(async ({ address }) => `bridge-${address}`);
  readRate.mockReset();
});

afterEach(() => {
  scope.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Sentry seniority on Earn", () => {
  it("reads both live tiers from the registry's L1 bridge and caches routine dashboard refreshes", async () => {
    readRate.mockResolvedValueOnce(3500).mockResolvedValueOnce(10000);
    const status = scope.run(useSentrySeniority)!;
    await status.refresh();
    expect(status.label.value).toBe("Tier 1 +35% · Tier 2 +100%");
    expect(readBridge).toHaveBeenCalledWith(
      expect.objectContaining({ address: "registry-A", functionName: "l1RegistryBridge" })
    );
    expect(readRate.mock.calls.map(([{ address, functionName }]) => [address, functionName])).toEqual([
      ["bridge-registry-A", "seniorityLevel1Bps"],
      ["bridge-registry-A", "seniorityLevel2Bps"],
    ]);
    await status.refresh();
    expect(readBridge).toHaveBeenCalledTimes(1);
    expect(readRate).toHaveBeenCalledTimes(2);
    readRate.mockResolvedValue(0);
    await status.refresh(true);
    expect(status.label.value).toBe("Off");
  });

  it("distinguishes a missing tier from confirmed zero rates and retries a failed read", async () => {
    readRate.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error("RPC unavailable"));
    const status = scope.run(useSentrySeniority)!;
    await status.refresh();
    expect(status.label.value).toBe("Unavailable");
    readRate.mockResolvedValueOnce(0).mockResolvedValueOnce(125);
    await status.refresh();
    expect(status.label.value).toBe("Tier 1 +0% · Tier 2 +1.25%");
  });

  it("drops the previous network's rates and ignores its in-flight response", async () => {
    readRate.mockResolvedValueOnce(3500).mockResolvedValueOnce(10000);
    const status = scope.run(useSentrySeniority)!;
    await status.refresh();
    let resolveOldBridge!: (bridge: string) => void;
    readBridge.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveOldBridge = resolve;
      })
    );
    const old = status.refresh(true);
    network.value = { key: "B" };
    expect(status.label.value).toBe("…");
    readRate.mockImplementation(async ({ address }) => (address === "bridge-registry-B" ? 0 : 500));
    await status.refresh();
    expect(status.label.value).toBe("Off");
    resolveOldBridge("bridge-registry-A");
    await old;
    expect(status.label.value).toBe("Off");
  });
});
