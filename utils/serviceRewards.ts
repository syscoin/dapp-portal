import { encodeFunctionData, padHex, zeroAddress, type Address, type PublicClient } from "viem";

import { ZKSYS_ISSUER_ABI, ZKSYS_REWARD_WEIGHT_REGISTRY_ABI, ZKSYS_SERVICE_ABI } from "@/data/abis/zksysEarnAbi";

import type { ZkSysEarnContracts } from "@/data/zksys";

const PAGE_SIZE = 8n;
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
// Verified with eth_getStorageAt and Blockscout on zkSYS Tanenbaum at block 12001.
// The v32 proxy address alone does not identify the installed issuer ABI.
const TANENBAUM = {
  chainId: 57057,
  issuer: "0xe9b333f491325bc388e049e199d4b2e325893c36",
  implementation: "0x2051af67217ec221c46dab28143b10b47c2e94c5",
} as const;

type EarnClient = Pick<PublicClient, "getBlockNumber" | "getChainId" | "getStorageAt" | "readContract">;

async function verifiedIssuer(client: EarnClient, chainId: number, issuer: Address, blockNumber: bigint) {
  if (chainId !== TANENBAUM.chainId || issuer.toLowerCase() !== TANENBAUM.issuer) return false;
  const [rpcChainId, implementation] = await Promise.all([
    client.getChainId(),
    client.getStorageAt({ address: issuer, slot: IMPLEMENTATION_SLOT, blockNumber }),
  ]);
  if (rpcChainId !== chainId || !implementation || !/^0x0{24}[0-9a-f]{40}$/i.test(implementation)) return;
  return implementation.toLowerCase() === padHex(TANENBAUM.implementation);
}

async function checkpointedService(client: EarnClient, issuer: Address, blockNumber: bigint) {
  const contract = { address: issuer, abi: ZKSYS_ISSUER_ABI, blockNumber };
  const firstPlusOne = await client.readContract({ ...contract, functionName: "serviceStartPeriodPlusOne" });
  if (!firstPlusOne) return;
  const first = firstPlusOne - 1n;
  const [next, aborted, source] = await Promise.all([
    client.readContract({ ...contract, functionName: "nextServicePeriod" }),
    client.readContract({ ...contract, functionName: "serviceLaunchAborted" }),
    client.readContract({ ...contract, functionName: "serviceSource" }),
  ]);
  if (aborted || next <= first || source === zeroAddress) return;
  return { first, next, source, blockNumber };
}

export async function rewardWeights(
  client: EarnClient,
  chainId: number,
  { issuer, rewardWeightRegistry }: ZkSysEarnContracts,
  account?: Address,
  height?: bigint
) {
  const blockNumber = height ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const verified = await verifiedIssuer(client, chainId, issuer, blockNumber);
  if (verified === undefined) throw new Error("Cannot verify the reward issuer");
  if (!verified) {
    const registry = { address: rewardWeightRegistry, abi: ZKSYS_REWARD_WEIGHT_REGISTRY_ABI, blockNumber };
    const [rewardDenominator, activeWeight] = await Promise.all([
      client.readContract({ ...registry, functionName: "totalWeight" }),
      account && client.readContract({ ...registry, functionName: "weightOf", args: [account] }),
    ]);
    return { activeWeight, rewardDenominator, serviceAvailable: false };
  }

  // Once verified, a failed issuer view cannot safely be replaced by registered weight.
  const contract = { address: issuer, abi: ZKSYS_ISSUER_ABI, blockNumber };
  const [rewardDenominator, activeWeight, service] = await Promise.all([
    client.readContract({ ...contract, functionName: "currentRewardDenominator" }),
    account && client.readContract({ ...contract, functionName: "currentRewardWeight", args: [account] }),
    account && checkpointedService(client, issuer, blockNumber).catch(() => undefined),
  ]);
  return { activeWeight, rewardDenominator, serviceAvailable: !!service };
}

export async function verifiedService(client: EarnClient, chainId: number, issuer: Address) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  if (!(await verifiedIssuer(client, chainId, issuer, blockNumber))) return;
  return checkpointedService(client, issuer, blockNumber);
}

export async function serviceRewards(
  client: EarnClient,
  chainId: number,
  issuer: Address,
  account: Address,
  end?: bigint
) {
  // Keep the implementation, accounting cursor, grace period and amounts at one height.
  const service = await verifiedService(client, chainId, issuer);
  if (!service) return;
  const { first, next, source, blockNumber } = service;
  const contract = { address: issuer, abi: ZKSYS_ISSUER_ABI, blockNumber };

  // The registry caps its grace period at one round. Only the newest checkpoint can still be open.
  const finalized = await client.readContract({
    address: source,
    abi: ZKSYS_SERVICE_ABI,
    functionName: "isRoundFinalized",
    blockNumber,
    args: [next - 1n],
  });
  const latest = finalized ? next : next - 1n;
  const to = end !== undefined && end < latest ? end : latest;
  if (to <= first) return;
  const from = to - first > PAGE_SIZE ? to - PAGE_SIZE : first;
  const periods = Array.from({ length: Number(to - from) }, (_, i) => from + BigInt(i));
  const amounts = await Promise.all(
    periods.map((period) =>
      client.readContract({ ...contract, functionName: "pendingServiceRewards", args: [account, period] })
    )
  );
  return {
    chainId,
    issuer,
    account,
    from,
    to,
    older: from > first ? from : undefined,
    newer: to < latest ? (to + PAGE_SIZE < latest ? to + PAGE_SIZE : latest) : undefined,
    periods: periods.filter((_, i) => (amounts[i] ?? 0n) > 0n),
    amount: amounts.reduce((total, value) => total + value, 0n),
  };
}

export type ServicePage = NonNullable<Awaited<ReturnType<typeof serviceRewards>>>;

export function serviceClaimRequest(page: ServicePage, account: Address, issuer: Address, chainId: number) {
  if (
    page.chainId !== chainId ||
    page.account !== account ||
    page.issuer !== issuer ||
    page.amount <= 0n ||
    !page.periods.length ||
    page.periods.length > Number(PAGE_SIZE) ||
    new Set(page.periods).size !== page.periods.length ||
    page.periods.some((period) => period < page.from || period >= page.to)
  ) {
    throw new Error("Check proving rewards again for the selected account and network.");
  }
  return {
    to: issuer,
    data: encodeFunctionData({
      abi: ZKSYS_ISSUER_ABI,
      functionName: "claimServiceRewards",
      args: [page.periods, account],
    }),
  };
}
