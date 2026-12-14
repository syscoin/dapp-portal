// Only these wallets skip the deposit network warning. Listing Pali in the picker does not establish signing support.
export const confirmedSupportedWallets = ["BitKeep", "BlockWallet", "MathWallet", "imToken"];
export const disabledWallets = [];

// Portal-local discoverability. The desktop extension is discovered via EIP-6963;
// this entry offers the mobile app and a QR path even when it is not injected.
export const paliMobileWallet = {
  id: "pali-mobile",
  name: "Pali Mobile",
  rdns: "com.paliwallet.mobile",
  homepage: "https://www.paliwallet.com/",
  image_url: "/img/pali-wallet.png",
  mobile_link: "pali://",
};

export const normalizeWalletName = (name: unknown): string | undefined =>
  typeof name === "string"
    ? name
        .trim()
        .replace(/ Wallet$/, "")
        .trim() || undefined
    : undefined;

export const isConfirmedWallet = (name: unknown): boolean => {
  const normalized = normalizeWalletName(name);
  return normalized !== undefined && confirmedSupportedWallets.includes(normalized);
};
