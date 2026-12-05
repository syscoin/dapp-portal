const previewImg = {
  src: new URL("/preview.png?v=zksys-1", process.env.PORTAL_URL || "https://portal.tanenbaum.io").href,
  alt: "zkSYS Portal",
};

export const portal = {
  title: "zkSYS Portal | View balances, transfer and bridge tokens",
  description:
    "zkSYS Portal lets you view balances, transfer tokens, and bridge assets between Syscoin Tanenbaum and zkSYS",
  previewImg,
};
export const earn = {
  title: "zkSYS Earn | Stake SYS and earn zkSYS rewards",
  description:
    "Stake native SYS on zkSYS to earn scheduled zkSYS rewards from the 210M supply. Track issuance, weight, and claims on the Syscoin community portal.",
  previewImg,
};
export const bridge = {
  title: "zkSYS Bridge | Transfer funds between Syscoin and zkSYS",
  description:
    "Bridge TSYS and supported tokens between Syscoin Tanenbaum and zkSYS using the open-source Syscoin community portal.",
  previewImg,
};
