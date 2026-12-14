import { encodeFunctionData, type Address, type PublicClient } from "viem";

import { ZKSYS_ISSUER_ABI, ZKSYS_SERVICE_ABI } from "@/data/abis/zksysEarnAbi";

const PAGE_SIZE = 8n;

export async function serviceRewards(
  client: Pick<PublicClient, "getBlockNumber" | "readContract">,
  issuer: Address,
  account: Address,
  end?: bigint
) {
  // Keep the accounting cursor, registry grace period and per-account amounts at one height.
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const contract = { address: issuer, abi: ZKSYS_ISSUER_ABI, blockNumber };
  const firstPlusOne = await client.readContract({ ...contract, functionName: "serviceStartPeriodPlusOne" });
  if (!firstPlusOne) return;
  const first = firstPlusOne - 1n;
  const [next, aborted, source] = await Promise.all([
    client.readContract({ ...contract, functionName: "nextServicePeriod" }),
    client.readContract({ ...contract, functionName: "serviceLaunchAborted" }),
    client.readContract({ ...contract, functionName: "serviceSource" }),
  ]);
  if (aborted || next <= first) return;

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

export function serviceClaimRequest(page: ServicePage, account: Address, issuer: Address) {
  if (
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
