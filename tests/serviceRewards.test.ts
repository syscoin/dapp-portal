import { decodeFunctionData, type Address } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, proxyRefs, ref } from "vue";

import usePromise from "../composables/usePromise";
import useEarnTransactions from "../composables/zksys/useEarnTransactions";
import { ZKSYS_ISSUER_ABI } from "../data/abis/zksysEarnAbi";
import { serviceClaimRequest, serviceRewards } from "../utils/serviceRewards";
import { zkSysFormatShare } from "../utils/zksysEarn";

const mocks = vi.hoisted(() => ({ send: vi.fn(), client: vi.fn() }));
vi.mock("viem", async (original) => ({
  ...(await original<typeof import("viem")>()),
  createPublicClient: mocks.client,
}));
vi.mock("~/data/wagmi", () => ({ wagmiConfig: {} }));
vi.mock("@wagmi/core", () => ({ sendTransaction: mocks.send }));
vi.mock("../composables/useSentryLogger", () => ({ useSentryLogger: () => ({ captureException: vi.fn() }) }));

const member = "0x000000000000000000000000000000000000bEEF";
const issuer = "0x0000000000000000000000000000000000000021";
const source = "0x0000000000000000000000000000000000000022";
const network = ref({ id: 57001, key: "syscoin-tanenbaum-zksys", rpcUrl: "https://example.invalid" });
type Read = { functionName: string; blockNumber?: bigint; args?: [Address, bigint]; address: Address };

function fixture(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    serviceStartPeriodPlusOne: 1n,
    nextServicePeriod: 13n,
    serviceLaunchAborted: false,
    serviceSource: source,
    isRoundFinalized: false,
    currentRewardWeight: 100000n,
    currentRewardDenominator: 235000n,
    weightComponents: { stakeWeight: 0n, sentryNodeWeight: 135000n },
    pendingWeightComponents: {},
    ...overrides,
  };
  const readContract = vi.fn(({ functionName, args }: Read) => {
    if (functionName === "pendingServiceRewards") {
      const period = args![1];
      if (period >= 12n) throw new Error("Still in the grace period");
      return Promise.resolve(period === 5n || period === 11n ? 41n : 0n);
    }
    const result = values[functionName];
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result ?? 0n);
  });
  const client = {
    getBlockNumber: () => Promise.resolve(101n),
    readContract,
    estimateGas: () => Promise.resolve(82000n),
    getGasPrice: () => Promise.resolve(101n),
    getBlock: () => Promise.resolve({ baseFeePerGas: 100n }),
    waitForTransactionReceipt: () => Promise.resolve({ status: "success" }),
  };
  mocks.client.mockReturnValue(client);
  return client as typeof client & Parameters<typeof serviceRewards>[0];
}

beforeEach(() => {
  vi.stubGlobal("ref", ref);
  vi.stubGlobal("computed", computed);
  vi.stubGlobal("usePromise", usePromise);
  vi.stubGlobal("storeToRefs", (store: unknown) => store);
  vi.stubGlobal("formatError", (e: Error) => e);
  vi.stubGlobal("useNetworkStore", () => ({ selectedNetwork: network }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Earn rewards", () => {
  it.each([
    { serviceStartPeriodPlusOne: 0n },
    { serviceLaunchAborted: true },
    { nextServicePeriod: 0n },
    { nextServicePeriod: 1n },
  ])("offers no service claim without a finalized checkpoint %o", async (overrides) => {
    const client = fixture(overrides);
    expect(await serviceRewards(client, issuer, member)).toBeUndefined();
    expect(client.readContract.mock.calls.some(([q]) => q.functionName === "pendingServiceRewards")).toBe(false);
  });

  it("pages at a single block, omitting unearned and previously collected amounts", async () => {
    const client = fixture();
    const page = (await serviceRewards(client, issuer, member))!;
    expect(page).toMatchObject({ from: 4n, to: 12n, older: 4n, amount: 82n, periods: [5n, 11n] });
    const earlier = (await serviceRewards(client, issuer, member, page.older))!;
    expect(earlier).toMatchObject({ from: 0n, to: 4n, newer: 12n, amount: 0n, periods: [] });
    expect(client.readContract.mock.calls.every(([q]) => q.blockNumber === 101n)).toBe(true);
    expect(() => serviceClaimRequest(earlier, member, issuer)).toThrow();
    expect(() => serviceClaimRequest(page, source, issuer)).toThrow();
    expect(() => serviceClaimRequest(page, member, source)).toThrow();
    expect(() => serviceClaimRequest({ ...page, periods: [5n, 5n] }, member, issuer)).toThrow();
  });

  async function positionStore() {
    vi.useFakeTimers();
    vi.stubGlobal("defineStore", (_name: string, setup: () => object) => () => proxyRefs(setup()));
    vi.stubGlobal("useOnboardStore", () => ({ account: ref({ address: member }), subscribeOnAccountChange: vi.fn() }));
    const { useZkSysEarnStore } = await import("../store/zksys/earn");
    return useZkSysEarnStore();
  }

  it("keeps stake, balances and base rewards available when service activation is missed", async () => {
    const missed = new Error("ServiceNotActivated()");
    fixture({
      stakeOf: 10n ** 18n,
      totalStaked: 2n * 10n ** 18n,
      balanceOf: 55n,
      pendingRewards: 12n,
      currentRewardWeight: missed,
      currentRewardDenominator: missed,
    });
    const store = await positionStore();
    await store.requestUserPosition();
    await store.requestNetworkStats();
    expect(store.userPosition).toMatchObject({
      stake: 10n ** 18n,
      tokenBalance: 55n,
      pendingRewards: 12n,
      activeWeight: undefined,
      rewardDenominator: undefined,
    });
    expect(store.networkStats).toMatchObject({ totalStaked: 2n * 10n ** 18n, totalWeight: undefined });
    expect(store.userPositionError).toBeUndefined();
    expect(store.networkStatsError).toBeUndefined();
  });

  it("still reports a failed stake read", async () => {
    fixture({ stakeOf: new Error("Stake unavailable") });
    const store = await positionStore();
    await expect(store.requestUserPosition()).rejects.toThrow("Stake unavailable");
    expect(store.userPosition).toBeUndefined();
  });

  it("reads active shares from the issuer without modifying registered weight", async () => {
    for (const [weight, share] of [
      [100000n, "42.55%"],
      [135000n, "57.45%"],
    ] as const) {
      const client = fixture({ currentRewardWeight: weight });
      const store = await positionStore();
      const position = (await store.requestUserPosition())!;
      expect(zkSysFormatShare(position.activeWeight!, position.rewardDenominator!)).toBe(share);
      expect(position.activeSentryNodeWeight).toBe(135000n);
      const requests = client.readContract.mock.calls.map(([q]) => q);
      expect(requests.every((q) => q.blockNumber === 101n)).toBe(true);
      expect(requests.filter((q) => q.functionName.startsWith("currentReward")).map((q) => q.address)).toEqual([
        store.earnContracts!.issuer,
        store.earnContracts!.issuer,
      ]);
      expect((await store.requestNetworkStats())?.totalWeight).toBe(235000n);
    }
  });

  it("keeps the original claim separate and sends a single service request for the selected account", async () => {
    const client = fixture();
    const page = (await serviceRewards(client, issuer, member))!;
    vi.stubGlobal("useNetworkStore", () => ({ selectedNetwork: ref({ id: 5757, key: "synthetic-5757" }) }));
    const account: { address: Address } = { address: member };
    mocks.send.mockResolvedValue("0x" + "f".repeat(64));
    vi.stubGlobal("useOnboardStore", () => ({ account }));
    vi.stubGlobal("useZkSysEarnStore", () => ({
      earnContracts: { issuer },
      getEarnPublicClient: () => client,
      refresh: async () => {},
    }));
    const api = useEarnTransactions();
    await api.commitClaim(member);
    await Promise.all([api.commitServiceClaim(page), api.commitServiceClaim(page)]);
    expect(mocks.send.mock.calls.map(([, tx]) => decodeFunctionData({ abi: ZKSYS_ISSUER_ABI, data: tx.data }))).toEqual(
      [
        { functionName: "claim", args: [member] },
        { functionName: "claimServiceRewards", args: [[5n, 11n], member] },
      ]
    );
    expect(
      mocks.send.mock.calls.every(
        ([, tx]) => tx.chainId === 5757 && tx.account === member && tx.to === issuer && tx.value === 0n
      )
    ).toBe(true);
    const changed = api.commitServiceClaim(page);
    account.address = source;
    await changed;
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });
});
