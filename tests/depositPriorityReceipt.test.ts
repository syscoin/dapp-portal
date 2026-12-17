import { Interface } from "ethers";
import assert from "node:assert/strict";
import { createPinia, defineStore, setActivePinia, storeToRefs } from "pinia";
import { getAddress, zeroAddress } from "viem";
import { afterEach, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { computed, ref } from "vue";
import IZkSyncHyperchain from "zksync-ethers/abi/IZkSyncHyperchain.json";

import { syscoinTanenbaumBridge as bridge } from "../data/syscoin";
import { retry } from "../utils/helpers";

import type { TransactionInfo } from "../store/zksync/transactionStatus";

const mailbox = "0xabcdef1234567890abcdef1234567890abcdef12";
const gateway = "0x1111111111111111111111111111111111111111";
const sender = "0x2222222222222222222222222222222222222222";
const l1Hash = `0x${"11".repeat(32)}`;
const l2Hash = `0x${"22".repeat(32)}`;
const otherHash = `0x${"33".repeat(32)}`;
const abi = new Interface(IZkSyncHyperchain);
const priority = (address: string, hash: string) => ({
  address,
  ...abi.encodeEventLog("NewPriorityRequest", [
    7,
    hash,
    0,
    [255, sender, sender, 1, 1, 0, 0, 0, 7, 100, [0, 0, 0, 0], "0x", "0x", [], "0x", "0x"],
    [],
  ]),
});
const deposit = (): TransactionInfo => ({
  type: "deposit",
  token: { address: zeroAddress, symbol: "TSYS", decimals: 18, amount: "100" },
  from: { address: sender, destination: { label: "Tanenbaum", iconUrl: "" } },
  to: { address: sender, destination: { label: "zkSYS", iconUrl: "" } },
  transactionHash: l1Hash,
  timestamp: new Date().toISOString(),
  info: { completed: false },
});

const client = { waitForTransactionReceipt: vi.fn(), getChainId: vi.fn(), readContract: vi.fn() };
const provider = { getNetwork: vi.fn(), getBridgehubContractAddress: vi.fn(), getTransactionReceipt: vi.fn() };
const tanenbaum = {
  id: bridge.l2ChainId as number,
  key: "syscoin-tanenbaum-zksys",
  l1Network: { id: bridge.l1ChainId as number },
  syscoinBridge: bridge as typeof bridge | undefined,
};
const network = ref(tanenbaum);
let useStatusStore: typeof import("../store/zksync/transactionStatus").useZkSyncTransactionStatusStore;

beforeAll(async () => {
  vi.stubGlobal("defineStore", defineStore);
  ({ useZkSyncTransactionStatusStore: useStatusStore } = await import("../store/zksync/transactionStatus"));
});

beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  vi.stubGlobal("computed", computed);
  vi.stubGlobal("storeToRefs", storeToRefs);
  vi.stubGlobal("retry", retry);
  vi.stubGlobal(
    "useOnboardStore",
    defineStore("testOnboard", () => ({
      account: ref({ address: sender }),
      getPublicClient: () => client,
    }))
  );
  vi.stubGlobal(
    "useZkSyncProviderStore",
    defineStore("testProvider", () => ({
      eraNetwork: network,
      requestProvider: () => Promise.resolve(provider),
    }))
  );
  client.getChainId.mockResolvedValue(bridge.l1ChainId);
  client.readContract.mockResolvedValue(getAddress(mailbox));
  provider.getNetwork.mockResolvedValue({ chainId: BigInt(bridge.l2ChainId) });
  provider.getTransactionReceipt.mockResolvedValue({ status: 1 });
});

afterEach(() => {
  network.value = tanenbaum;
});

const refresh = (logs: unknown[], status = "success") => {
  client.waitForTransactionReceipt.mockResolvedValue({ status, logs, blockNumber: 91n, transactionHash: l1Hash });
  const store = useStatusStore();
  const transaction = deposit();
  store.saveTransaction(transaction);
  return store.refreshSavedTransactionStatus(transaction);
};

describe("deposit priority receipts", () => {
  it("follows only the selected chain's L1 mailbox even when a Gateway or token log comes first", async () => {
    const result = await refresh([
      priority(gateway, otherHash),
      priority(bridge.sharedBridgeAddress, otherHash),
      priority(mailbox, l2Hash),
    ]);
    assert.equal(client.waitForTransactionReceipt.mock.calls[0]?.[0].hash, l1Hash);
    assert.deepEqual(provider.getTransactionReceipt.mock.calls, [[l2Hash]]);
    const lookup = client.readContract.mock.calls[0]?.[0];
    assert.ok(lookup);
    assert.equal(lookup.address, bridge.bridgehubAddress);
    assert.equal(lookup.functionName, "getZKChain");
    assert.deepEqual(lookup.args, [57057n]);
    assert.equal(lookup.blockNumber, 91n);
    assert.equal(provider.getBridgehubContractAddress.mock.calls.length, 0);
    assert.deepEqual(result.info, { completed: true, failed: false, toTransactionHash: l2Hash });
  });

  it("does not query L2 for an unrelated, missing or malformed emitter", async () => {
    const result = await refresh([
      priority(gateway, otherHash),
      priority(bridge.bridgehubAddress, otherHash),
      { ...priority(mailbox, otherHash), address: undefined },
      priority(mailbox.slice(2), otherHash),
      { ...priority(mailbox, otherHash), removed: true },
    ]);
    assert.equal(result.info.completed, true);
    assert.equal(result.info.failed, true);
    assert.equal(result.info.toTransactionHash, undefined);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it("uses the configured L2 provider's Bridgehub on ordinary Era networks", async () => {
    network.value = { id: 324, key: "mainnet", l1Network: { id: 1 }, syscoinBridge: undefined };
    client.getChainId.mockResolvedValue(1);
    provider.getNetwork.mockResolvedValue({ chainId: 324n });
    provider.getBridgehubContractAddress.mockResolvedValue(gateway);
    provider.getTransactionReceipt.mockResolvedValue({ status: 0 });
    const result = await refresh([priority(getAddress(mailbox), l2Hash)]);
    const lookup = client.readContract.mock.calls[0]?.[0];
    assert.ok(lookup);
    assert.equal(lookup.address, gateway);
    assert.deepEqual(lookup.args, [324n]);
    assert.equal(result.info.failed, true);
    assert.equal(result.info.toTransactionHash, l2Hash);
  });

  it("leaves a valid priority pending until the L2 receipt appears", async () => {
    provider.getTransactionReceipt.mockResolvedValue(null);
    const result = await refresh([priority(mailbox, l2Hash)]);
    assert.equal(result.info.completed, false);
    assert.equal(result.info.failed, false);
  });

  it("does not look up the mailbox or query L2 after a reverted L1 deposit", async () => {
    const result = await refresh([priority(mailbox, l2Hash)], "reverted");
    assert.equal(result.info.failed, true);
    assert.equal(client.readContract.mock.calls.length, 0);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it.each(["L1", "L2"])("rejects a mismatched %s network", async (chain) => {
    if (chain === "L1") client.getChainId.mockResolvedValue(1);
    else provider.getNetwork.mockResolvedValue({ chainId: 5757n });
    await assert.rejects(refresh([priority(mailbox, l2Hash)]), /network/i);
    assert.equal(client.readContract.mock.calls.length, 0);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it("does not resolve against latest when the deposit block is missing", async () => {
    client.waitForTransactionReceipt.mockResolvedValueOnce({ status: "success", logs: [priority(mailbox, l2Hash)] });
    await assert.rejects(refresh([]), /Incomplete L1/);
    assert.equal(client.readContract.mock.calls.length, 0);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it("discards a mailbox response after the user switches networks", async () => {
    client.readContract.mockImplementation(() => {
      network.value = { id: 324, key: "mainnet", l1Network: { id: 1 }, syscoinBridge: undefined };
      return Promise.resolve(mailbox);
    });
    await assert.rejects(refresh([priority(mailbox, l2Hash)]), /network changed/);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it.each([zeroAddress, "invalid"])("never falls back to any emitter for mailbox %s", async (value) => {
    client.readContract.mockResolvedValue(value);
    await assert.rejects(refresh([priority(mailbox, l2Hash)]), /mailbox/i);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });

  it("keeps registry errors distinct from a receipt with no priority request", async () => {
    client.readContract.mockRejectedValue(new Error("registry unavailable"));
    await assert.rejects(refresh([priority(mailbox, l2Hash)]), /registry unavailable/);
    assert.equal(useStatusStore().getTransaction(l1Hash)?.info.completed, false);
    assert.equal(provider.getTransactionReceipt.mock.calls.length, 0);
  });
});
