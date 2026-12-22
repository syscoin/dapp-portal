import { $fetch } from "ofetch";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { reconstructTotals } from "../composables/zksys/useEarnCharts";
import { checkWithdrawal, withdrawalQuote } from "../utils/gasTankWithdrawal";
import { readIndexedHistory } from "../utils/zksysBlockscout";

vi.mock("ofetch", () => ({ $fetch: vi.fn() }));

describe("prepaid credit reserve", () => {
  it("keeps unavailable fees distinct from a native-funded quote", () => {
    expect(withdrawalQuote(10n)).toBeUndefined();
    expect(withdrawalQuote(10n, 0n)).toBeUndefined();
    expect(withdrawalQuote(10n, 1n)).toEqual({ source: "credit", maximum: 8n });
    expect(withdrawalQuote(10n, 10n)).toEqual({ source: "credit", maximum: 0n });
    expect(withdrawalQuote(10n, 11n)).toEqual({ source: "native", maximum: 10n });
  });
  it("rejects a changed reserve or payment source before requesting a signature", () => {
    expect(() => checkWithdrawal({ amount: 8n, source: "credit" }, 10n, 1n)).not.toThrow();
    expect(() => checkWithdrawal({ amount: 8n, source: "credit" }, 10n, 2n)).toThrow();
    expect(() => checkWithdrawal({ amount: 10n, source: "native" }, 10n, 11n)).not.toThrow();
    expect(() => checkWithdrawal({ amount: 10n, source: "native" }, 10n, 1n)).toThrow();
    expect(() => checkWithdrawal(undefined, 10n, 1n)).toThrow();
  });
});

describe("indexed staking and weight histories", () => {
  const hash = "0x" + "1".repeat(64);
  const block = { height: 100, hash };
  const url = "https://indexer.invalid/api/v2";
  const address = "0x1111111111111111111111111111111111111111";
  const log = (height: number) => ({ block_number: height, topics: ["0x1"], data: "0x" });
  const token = 10n ** 18n;
  beforeEach(() => {
    vi.resetAllMocks();
  });
  it.each([
    [100, 101],
    [101, 100],
    [100, 100],
  ])("caps every log page when explorer=%i RPC=%i", async (indexed, tip) => {
    const response = vi.mocked($fetch);
    response.mockResolvedValueOnce({ items: [{ height: indexed, hash }] });
    if (indexed > tip) response.mockResolvedValueOnce(block);
    response.mockResolvedValueOnce({ items: [log(102)], next_page_params: { index: 2 } });
    response.mockResolvedValueOnce({ items: [log(101), log(100)], next_page_params: null });
    const client = {
      getBlockNumber: async () => BigInt(tip),
      getBlock: vi.fn(async () => ({ hash, timestamp: 100n })),
    };
    const total = vi.fn(async () => token);
    const result = await readIndexedHistory(client, url, address, total);
    expect(total).toHaveBeenCalledWith(100n);
    expect(result.logs.map((item) => item.blockNumber)).toEqual([100n]);
    expect(reconstructTotals(result, [{ delta: token, timestampMs: 100000 }]).map((item) => item.y)).toEqual([0, 1, 1]);
  });
  it("withholds totals on a branch change or a negative reconstruction", async () => {
    vi.mocked($fetch)
      .mockResolvedValueOnce({ items: [block] })
      .mockResolvedValueOnce({ items: [] });
    const client = {
      getBlockNumber: async () => 100n,
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ hash, timestamp: 100n })
        .mockResolvedValueOnce({ hash: "different", timestamp: 100n }),
    };
    await expect(readIndexedHistory(client, url, address, async () => token)).rejects.toThrow("disagree");
    expect(() =>
      reconstructTotals({ total: token, timestampMs: 100000 }, [{ delta: token * 5n, timestampMs: 5000 }])
    ).toThrow("Incomplete");
  });
});
