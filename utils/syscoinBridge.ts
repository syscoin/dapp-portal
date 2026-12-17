import {
  concatHex,
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

import { L2_ASSET_ROUTER_ADDRESS, L2_ASSET_TRACKER_ADDRESS, L2_BASE_TOKEN_ADDRESS } from "./constants";

import type { ZkSyncNetwork } from "@/data/networks";

// SYSCOIN: constants mirror zksync-os-server's L1 priority transaction limits.
export const SYSCOIN_REQUIRED_L1_TO_L2_GAS_PER_PUBDATA_BYTE = 800n;
export const SYSCOIN_DEFAULT_L2_GAS_LIMIT = 2_500_000n;
// SYSCOIN: repeated native deposits can exceed 500k L1 gas once the bridge
// state is warm/non-initial. Keep a margin above observed ~518k estimates.
export const SYSCOIN_DEFAULT_L1_DEPOSIT_GAS_LIMIT = 700_000n;
// SYSCOIN: ERC20 two-bridge deposits measured ~981k gas on Tanenbaum.
export const SYSCOIN_DEFAULT_L1_ERC20_DEPOSIT_GAS_LIMIT = 1_300_000n;
export const SYSCOIN_DEFAULT_L1_APPROVAL_GAS_LIMIT = 90_000n;
// SYSCOIN: Tanenbaum account transfers can revert when the RPC estimates
// around 40k gas. Pali succeeds with ~65k, so keep that as a transfer floor.
export const SYSCOIN_DEFAULT_L2_TRANSFER_GAS_LIMIT = 65_000n;
// SYSCOIN: zkSYS RPC currently returns 0 for priority fee suggestions, while
// MetaMask can incorrectly set the whole max fee as the priority fee.
export const SYSCOIN_DEFAULT_L2_PRIORITY_FEE = 5_000_000_000n;
// SYSCOIN: Tanenbaum L1 has ~150s blocks, so viem's 180s receipt
// timeout is too close to the normal block interval for wallet UX.
export const SYSCOIN_L1_RECEIPT_TIMEOUT = 15 * 60_000;

// Fee estimation must still run before the user enters an amount so the UI can
// calculate a spendable native-token maximum. This probe is used for estimation
// only; the submitted withdrawal always uses the amount entered by the user.
export const getSyscoinWithdrawalFeeEstimationAmount = (requestedAmount: bigint) =>
  requestedAmount > 0n ? requestedAmount : 1n;

export const SYSCOIN_BRIDGEHUB_ABI = parseAbi([
  "function getZKChain(uint256 chainId) view returns (address)",
  "function chainAssetHandler() view returns (address)",
  "function l2TransactionBaseCost(uint256 chainId, uint256 gasPrice, uint256 l2GasLimit, uint256 l2GasPerPubdataByteLimit) view returns (uint256)",
  "function requestL2TransactionDirect((uint256 chainId, uint256 mintValue, address l2Contract, uint256 l2Value, bytes l2Calldata, uint256 l2GasLimit, uint256 l2GasPerPubdataByteLimit, bytes[] factoryDeps, address refundRecipient) request) payable returns (bytes32 canonicalTxHash)",
  "function requestL2TransactionTwoBridges((uint256 chainId, uint256 mintValue, uint256 l2Value, uint256 l2GasLimit, uint256 l2GasPerPubdataByteLimit, address refundRecipient, address secondBridgeAddress, uint256 secondBridgeValue, bytes secondBridgeCalldata) request) payable returns (bytes32 canonicalTxHash)",
]);

export const SYSCOIN_L2_BASE_TOKEN_ABI = parseAbi(["function withdraw(address l1Receiver) payable"]);

export const SYSCOIN_L2_ASSET_ROUTER_ABI = parseAbi([
  "function withdraw(bytes32 assetId, bytes assetData) returns (bytes32)",
  "function l2TokenAddress(address l1Token) view returns (address)",
]);

export const SYSCOIN_L2_ASSET_TRACKER_ABI = parseAbi([
  "function initiateL1ToGatewayMigrationOnL2(bytes32 assetId)",
  "function tokenMigratedThisChain(bytes32 assetId) view returns (bool)",
]);

export const SYSCOIN_L2_SYSTEM_CONTEXT_ABI = parseAbi([
  "function currentSettlementLayerChainId() view returns (uint256)",
]);

export const SYSCOIN_ERC20_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address recipient, uint256 amount) returns (bool)",
]);

export const SYSCOIN_L1_NULLIFIER_ABI = parseAbi([
  "function isWithdrawalFinalized(uint256 chainId, uint256 l2BatchNumber, uint256 l2MessageIndex) view returns (bool)",
  "function finalizeDeposit((uint256 chainId, uint256 l2BatchNumber, uint256 l2MessageIndex, address l2Sender, uint16 l2TxNumberInBatch, bytes message, bytes32[] merkleProof) finalizeWithdrawalParams)",
]);

export const SYSCOIN_L1_ASSET_ROUTER_ABI = parseAbi(["function nativeTokenVault() view returns (address)"]);

export const SYSCOIN_L1_NATIVE_TOKEN_VAULT_ABI = parseAbi([
  "function l1AssetTracker() view returns (address)",
  "function assetId(address token) view returns (bytes32)",
  "function originChainId(bytes32 assetId) view returns (uint256)",
]);

export const SYSCOIN_L1_ASSET_TRACKER_ABI = parseAbi([
  "function receiveL1ToGatewayMigrationOnL1((uint256 chainId, uint256 l2BatchNumber, uint256 l2MessageIndex, address l2Sender, uint16 l2TxNumberInBatch, bytes message, bytes32[] merkleProof) finalizeWithdrawalParams)",
]);

export const SYSCOIN_L1_MESSENGER_ADDRESS = "0x0000000000000000000000000000000000008008";
export const SYSCOIN_L1_MESSAGE_SENT_ABI = parseAbi([
  "event L1MessageSent(address indexed sender, bytes32 indexed hash, bytes message)",
]);

export type SyscoinBridgeNetwork = ZkSyncNetwork & Required<Pick<ZkSyncNetwork, "syscoinBridge">>;
export type SyscoinFinalizeWithdrawalParams = {
  chainId: bigint;
  l2BatchNumber: bigint;
  l2MessageIndex: bigint;
  l2Sender: Address;
  l2TxNumberInBatch: number;
  message: Hex;
  merkleProof: readonly Hex[];
};
export type SyscoinAssetRouterWithdrawalMessage = {
  originChainId: bigint;
  assetId: Hex;
  originalCaller: Address;
  l1Receiver: Address;
  l1Token: Address;
  amount: bigint;
  erc20Metadata: Hex;
};

// The original zkSYS recovery logic accepted the legacy 0x6c0960f9 message
// prefix. Current v31 asset-router messages encode AssetRouterBase.finalizeDeposit.
// Keep both formats recoverable while recognizing the canonical v31 selector.
const SYSCOIN_ASSET_ROUTER_WITHDRAWAL_MESSAGE_SELECTORS = new Set(["0x6c0960f9", "0x9c884fd1"]);

type SyscoinRpcProvider = {
  send: (method: string, params: unknown[]) => Promise<any>;
};

type SyscoinLogProofTarget = "l1BatchRoot" | "messageRoot";

export const isSyscoinBridgeNetwork = (network: ZkSyncNetwork): network is SyscoinBridgeNetwork => {
  return !!network.syscoinBridge;
};

export const isSyscoinNativeToken = (tokenAddress: string) => {
  return isAddressEqual(getAddress(tokenAddress), zeroAddress);
};

export const isSyscoinL2BaseToken = (tokenAddress: string) => {
  return isAddressEqual(getAddress(tokenAddress), getAddress(L2_BASE_TOKEN_ADDRESS));
};

export const getSyscoinL2FeeOverrides = (params: { baseFeePerGas?: bigint | null; suggestedMaxFeePerGas: bigint }) => {
  const maxPriorityFeePerGas = SYSCOIN_DEFAULT_L2_PRIORITY_FEE;
  const sequencerMaxFeePerGas =
    params.suggestedMaxFeePerGas > maxPriorityFeePerGas ? params.suggestedMaxFeePerGas : maxPriorityFeePerGas;
  const minimumMaxFeePerGas =
    params.baseFeePerGas !== null && params.baseFeePerGas !== undefined
      ? params.baseFeePerGas + maxPriorityFeePerGas
      : sequencerMaxFeePerGas;

  return {
    maxFeePerGas: sequencerMaxFeePerGas > minimumMaxFeePerGas ? sequencerMaxFeePerGas : minimumMaxFeePerGas,
    maxPriorityFeePerGas,
  };
};

export const buildSyscoinL2BaseTokenWithdrawData = (l1Receiver: Address) => {
  return encodeFunctionData({
    abi: SYSCOIN_L2_BASE_TOKEN_ABI,
    functionName: "withdraw",
    args: [l1Receiver],
  });
};

export const buildSyscoinErc20WithdrawData = (params: {
  assetId: Hex;
  l1Receiver: Address;
  l2Token: Address;
  amount: bigint;
}) => {
  const assetData = encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "address" }],
    [params.amount, params.l1Receiver, params.l2Token]
  );

  return encodeFunctionData({
    abi: SYSCOIN_L2_ASSET_ROUTER_ABI,
    functionName: "withdraw",
    args: [params.assetId, assetData],
  });
};

export const buildSyscoinErc20TransferData = (recipient: Address, amount: bigint) => {
  return encodeFunctionData({
    abi: SYSCOIN_ERC20_ABI,
    functionName: "transfer",
    args: [recipient, amount],
  });
};

export const buildSyscoinTransferTransaction = (params: { recipient: Address; l2Token: Address; amount: bigint }) => {
  const isBaseToken = isSyscoinL2BaseToken(params.l2Token);

  return {
    to: (isBaseToken ? params.recipient : params.l2Token) as Address,
    data: isBaseToken ? undefined : buildSyscoinErc20TransferData(params.recipient, params.amount),
    value: isBaseToken ? params.amount : 0n,
  };
};

export const buildSyscoinWithdrawTransaction = (params: {
  assetId?: Hex | null;
  l1Receiver: Address;
  l2Token: Address;
  amount: bigint;
}) => {
  const isBaseToken = isSyscoinL2BaseToken(params.l2Token);
  if (!isBaseToken && !params.assetId) {
    throw new Error("Asset id is required for Syscoin ERC20 withdrawals");
  }

  return {
    to: (isBaseToken ? L2_BASE_TOKEN_ADDRESS : L2_ASSET_ROUTER_ADDRESS) as Address,
    data: isBaseToken
      ? buildSyscoinL2BaseTokenWithdrawData(params.l1Receiver)
      : buildSyscoinErc20WithdrawData({
          assetId: params.assetId!,
          l1Receiver: params.l1Receiver,
          l2Token: params.l2Token,
          amount: params.amount,
        }),
    value: isBaseToken ? params.amount : 0n,
  };
};

export const buildSyscoinNativeTokenWithdrawTransaction = (params: {
  assetId: Hex;
  l1Receiver: Address;
  l2Token: Address;
  amount: bigint;
}) => {
  // SYSCOIN: kept as a compatibility alias; v31 uses the same asset-id
  // withdrawal path for every non-base ERC20, not only current-chain-native ERC20s.
  return buildSyscoinWithdrawTransaction(params);
};

export const buildSyscoinGatewayMigrationTransaction = (assetId: Hex) => {
  return {
    to: L2_ASSET_TRACKER_ADDRESS as Address,
    data: encodeFunctionData({
      abi: SYSCOIN_L2_ASSET_TRACKER_ABI,
      functionName: "initiateL1ToGatewayMigrationOnL2",
      args: [assetId],
    }),
    value: 0n,
  };
};

export const getSyscoinFinalizeWithdrawalParams = async (
  provider: SyscoinRpcProvider,
  withdrawalHash: Hex,
  chainId: number | bigint,
  withdrawalIndex = 0,
  proofTarget?: SyscoinLogProofTarget
): Promise<SyscoinFinalizeWithdrawalParams> => {
  const receipt = await provider.send("eth_getTransactionReceipt", [withdrawalHash]);
  if (!receipt) throw new Error("Withdrawal transaction is not mined yet");

  const l1MessageSentLogs = (receipt.logs ?? []).flatMap((log: { address: Address; data: Hex; topics: Hex[] }) => {
    if (!isAddressEqual(getAddress(log.address), getAddress(SYSCOIN_L1_MESSENGER_ADDRESS))) return [];
    try {
      const decoded = decodeEventLog({
        abi: SYSCOIN_L1_MESSAGE_SENT_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      return [{ log, args: decoded.args }];
    } catch {
      return [];
    }
  });
  const l1MessageSentLog = l1MessageSentLogs[withdrawalIndex];
  if (!l1MessageSentLog) throw new Error("Withdrawal L1 message log is not available yet");

  const l2ToL1Logs = (receipt.l2ToL1Logs ?? []) as { sender: Address; key: Hex; value: Hex }[];
  const l2ToL1LogIndex = l2ToL1Logs.findIndex(
    (log) =>
      isAddressEqual(getAddress(log.sender), getAddress(SYSCOIN_L1_MESSENGER_ADDRESS)) &&
      log.value.toLowerCase() === l1MessageSentLog.args.hash.toLowerCase()
  );
  if (l2ToL1LogIndex < 0) throw new Error("Withdrawal L2 to L1 log is not available yet");

  const proofParams = proofTarget ? [withdrawalHash, l2ToL1LogIndex, proofTarget] : [withdrawalHash, l2ToL1LogIndex];
  const proof = await provider.send("zks_getL2ToL1LogProof", proofParams);
  if (!proof) throw new Error("Withdrawal proof is not available yet");

  const l2ToL1Log = l2ToL1Logs[l2ToL1LogIndex];
  return {
    chainId: BigInt(chainId),
    l2BatchNumber: BigInt(proof.batchNumber),
    l2MessageIndex: BigInt(proof.id),
    l2Sender: getAddress(`0x${l2ToL1Log.key.slice(-40)}`),
    l2TxNumberInBatch: Number(BigInt(receipt.transactionIndex)),
    message: l1MessageSentLog.args.message as Hex,
    merkleProof: proof.proof as readonly Hex[],
  };
};

export const getSyscoinGatewayMigrationFinalizeParams = async (
  provider: SyscoinRpcProvider,
  migrationHash: Hex,
  chainId: number | bigint
) => {
  // SYSCOIN: L1AssetTracker finalizes on L1, so use the default L1-batch-root
  // proof. MessageRoot proofs are for cross-chain interop verification.
  return await getSyscoinFinalizeWithdrawalParams(provider, migrationHash, chainId);
};

export const parseSyscoinBaseTokenWithdrawalMessage = (message: Hex) => {
  const selector = "0x6c0960f9";
  const packedLength = selector.length + 40 + 64;
  if (!message.toLowerCase().startsWith(selector) || message.length !== packedLength) {
    throw new Error("Unexpected base token withdrawal message");
  }

  const encoded = message.slice(2);
  const l1Receiver = `0x${encoded.slice(8, 48)}` as Address;
  const amount = BigInt(`0x${encoded.slice(48, 112)}`);
  return { l1Receiver: getAddress(l1Receiver), amount };
};

export const parseSyscoinAssetRouterWithdrawalMessage = (message: Hex): SyscoinAssetRouterWithdrawalMessage => {
  const selector = message.slice(0, 10).toLowerCase();
  if (!SYSCOIN_ASSET_ROUTER_WITHDRAWAL_MESSAGE_SELECTORS.has(selector)) {
    throw new Error("Unexpected asset router withdrawal message selector");
  }

  const encoded = message.slice(2);
  const originChainId = BigInt(`0x${encoded.slice(8, 72)}`);
  const assetId = `0x${encoded.slice(72, 136)}` as Hex;
  const transferData = `0x${encoded.slice(136)}` as Hex;
  const [originalCaller, l1Receiver, l1Token, amount, erc20Metadata] = decodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "bytes" }],
    transferData
  );

  return {
    originChainId,
    assetId,
    originalCaller: getAddress(originalCaller),
    l1Receiver: getAddress(l1Receiver),
    l1Token: getAddress(l1Token),
    amount,
    erc20Metadata,
  };
};

export const buildSyscoinErc20SecondBridgeCalldata = (
  l1Token: Address,
  amount: bigint,
  l2Receiver: Address,
  assetId?: Hex
) => {
  const transferData = encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "address" }],
    [l1Token, amount, l2Receiver]
  );

  if (!assetId) return transferData;

  // v31 requires registered assets to identify the canonical origin asset.
  // Legacy address-first data is only safe while an L1-native token is still
  // unregistered and its asset id can be derived from the L1 token address.
  const v31TransferData = encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "address" }],
    [amount, l2Receiver, l1Token]
  );
  return concatHex(["0x01", encodeAbiParameters([{ type: "bytes32" }, { type: "bytes" }], [assetId, v31TransferData])]);
};

export const buildSyscoinTsysDepositRequest = (params: {
  chainId: number | bigint;
  l2Receiver: Address;
  amount: bigint;
  baseCost: bigint;
  l2GasLimit?: bigint;
  l2GasPerPubdataByteLimit?: bigint;
  refundRecipient?: Address;
}) => {
  const l2GasLimit = params.l2GasLimit ?? SYSCOIN_DEFAULT_L2_GAS_LIMIT;
  const l2GasPerPubdataByteLimit = params.l2GasPerPubdataByteLimit ?? SYSCOIN_REQUIRED_L1_TO_L2_GAS_PER_PUBDATA_BYTE;
  const mintValue = params.baseCost + params.amount;

  return {
    chainId: BigInt(params.chainId),
    mintValue,
    l2Contract: params.l2Receiver,
    l2Value: params.amount,
    l2Calldata: "0x" as Hex,
    l2GasLimit,
    l2GasPerPubdataByteLimit,
    factoryDeps: [] as Hex[],
    refundRecipient: params.refundRecipient ?? params.l2Receiver,
  };
};

export const buildSyscoinErc20DepositRequest = (params: {
  chainId: number | bigint;
  l1Token: Address;
  amount: bigint;
  l2Receiver: Address;
  baseCost: bigint;
  sharedBridgeAddress: Address;
  assetId?: Hex;
  l2GasLimit?: bigint;
  l2GasPerPubdataByteLimit?: bigint;
  refundRecipient?: Address;
}) => {
  const l2GasLimit = params.l2GasLimit ?? SYSCOIN_DEFAULT_L2_GAS_LIMIT;
  const l2GasPerPubdataByteLimit = params.l2GasPerPubdataByteLimit ?? SYSCOIN_REQUIRED_L1_TO_L2_GAS_PER_PUBDATA_BYTE;

  return {
    chainId: BigInt(params.chainId),
    mintValue: params.baseCost,
    l2Value: 0n,
    l2GasLimit,
    l2GasPerPubdataByteLimit,
    refundRecipient: params.refundRecipient ?? params.l2Receiver,
    secondBridgeAddress: params.sharedBridgeAddress,
    secondBridgeValue: 0n,
    secondBridgeCalldata: buildSyscoinErc20SecondBridgeCalldata(
      params.l1Token,
      params.amount,
      params.l2Receiver,
      params.assetId
    ),
  };
};

export const encodeSyscoinTsysDeposit = (request: ReturnType<typeof buildSyscoinTsysDepositRequest>) => {
  return encodeFunctionData({
    abi: SYSCOIN_BRIDGEHUB_ABI,
    functionName: "requestL2TransactionDirect",
    args: [request],
  });
};

export const encodeSyscoinErc20Deposit = (request: ReturnType<typeof buildSyscoinErc20DepositRequest>) => {
  return encodeFunctionData({
    abi: SYSCOIN_BRIDGEHUB_ABI,
    functionName: "requestL2TransactionTwoBridges",
    args: [request],
  });
};
