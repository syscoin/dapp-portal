import { decodeFunctionData, padHex, zeroAddress, type Address } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, proxyRefs, ref } from "vue";

import usePromise from "../composables/usePromise";
import useEarnTransactions from "../composables/zksys/useEarnTransactions";
import { ZKSYS_GAS_TANK_ABI, ZKSYS_ISSUER_ABI, ZKSYS_TOKEN_ABI } from "../data/abis/zksysEarnAbi";
import { rewardWeights, serviceClaimRequest, serviceRewards } from "../utils/serviceRewards";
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
const chainId = 57057;
const issuer = "0xe9b333f491325bc388e049e199d4b2e325893c36";
const implementation = padHex("0x2051af67217ec221c46dab28143b10b47c2e94c5");
const source = "0x0000000000000000000000000000000000000022";
const network = ref({ id: chainId, key: "syscoin-tanenbaum-zksys", rpcUrl: "https://example.invalid" });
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
    getChainId: vi.fn(() => Promise.resolve<number>(chainId)),
    getStorageAt: vi.fn(() => Promise.resolve(implementation)),
    readContract,
    simulateContract: vi.fn(() => Promise.resolve({ result: 0n })),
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
  vi.stubGlobal("useZkSyncWalletStore", () => ({ isCorrectNetworkSet: true }));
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
    { serviceSource: zeroAddress },
    { nextServicePeriod: 0n },
    { nextServicePeriod: 1n },
  ])("offers no service claim without a finalized checkpoint %o", async (overrides) => {
    const client = fixture(overrides);
    expect(await serviceRewards(client, chainId, issuer, member)).toBeUndefined();
    expect(client.readContract.mock.calls.some(([q]) => q.functionName === "pendingServiceRewards")).toBe(false);
  });

  it.each([
    [new Error("weight unavailable"), 0n, false],
    [0n, 0n, false],
    [1n, 0n, true],
    [1n, 100n, false],
  ] as const)(
    "offers distribution for a schedule gap with weight %s and %s scheduled",
    async (weight, scheduled, expected) => {
      const client = fixture({
        currentPeriod: 1n,
        periodsPerYear: 1n,
        maxSupply: 500n,
        totalScheduledRewards: scheduled,
        serviceStartPeriodPlusOne: 0n,
        currentRewardDenominator: weight,
      });
      const store = await positionStore();
      expect(store.canDistribute).toBe(false);
      await Promise.all([store.requestStaticConfig(), store.requestNetworkStats()]);
      expect(store.canDistribute).toBe(expected);
      const queried = client.readContract.mock.calls.some(([q]) => q.functionName === "serviceStartPeriodPlusOne");
      expect(queried).toBe(weight === 0n);
      expect(client.simulateContract).toHaveBeenCalledTimes(weight instanceof Error ? 1 : 0);
    }
  );

  it("simulates closed periods for the connected account when only the denominator fails", async () => {
    const client = fixture({
      currentPeriod: 1n,
      periodsPerYear: 1n,
      maxSupply: 500n,
      currentRewardDenominator: new Error("ServiceNotActivated()"),
      pendingRewards: 17n,
    });
    client.simulateContract.mockResolvedValue({ result: 100n });
    const account = ref<{ address?: Address }>({ address: member });
    const store = await positionStore(account);
    await Promise.all([store.requestStaticConfig(), store.requestNetworkStats(), store.requestUserPosition()]);
    expect(store.undistributedRewards).toBe(100n);
    expect(store.networkStats?.totalWeight).toBeUndefined();
    expect(store.userPosition).toMatchObject({ pendingRewards: 17n, activeWeight: undefined, serviceAvailable: false });
    expect(store.canDistribute).toBe(true);
    const request = { functionName: "distribute", address: issuer, account: member, blockNumber: 101n };
    expect(client.simulateContract).toHaveBeenCalledWith(expect.objectContaining(request));
    account.value.address = source;
    expect(store.canDistribute).toBe(false);
    account.value.address = member;

    vi.stubGlobal("useOnboardStore", () => ({ account: account.value }));
    vi.stubGlobal("useZkSysEarnStore", () => store);
    const api = useEarnTransactions();
    client.simulateContract.mockResolvedValueOnce({ result: 0n });
    await api.commitDistribute();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(store.canDistribute).toBe(false);

    await store.requestNetworkStats({ force: true });
    client.simulateContract.mockClear();
    client.getStorageAt.mockResolvedValueOnce(padHex(source));
    await api.commitDistribute();
    expect(client.simulateContract).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();

    await store.requestNetworkStats({ force: true });
    client.simulateContract.mockClear();
    mocks.send.mockResolvedValue("0x" + "f".repeat(64));
    await api.commitDistribute();
    expect(client.simulateContract).toHaveBeenCalledWith(expect.objectContaining(request));
    expect(client.simulateContract).toHaveBeenCalledBefore(mocks.send);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const tx = mocks.send.mock.calls[0]?.[1];
    expect(tx).toMatchObject({ account: member, chainId, to: issuer, value: 0n });
    expect(decodeFunctionData({ abi: ZKSYS_ISSUER_ABI, data: tx.data }).functionName).toBe("distribute");
  });

  it("skips simulation without a connected account or closed periods, and rejects a failed simulation", async () => {
    const client = fixture({
      currentPeriod: 1n,
      periodsPerYear: 1n,
      maxSupply: 500n,
      currentRewardDenominator: new Error("weight unavailable"),
    });
    const account = ref<{ address?: Address }>({});
    const store = await positionStore(account);
    await Promise.all([store.requestStaticConfig(), store.requestNetworkStats()]);
    expect(store.canDistribute).toBe(false);
    expect(client.simulateContract).not.toHaveBeenCalled();

    account.value.address = member;
    client.simulateContract.mockRejectedValueOnce(new Error("NoWeight()"));
    await store.requestNetworkStats({ force: true });
    expect(client.simulateContract).toHaveBeenCalledTimes(1);
    expect(store.canDistribute).toBe(false);
    expect(store.networkStats?.currentPeriod).toBe(1n);
    expect(store.networkStatsError).toBeUndefined();

    const current = fixture({
      currentPeriod: 1n,
      lastDistributedPeriod: 1n,
      totalScheduledRewards: 100n,
      periodsPerYear: 1n,
      maxSupply: 500n,
      currentRewardDenominator: new Error("weight unavailable"),
    });
    const upToDate = await positionStore();
    await Promise.all([upToDate.requestStaticConfig(), upToDate.requestNetworkStats()]);
    expect(upToDate.canDistribute).toBe(false);
    expect(current.simulateContract).not.toHaveBeenCalled();
  });

  it("withdraws a paid Sync offer when the issuer changes before signing", async () => {
    const client = fixture({ currentPeriod: 1n, periodsPerYear: 1n, maxSupply: 500n });
    const store = await positionStore();
    await Promise.all([store.requestStaticConfig(), store.requestNetworkStats()]);
    expect(store.canDistribute).toBe(true);

    vi.stubGlobal("useOnboardStore", () => ({ account: { address: member } }));
    vi.stubGlobal("useZkSysEarnStore", () => store);
    const api = useEarnTransactions();
    client.getStorageAt.mockResolvedValue(padHex(source));
    await api.commitDistribute();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(store.canDistribute).toBe(false);
    expect(store.networkStats?.currentPeriod).toBe(1n);

    client.getStorageAt.mockResolvedValue(implementation);
    await store.requestNetworkStats({ force: true });
    expect(store.canDistribute).toBe(true);
    mocks.send.mockResolvedValue("0x" + "f".repeat(64));
    await api.commitDistribute();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]?.[1].to).toBe(issuer);
  });

  it("offers Sync before the first service checkpoint with zero weight and a 65-period backlog", async () => {
    const client = fixture({
      currentPeriod: 65n,
      periodsPerYear: 365n,
      maxSupply: 210000000n * 10n ** 18n,
      serviceStartPeriodPlusOne: 1n,
      nextServicePeriod: 0n,
      currentRewardDenominator: 0n,
    });
    const store = await positionStore();
    await Promise.all([store.requestStaticConfig(), store.requestNetworkStats()]);
    expect(store.networkStats?.totalWeight).toBe(0n);
    expect(store.canDistribute).toBe(true);
    const queries = client.readContract.mock.calls.map(([q]) => q);
    expect(queries).toContainEqual(
      expect.objectContaining({ functionName: "serviceStartPeriodPlusOne", blockNumber: 101n })
    );
    expect(queries.some((q) => q.functionName === "nextServicePeriod")).toBe(false);
  });

  it("pages at a single block, omitting unearned and previously collected amounts", async () => {
    const client = fixture();
    const page = (await serviceRewards(client, chainId, issuer, member))!;
    expect(page).toMatchObject({ from: 4n, to: 12n, older: 4n, amount: 82n, periods: [5n, 11n] });
    const earlier = (await serviceRewards(client, chainId, issuer, member, page.older))!;
    expect(earlier).toMatchObject({ from: 0n, to: 4n, newer: 12n, amount: 0n, periods: [] });
    expect(client.readContract.mock.calls.every(([q]) => q.blockNumber === 101n)).toBe(true);
    expect(() => serviceClaimRequest(page, member, issuer, 5757)).toThrow();
    expect(() => serviceClaimRequest(earlier, member, issuer, chainId)).toThrow();
    expect(() => serviceClaimRequest(page, source, issuer, chainId)).toThrow();
    expect(() => serviceClaimRequest(page, member, source, chainId)).toThrow();
    expect(() => serviceClaimRequest({ ...page, periods: [5n, 5n] }, member, issuer, chainId)).toThrow();
  });

  async function positionStore(
    account = ref<{ address?: Address }>({ address: member }),
    subscribeOnAccountChange = vi.fn()
  ) {
    vi.useFakeTimers();
    vi.stubGlobal("defineStore", (_name: string, setup: () => object) => () => proxyRefs(setup()));
    vi.stubGlobal("useOnboardStore", () => ({ account, subscribeOnAccountChange }));
    const { useZkSysEarnStore } = await import("../store/zksys/earn");
    return useZkSysEarnStore();
  }

  it("checks sender-dependent Sync eligibility on connect and account changes without waiting for the cache", async () => {
    const client = fixture({
      currentPeriod: 1n,
      periodsPerYear: 1n,
      maxSupply: 500n,
      currentRewardDenominator: new Error("ServiceNotActivated()"),
    });
    const account = ref<{ address?: Address }>({});
    const subscribe = vi.fn();
    const store = await positionStore(account, subscribe);
    const notify = subscribe.mock.calls[0]?.[0];
    expect(notify).toBeTypeOf("function");
    await Promise.all([store.requestStaticConfig(), store.requestNetworkSummary()]);
    expect(store.canDistribute).toBe(false);
    expect(client.simulateContract).not.toHaveBeenCalled();

    client.simulateContract.mockResolvedValue({ result: 100n });
    for (const address of [member, source] as const) {
      account.value.address = address;
      notify(address);
      expect(store.canDistribute).toBe(false);
      await store.requestNetworkSummary();
      expect(client.simulateContract).toHaveBeenLastCalledWith(expect.objectContaining({ account: address }));
      expect(store.canDistribute).toBe(true);
    }
  });

  it("discards a Sync simulation started by the previous account", async () => {
    const client = fixture({ currentPeriod: 1n, currentRewardDenominator: new Error("ServiceNotActivated()") });
    const account = ref<{ address?: Address }>({ address: member });
    const subscribe = vi.fn();
    const store = await positionStore(account, subscribe);
    const notify = subscribe.mock.calls[0]?.[0];
    expect(notify).toBeTypeOf("function");
    let resolveOld!: (value: { result: bigint }) => void;
    const started = new Promise<void>((resolve) => {
      client.simulateContract.mockImplementationOnce(
        () =>
          new Promise<{ result: bigint }>((_resolve) => {
            resolveOld = _resolve;
            resolve();
          })
      );
    });
    const old = store.requestNetworkStats();
    await started;
    account.value.address = source;
    notify(source);
    client.simulateContract.mockResolvedValue({ result: 100n });
    const next = store.requestNetworkStats();
    resolveOld({ result: 0n });
    await Promise.all([old, next]);
    expect(store.networkStats).toMatchObject({ simulatedFor: source, canCheckpoint: true });
  });

  it("keeps network-wide stats cached on account changes when the denominator is known", async () => {
    const account = ref<{ address?: Address }>({ address: source });
    const subscribe = vi.fn();
    const known = fixture();
    const shared = await positionStore(account, subscribe);
    await shared.requestNetworkStats();
    known.readContract.mockClear();
    account.value.address = member;
    const notify = subscribe.mock.calls[0]?.[0];
    expect(notify).toBeTypeOf("function");
    notify(member);
    await shared.requestNetworkStats();
    expect(known.readContract).not.toHaveBeenCalled();
  });

  it("clears a verified share after an issuer change without hiding stake or base rewards", async () => {
    const client = fixture({ stakeOf: 45n, pendingRewards: 17n, weightOf: 110n, totalWeight: 220n });
    const store = await positionStore();
    expect(await store.requestUserPosition()).toMatchObject({ activeWeight: 100000n, serviceAvailable: true });
    expect((await store.requestNetworkStats())?.totalWeight).toBe(235000n);
    client.getStorageAt.mockResolvedValue(padHex(source));
    await store.requestUserPosition({ force: true });
    await store.requestNetworkStats({ force: true });
    expect(store.userPosition).toMatchObject({
      activeWeight: undefined,
      rewardDenominator: undefined,
      stake: 45n,
      pendingRewards: 17n,
      serviceAvailable: false,
    });
    expect(store.networkStats?.totalWeight).toBeUndefined();
  });

  it("keeps proving hidden on the verified Tanenbaum issuer until service is configured", async () => {
    const client = fixture({ serviceStartPeriodPlusOne: 0n });
    const store = await positionStore();
    expect(await store.requestUserPosition()).toMatchObject({ activeWeight: 100000n, serviceAvailable: false });
    expect(client.getStorageAt).toHaveBeenCalledWith({
      address: issuer,
      slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
      blockNumber: 101n,
    });
    expect(client.readContract.mock.calls.some(([q]) => q.functionName === "serviceSource")).toBe(false);
  });

  it("skips unsupported chains and issuers before reading service data", async () => {
    const client = fixture();
    const contracts = (await positionStore()).earnContracts!;
    expect(await serviceRewards(client, 5757, issuer, member)).toBeUndefined();
    expect(await serviceRewards(client, chainId, source, member)).toBeUndefined();
    await expect(rewardWeights(client, 5757, contracts, member)).rejects.toThrow("Unsupported reward issuer");
    await expect(rewardWeights(client, chainId, { ...contracts, issuer: source }, member)).rejects.toThrow(
      "Unsupported reward issuer"
    );
    expect(client.getStorageAt).not.toHaveBeenCalled();
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it.each([
    [5757, implementation],
    [chainId, "0x"],
    [chainId, "0x01"],
    [chainId, padHex(zeroAddress)],
    [chainId, padHex(source)],
    [chainId, `0x${"ff".repeat(32)}`],
  ] as const)("does not use registered weights on RPC chain %i with slot %s", async (rpcChain, slot) => {
    const client = fixture({ weightOf: 110n, totalWeight: 220n, pendingRewards: 17n });
    client.getChainId.mockResolvedValue(rpcChain);
    client.getStorageAt.mockResolvedValue(slot);
    const store = await positionStore();
    expect(await store.requestUserPosition()).toMatchObject({
      activeWeight: undefined,
      rewardDenominator: undefined,
      pendingRewards: 17n,
      serviceAvailable: false,
    });
    expect(await store.requestNetworkStats()).toMatchObject({ totalWeight: undefined, canCheckpoint: false });
    await expect(serviceRewards(client, chainId, issuer, member)).rejects.toThrow("Cannot verify the reward issuer");
    const reads = client.readContract.mock.calls.map(([q]) => q.functionName);
    expect(reads).not.toContain("currentRewardWeight");
    expect(reads).not.toContain("currentRewardDenominator");
    expect(reads).not.toContain("serviceStartPeriodPlusOne");
    expect(reads).not.toContain("weightOf");
    expect(reads).not.toContain("totalWeight");
  });

  it("does not substitute registered weight on a transient verification failure", async () => {
    const client = fixture({ stakeOf: 45n, weightOf: 100n });
    client.getStorageAt.mockRejectedValueOnce(new Error("RPC busy"));
    const store = await positionStore();
    expect(await store.requestUserPosition()).toMatchObject({
      stake: 45n,
      activeWeight: undefined,
      serviceAvailable: false,
    });
    expect(client.readContract.mock.calls.some(([q]) => q.functionName === "weightOf")).toBe(false);
    expect(await store.requestUserPosition({ force: true })).toMatchObject({
      activeWeight: 100000n,
      serviceAvailable: true,
    });
  });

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
      expect(position.serviceAvailable).toBe(true);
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

  it("blocks a claim when a rollback removes a reviewed period but leaves older checkpoints", async () => {
    const quoted = fixture();
    const page = (await serviceRewards(quoted, chainId, issuer, member))!;
    expect(page.periods).toEqual([5n, 11n]);
    const rolledBack = fixture({ nextServicePeriod: 6n, isRoundFinalized: true });
    vi.stubGlobal("useOnboardStore", () => ({ account: { address: member } }));
    vi.stubGlobal("useZkSysEarnStore", () => ({
      earnContracts: { issuer },
      getEarnPublicClient: () => rolledBack,
      refresh: async () => {},
    }));
    const api = useEarnTransactions();
    await api.commitServiceClaim(page);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(api.error.value?.message).toContain("Check proving rewards again");
  });

  it("keeps the original claim separate and sends a single service request for the selected account", async () => {
    const client = fixture();
    const page = (await serviceRewards(client, chainId, issuer, member))!;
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
        ([, tx]) => tx.chainId === chainId && tx.account === member && tx.to === issuer && tx.value === 0n
      )
    ).toBe(true);
    client.getStorageAt.mockResolvedValueOnce(padHex(zeroAddress));
    await api.commitServiceClaim(page);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    client.getStorageAt.mockResolvedValueOnce(padHex(source));
    await api.commitServiceClaim(page);
    expect(api.error.value?.message).toContain("Cannot verify the reward issuer");
    expect(mocks.send).toHaveBeenCalledTimes(2);
    const changed = api.commitServiceClaim(page);
    account.address = source;
    await changed;
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });
});

describe("Gas tank funding", () => {
  function funding(allowance: bigint) {
    const client = fixture({ allowance });
    const account = { address: member };
    const selectedNetwork = ref({ ...network.value });
    const wait = vi.fn(() => Promise.resolve({ status: "success" }));
    const store = {
      getEarnPublicClient: () => ({ ...client, waitForTransactionReceipt: wait }),
      earnContracts: { token: issuer, gasTank: source },
      refresh: vi.fn(() => Promise.resolve()),
    };
    vi.stubGlobal("useOnboardStore", () => ({ account }));
    vi.stubGlobal("useZkSysEarnStore", () => store);
    vi.stubGlobal("useNetworkStore", () => ({ selectedNetwork }));
    mocks.send.mockResolvedValue("0x11");
    return { api: useEarnTransactions(), account, selectedNetwork, wait };
  }

  it.each(["account", "network", "declined", "unchanged"])(
    "checks the sender after switching networks (%s)",
    async (change) => {
      const wallet = { isCorrectNetworkSet: false, setCorrectNetwork: vi.fn(() => Promise.resolve()) };
      vi.stubGlobal("useZkSyncWalletStore", () => wallet);
      const { account, selectedNetwork, api } = funding(10n);
      const action = vi.fn(() => Promise.resolve(true));
      const pending = api.runDashboardAction(action, "Done");
      const duplicate = api.runDashboardAction(action, "Duplicate");
      wallet.isCorrectNetworkSet = change !== "declined";
      if (change === "account") account.address = source;
      if (change === "network") selectedNetwork.value = { ...selectedNetwork.value, id: 5757 };
      await Promise.all([pending, duplicate]);
      expect(wallet.setCorrectNetwork).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
      expect(api.isBusy.value).toBe(false);
      expect(api.successMessage.value).toBe(change === "unchanged" ? "Done" : "");
    }
  );

  it("does not show a confirmed transaction from a previous account on the new account", async () => {
    const { account, api } = funding(10n);
    const pending = api.runDashboardAction(() => Promise.resolve(true), "Done");
    account.address = source;
    await pending;
    expect(api.successMessage.value).toBe("");
  });

  it.each([0n, 10n])("does not follow a different account while reading allowance %s", async (allowance) => {
    const { api, account } = funding(allowance);
    const pending = api.commitFundGasTank(10n);
    account.address = source;
    await pending;
    expect(mocks.send).not.toHaveBeenCalled();
    expect(api.error.value?.message).toContain("account or network changed");
    expect(api.status.value).toBe("not-started");
  });

  it.each(["account", "network"])("stops before funding if the %s changes during approval", async (change) => {
    const { api, account, selectedNetwork, wait } = funding(0n);
    wait.mockImplementationOnce(() => {
      if (change === "account") account.address = source;
      else selectedNetwork.value = { ...selectedNetwork.value, id: 5757 };
      return Promise.resolve({ status: "success" });
    });
    await api.commitFundGasTank(10n);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith({}, expect.objectContaining({ account: member, chainId, to: issuer }));
    expect(api.error.value?.message).toContain("account or network changed");
    expect(api.status.value).toBe("not-started");
  });

  it.each([0n, 10n])("funds the same account once, approving only when needed with allowance %s", async (allowance) => {
    const { api } = funding(allowance);
    await Promise.all([api.commitFundGasTank(10n), api.commitFundGasTank(10n)]);
    const sends = mocks.send.mock.calls.map(([, tx]) => tx);
    expect(sends).toHaveLength(allowance ? 1 : 2);
    for (const tx of sends) expect(tx).toMatchObject({ account: member, chainId });
    if (!allowance) {
      expect(sends[0].to).toBe(issuer);
      expect(decodeFunctionData({ abi: ZKSYS_TOKEN_ABI, data: sends[0].data })).toMatchObject({
        functionName: "approve",
        args: [source, 10n],
      });
    }
    const fund = sends[sends.length - 1];
    expect(fund.to).toBe(source);
    expect(decodeFunctionData({ abi: ZKSYS_GAS_TANK_ABI, data: fund.data })).toMatchObject({
      functionName: "fund",
      args: [10n],
    });
    expect(api.status.value).toBe("done");
  });

  it("does not fund after a reverted approval", async () => {
    const { api, wait } = funding(0n);
    wait.mockResolvedValueOnce({ status: "reverted" });
    await api.commitFundGasTank(10n);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(api.status.value).toBe("not-started");
  });
});
