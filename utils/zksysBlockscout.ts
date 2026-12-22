import { $fetch } from "ofetch";
import { getAddress, type Address, type Hex } from "viem";

type BlockscoutLogItem = {
  data: Hex;
  topics: (Hex | null)[];
  block_number: number;
  block_timestamp?: string | null;
  transaction_hash?: string;
};

type BlockscoutCollection<T> = {
  items: T[];
  next_page_params?: Record<string, string | number | boolean | null> | null;
};

export type ZkSysContractLog = {
  data: Hex;
  topics: [Hex, ...Hex[]];
  blockNumber: bigint;
  timestampMs?: number;
};

const LOG_PAGES_LIMIT = 10; // 50 logs per Blockscout page

// SYSCOIN: Blockscout v2 logs endpoint, newest first. Mirrors the pagination
// handling in utils/syscoinBlockscout.ts but without the ERC-20 type param.
export const fetchZkSysContractLogs = async (
  apiUrl: string,
  address: Address,
  maxPages = LOG_PAGES_LIMIT,
  through?: bigint
) => {
  const items: BlockscoutLogItem[] = [];
  let nextPageParams: BlockscoutCollection<BlockscoutLogItem>["next_page_params"] = {};
  const seenPageCursors = new Set<string>();

  for (let page = 0; page < maxPages && nextPageParams !== null; page++) {
    const url = new URL(`${apiUrl.replace(/\/$/, "")}/addresses/${getAddress(address)}/logs`);
    for (const [key, value] of Object.entries(nextPageParams ?? {})) {
      url.searchParams.set(key, value == null ? "" : String(value));
    }

    const cursor = url.searchParams.toString();
    if (seenPageCursors.has(cursor)) throw new Error("Incomplete explorer log history");
    seenPageCursors.add(cursor);

    const response = await $fetch<BlockscoutCollection<BlockscoutLogItem>>(url.toString());
    // Blockscout's cursor is a page boundary, not a snapshot. Cap every page.
    for (const item of response.items) {
      if (!Number.isSafeInteger(item.block_number) || item.block_number < 0)
        throw new Error("Invalid explorer log height");
      if (through === undefined || BigInt(item.block_number) <= through) items.push(item);
    }
    nextPageParams = response.next_page_params ?? null;
  }

  if (nextPageParams && !items.length) throw new Error("Incomplete explorer log history");
  return items
    .filter((item) => item.topics[0])
    .map<ZkSysContractLog>((item) => ({
      data: item.data,
      topics: item.topics.filter((topic): topic is Hex => !!topic) as [Hex, ...Hex[]],
      blockNumber: BigInt(item.block_number),
      timestampMs: item.block_timestamp ? new Date(item.block_timestamp).getTime() : undefined,
    }));
};

type IndexedBlock = { height: number; hash: string };
type HistoryClient = {
  getBlockNumber: (options: { cacheTime: number }) => Promise<bigint>;
  getBlock: (args: { blockNumber: bigint }) => Promise<{ hash: string | null; timestamp: bigint }>;
};

export async function readIndexedHistory(
  client: HistoryClient,
  apiUrl: string,
  contract: Address,
  readTotal: (blockNumber: bigint) => Promise<bigint>
) {
  const blocks = `${apiUrl.replace(/\/$/, "")}/blocks`;
  const [tip, recent] = await Promise.all([
    client.getBlockNumber({ cacheTime: 0 }),
    $fetch<BlockscoutCollection<IndexedBlock>>(blocks),
  ]);
  const head = recent.items[0];
  if (!head || !Number.isSafeInteger(head.height) || head.height < 0) throw new Error("Explorer height unavailable");
  const indexed = tip < BigInt(head.height) ? await $fetch<IndexedBlock>(`${blocks}/${tip}`) : head;
  const height = BigInt(indexed.height);
  if (height !== (tip < BigInt(head.height) ? tip : BigInt(head.height)) || !/^0x[0-9a-f]{64}$/i.test(indexed.hash)) {
    throw new Error("Explorer block unavailable");
  }
  const verify = async () => {
    const block = await client.getBlock({ blockNumber: height });
    if (block.hash?.toLowerCase() !== indexed.hash.toLowerCase())
      throw new Error("Explorer and RPC disagree on history");
    return Number(block.timestamp) * 1000;
  };
  const timestampMs = await verify();
  const [total, logs] = await Promise.all([
    readTotal(height),
    fetchZkSysContractLogs(apiUrl, contract, LOG_PAGES_LIMIT, height),
  ]);
  await verify();
  return { total, logs, timestampMs };
}
