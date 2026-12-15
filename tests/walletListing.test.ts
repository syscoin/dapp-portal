import { CoreHelperUtil } from "@web3modal/core";
import { describe, expect, it } from "vitest";

import { disabledWallets, isConfirmedWallet, normalizeWalletName, paliMobileWallet } from "../data/wallets";

describe("Pali in the Portal wallet picker", () => {
  it("recognizes the stable extension name and WalletConnect peer name", () => {
    expect(normalizeWalletName("Pali Wallet")).toBe("Pali");
    expect(normalizeWalletName("Pali")).toBe("Pali");
    expect(disabledWallets).not.toContain("Pali");
  });

  it("keeps the deposit network warning for Pali while preserving previously confirmed wallets", () => {
    expect(isConfirmedWallet("Pali")).toBe(false);
    expect(isConfirmedWallet("Pali Wallet")).toBe(false);
    expect(isConfirmedWallet(paliMobileWallet.name)).toBe(false);
    expect(isConfirmedWallet("BitKeep Wallet")).toBe(true);
    expect(isConfirmedWallet("Pali Wallet unavailable")).toBe(false);
    expect(isConfirmedWallet({ name: "Pali Wallet" })).toBe(false);
    expect(isConfirmedWallet("Unknown Wallet")).toBe(false);
  });

  it("gives Web3Modal a local mobile entry and uses Pali's exact pairing-link shape", () => {
    const uri = `wc:${"ab".repeat(32)}@2?relay-protocol=irn&symKey=${"cd".repeat(32)}`;
    const { redirect } = CoreHelperUtil.formatNativeUrl(paliMobileWallet.mobile_link, uri);
    const link = new URL(redirect);

    expect(paliMobileWallet).toMatchObject({
      id: "pali-mobile",
      name: "Pali Mobile",
      rdns: "com.paliwallet.mobile",
      image_url: "/img/pali-wallet.png",
    });
    expect(link.protocol).toBe("pali:");
    expect(link.host).toBe("wc");
    expect(link.pathname).toBe("");
    expect([...link.searchParams]).toEqual([["uri", uri]]);
  });
});
