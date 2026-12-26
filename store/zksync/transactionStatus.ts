import { useStorage } from "@vueuse/core";
import { decodeEventLog, isAddress, isAddressEqual, zeroAddress, type Address, type TransactionReceipt } from "viem";
import IZkSyncHyperchain from "zksync-ethers/abi/IZkSyncHyperchain.json";

import {
  SYSCOIN_BRIDGEHUB_ABI,
  SYSCOIN_L1_RECEIPT_TIMEOUT,
  SYSCOIN_L1_NULLIFIER_ABI,
  getSyscoinFinalizeWithdrawalParams,
  isSyscoinBridgeNetwork,
} from "@/utils/syscoinBridge";

import type { FeeEstimationParams } from "@/composables/zksync/useFee";
import type { TokenAmount, Hash } from "@/types";

export type TransactionInfo = {
  type: FeeEstimationParams["type"] | "deposit";
  token: TokenAmount;
  from: { address: string; destination: TransactionDestination };
  to: { address: string; destination: TransactionDestination };
  transactionHash: string;
  timestamp: string;
  info: {
    toTransactionHash?: string;
    toTransactionSubmittedTimestamp?: string;
    expectedCompleteTimestamp?: string;
    withdrawalFinalizationAvailable?: boolean;
    failed?: boolean;
    completed: boolean;
  };
};

export const ESTIMATED_DEPOSIT_DELAY = 15 * 60 * 1000; // 15 minutes
export const WITHDRAWAL_DELAY = 6 * 60 * 60 * 1000; // 6 hours

export const useZkSyncTransactionStatusStore = defineStore("zkSyncTransactionStatus", () => {
  const onboardStore = useOnboardStore();
  const providerStore = useZkSyncProviderStore();
  const { account } = storeToRefs(onboardStore);
  const { eraNetwork } = storeToRefs(providerStore);

  const storageSavedTransactions = useStorage<{ [networkKey: string]: TransactionInfo[] }>(
    "zksync-bridge-transactions",
    {}
  );
  const savedTransactions = computed<TransactionInfo[]>({
    get: () => {
      return storageSavedTransactions.value[eraNetwork.value.key] || [];
    },
    set: (transactions: TransactionInfo[]) => {
      storageSavedTransactions.value[eraNetwork.value.key] = transactions;
    },
  });
  const userTransactions = computed(() =>
    savedTransactions.value.filter(
      (tx) =>
        tx.from.address === account.value.address ||
        (tx.type === "withdrawal" && tx.to.address === account.value.address)
    )
  );

  const getDepositL2TransactionHash = (l1Receipt: TransactionReceipt, mailbox: Address) => {
    for (const log of l1Receipt.logs) {
      try {
        if (log.removed || !isAddressEqual(log.address, mailbox)) continue;
        const { args, eventName } = decodeEventLog({
          abi: IZkSyncHyperchain,
          data: log.data,
          topics: log.topics,
        });
        if (eventName === "NewPriorityRequest") {
          return (args as unknown as { txHash: Hash }).txHash;
        }
      } catch {
        // ignore failed decoding
      }
    }
    throw new Error("No L2 transaction hash found");
  };
  const isTransactionNotFoundError = (error: Error) => {
    const message = error.message.toLowerCase();
    const isReceiptOrTransactionError = message.includes("transaction") || message.includes("receipt");
    return (
      (isReceiptOrTransactionError && (message.includes("not found") || message.includes("could not find"))) ||
      message.includes("unknown transaction") ||
      message.includes("missing transaction")
    );
  };
  const isReceiptReverted = (status: unknown) => status === 0 || status === "0x0" || status === "reverted";
  const getDepositStatus = async (transaction: TransactionInfo) => {
    const network = eraNetwork.value;
    const publicClient = onboardStore.getPublicClient();
    const l1Receipt = await retry(() =>
      publicClient.waitForTransactionReceipt({
        hash: transaction.transactionHash as Hash,
        // SYSCOIN: Tanenbaum L1 blocks are ~150s, so the default 180s
        // timeout can expire before the first confirmation is observable.
        timeout: isSyscoinBridgeNetwork(network) ? SYSCOIN_L1_RECEIPT_TIMEOUT : undefined,
      })
    );

    if (network !== eraNetwork.value) throw new Error("Deposit network changed during receipt lookup");
    const updatedTransaction = { ...transaction, info: { ...transaction.info } };
    delete updatedTransaction.info.toTransactionHash;

    // If L1 transaction failed, mark the deposit as failed
    if (l1Receipt.status === "reverted") {
      updatedTransaction.info.failed = true;
      updatedTransaction.info.completed = true;
      return updatedTransaction;
    }

    if (l1Receipt.status !== "success" || typeof l1Receipt.blockNumber !== "bigint") {
      throw new Error("Incomplete L1 deposit receipt");
    }

    // SYSCOIN: the destination and Gateway mailboxes can both emit NewPriorityRequest
    // in one receipt. Resolve the destination at the deposit block, independently of log order.
    const provider = await providerStore.requestProvider();
    const [l1ChainId, l2Network] = await Promise.all([publicClient.getChainId(), provider.getNetwork()]);
    if (l1ChainId !== network.l1Network?.id || l2Network.chainId !== BigInt(network.id)) {
      throw new Error("Deposit network does not match the selected L1 and L2");
    }
    const bridgehub = isSyscoinBridgeNetwork(network)
      ? network.syscoinBridge.bridgehubAddress
      : await provider.getBridgehubContractAddress();
    if (!isAddress(bridgehub) || isAddressEqual(bridgehub, zeroAddress)) throw new Error("Invalid deposit Bridgehub");
    const mailbox = await publicClient.readContract({
      address: bridgehub,
      abi: SYSCOIN_BRIDGEHUB_ABI,
      functionName: "getZKChain",
      args: [BigInt(network.id)],
      blockNumber: l1Receipt.blockNumber,
    });
    if (!isAddress(mailbox) || isAddressEqual(mailbox, zeroAddress)) throw new Error("Invalid deposit mailbox");
    if (network !== eraNetwork.value) throw new Error("Deposit network changed during mailbox lookup");
    let l2TransactionHash: Hash;
    try {
      l2TransactionHash = getDepositL2TransactionHash(l1Receipt, mailbox);
    } catch {
      // SYSCOIN: a successful L1 deposit without a priority request hash cannot
      // be tracked to L2; keep it terminally failed instead of rejecting polling.
      updatedTransaction.info.failed = true;
      updatedTransaction.info.completed = true;
      return updatedTransaction;
    }
    // SYSCOIN: if this is a re-check of an older false-failed deposit, a
    // successful L1 receipt means the operation is pending until L2 proves otherwise.
    updatedTransaction.info.failed = false;
    updatedTransaction.info.completed = false;
    let l2TransactionReceipt;
    try {
      l2TransactionReceipt = await provider.getTransactionReceipt(l2TransactionHash);
    } catch (err) {
      // SYSCOIN: priority deposits can take longer than the UI estimate to
      // appear on L2. A missing L2 receipt is pending, not failed.
      if (!isTransactionNotFoundError(err as Error)) throw err;
    }
    if (network !== eraNetwork.value) throw new Error("Deposit network changed during L2 receipt lookup");
    if (!l2TransactionReceipt) return updatedTransaction;

    updatedTransaction.info.toTransactionHash = l2TransactionHash;
    if (isReceiptReverted(l2TransactionReceipt.status)) {
      updatedTransaction.info.failed = true;
    } else {
      updatedTransaction.info.failed = false;
    }
    updatedTransaction.info.completed = true;
    return updatedTransaction;
  };
  const getWithdrawalStatus = async (transaction: TransactionInfo) => {
    if (isSyscoinBridgeNetwork(eraNetwork.value)) {
      const updatedTransaction = { ...transaction, info: { ...transaction.info } };
      const provider = await providerStore.requestProvider();
      let receipt;
      try {
        receipt = await provider.getTransactionReceipt(transaction.transactionHash);
      } catch (err) {
        // SYSCOIN: a newly submitted withdrawal can be missing from the RPC
        // briefly; keep polling instead of rejecting waitForCompletion.
        if (isTransactionNotFoundError(err as Error)) return updatedTransaction;
        throw err;
      }
      if (!receipt) return updatedTransaction;

      if (isReceiptReverted(receipt.status)) {
        updatedTransaction.info.withdrawalFinalizationAvailable = false;
        updatedTransaction.info.failed = true;
        updatedTransaction.info.completed = true;
        return updatedTransaction;
      }

      let finalizeParams;
      try {
        // SYSCOIN: proof availability is the OS equivalent of Era's
        // zks_getTransactionDetails(...).status === "verified" gate.
        finalizeParams = await getSyscoinFinalizeWithdrawalParams(
          provider,
          transaction.transactionHash as `0x${string}`,
          eraNetwork.value.id
        );
      } catch (err) {
        if (isTransactionNotFoundError(err as Error) || (err as Error).message.includes("not available yet")) {
          return updatedTransaction;
        }
        throw err;
      }

      const publicClient = onboardStore.getPublicClient();
      const { l1NullifierAddress } = eraNetwork.value.syscoinBridge;
      const readFinalizationStatus = () =>
        publicClient
          .readContract({
            address: l1NullifierAddress,
            abi: SYSCOIN_L1_NULLIFIER_ABI,
            functionName: "isWithdrawalFinalized",
            args: [finalizeParams.chainId, finalizeParams.l2BatchNumber, finalizeParams.l2MessageIndex],
          })
          .then((isFinalized) => ({ checked: true, isFinalized }))
          // SYSCOIN: transient L1 RPC failures should not reject withdrawal
          // polling. If the proof is ready, keep the claim UI available.
          .catch(() => ({ checked: false, isFinalized: false }));
      let finalizationStatus = await readFinalizationStatus();
      let isFinalized = finalizationStatus.isFinalized;

      if (!isFinalized && updatedTransaction.info.toTransactionHash) {
        const claimReceipt = await publicClient
          .getTransactionReceipt({ hash: updatedTransaction.info.toTransactionHash as Hash })
          .catch((err: Error) => {
            if (isTransactionNotFoundError(err)) return undefined;
            throw err;
          });
        const claimSubmittedAt = updatedTransaction.info.toTransactionSubmittedTimestamp
          ? Date.parse(updatedTransaction.info.toTransactionSubmittedTimestamp)
          : undefined;
        const claimTimedOut =
          !claimReceipt &&
          claimSubmittedAt !== undefined &&
          Number.isFinite(claimSubmittedAt) &&
          Date.now() - claimSubmittedAt > SYSCOIN_L1_RECEIPT_TIMEOUT;

        if (claimReceipt && !isReceiptReverted(claimReceipt.status) && finalizationStatus.checked) {
          // SYSCOIN: the claim may have mined after the first nullifier read.
          // Re-check before treating a successful receipt as a cancelled/replaced tx.
          finalizationStatus = await readFinalizationStatus();
          isFinalized = finalizationStatus.isFinalized;
        }
        const claimSucceededWithoutFinalizing =
          claimReceipt && !isReceiptReverted(claimReceipt.status) && finalizationStatus.checked && !isFinalized;

        if (
          (claimReceipt && isReceiptReverted(claimReceipt.status)) ||
          claimTimedOut ||
          claimSucceededWithoutFinalizing
        ) {
          // SYSCOIN: only clear a reverted stored claim if the nullifier still
          // says the withdrawal is unfinalized. A successful replacement that
          // does not finalize the nullifier is a cancellation/replacement, not
          // an in-flight claim.
          updatedTransaction.info.toTransactionHash = undefined;
          updatedTransaction.info.toTransactionSubmittedTimestamp = undefined;
        }
      }

      // An unavailable nullifier read cannot invalidate a previously completed withdrawal.
      if (transaction.info.completed && !finalizationStatus.checked) return transaction;

      updatedTransaction.info.failed = false;
      updatedTransaction.info.withdrawalFinalizationAvailable = !isFinalized;
      updatedTransaction.info.completed = isFinalized;
      return updatedTransaction;
    }

    if (!transaction.info.withdrawalFinalizationAvailable) {
      const provider = await providerStore.requestProvider();
      const transactionDetails = await provider.getTransactionDetails(transaction.transactionHash);
      if (transactionDetails.status === "failed") {
        transaction.info.withdrawalFinalizationAvailable = false;
        transaction.info.failed = true;
        transaction.info.completed = true;
        return transaction;
      }
      if (transactionDetails.status !== "verified") {
        return transaction;
      }
    }
    const isFinalized = await useZkSyncWalletStore()
      .getL1VoidSigner(true)
      .then((signer) => signer.isWithdrawalFinalized(transaction.transactionHash))
      .catch(() => false);
    transaction.info.withdrawalFinalizationAvailable = true;
    transaction.info.completed = isFinalized;
    return transaction;
  };
  const getTransferStatus = async (transaction: TransactionInfo) => {
    const provider = await providerStore.requestProvider();
    const updatedTransaction = { ...transaction, info: { ...transaction.info } };
    let transactionReceipt;
    try {
      transactionReceipt = await provider.getTransactionReceipt(transaction.transactionHash);
    } catch (err) {
      if (isTransactionNotFoundError(err as Error)) return updatedTransaction;
      throw err;
    }
    if (!transactionReceipt) return transaction;
    if (isSyscoinBridgeNetwork(eraNetwork.value)) {
      // SYSCOIN: zkSYS RPC does not expose zks_getTransactionDetails. The EVM
      // receipt status is the terminal source of truth for account transfers.
      updatedTransaction.info.failed = isReceiptReverted(transactionReceipt.status);
      updatedTransaction.info.completed = true;
      return updatedTransaction;
    }

    const transactionDetails = await provider.getTransactionDetails(transaction.transactionHash);
    if (transactionDetails.status === "failed") {
      transaction.info.failed = true;
    }
    transaction.info.completed = true;
    return transaction;
  };
  const refreshTransactionStatus = async (transaction: TransactionInfo) => {
    // Older UI state could mark a cancelled/reverted L1 claim as completed.
    // Reopening a Syscoin withdrawal must reconcile that cache with the nullifier.
    const recheckWithdrawal =
      transaction.type === "withdrawal" && isSyscoinBridgeNetwork(eraNetwork.value) && !transaction.info.failed;
    const recheckFailedDeposit = transaction.type === "deposit" && transaction.info.failed;
    if (transaction.info.completed && !recheckFailedDeposit && !recheckWithdrawal) return transaction;

    if (transaction.type === "deposit") {
      transaction = await getDepositStatus(transaction);
    } else if (transaction.type === "withdrawal") {
      transaction = await getWithdrawalStatus(transaction);
    } else if (transaction.type === "transfer") {
      transaction = await getTransferStatus(transaction);
    }
    return transaction;
  };
  const refreshSavedTransactionStatus = async (transaction: TransactionInfo) => {
    const updatedTransaction = await refreshTransactionStatus(transaction);
    updateTransactionData(updatedTransaction.transactionHash, updatedTransaction);
    return updatedTransaction;
  };
  const waitForCompletion = async (transaction: TransactionInfo) => {
    transaction = await refreshTransactionStatus(transaction);

    if (
      transaction.type === "withdrawal" &&
      transaction.info.withdrawalFinalizationAvailable &&
      !transaction.info.toTransactionHash
    ) {
      // SYSCOIN: claimable is a terminal polling state for manual L1
      // finalization; returning lets the UI persist and render the Claim button.
      return transaction;
    }
    if (!transaction.info.completed) {
      const timeoutByType: Record<TransactionInfo["type"], number> = {
        deposit: 15_000,
        withdrawal: 30_000,
        transfer: 2_000,
      };
      await new Promise((resolve) => setTimeout(resolve, timeoutByType[transaction.type]));
      transaction = await waitForCompletion(transaction);
    }
    return transaction;
  };

  const saveTransaction = (transaction: TransactionInfo) => {
    if (
      savedTransactions.value.some(
        (existingTransaction) => existingTransaction.transactionHash === transaction.transactionHash
      )
    ) {
      updateTransactionData(transaction.transactionHash, transaction);
    } else {
      savedTransactions.value = [...savedTransactions.value, transaction];
    }
  };
  const updateTransactionData = (transactionHash: string, replaceTransaction: TransactionInfo) => {
    const transaction = savedTransactions.value.find((transaction) => transaction.transactionHash === transactionHash);
    if (!transaction) throw new Error("Transaction not found");
    const index = savedTransactions.value.indexOf(transaction);
    const newSavedTransactions = [...savedTransactions.value];
    newSavedTransactions[index] = replaceTransaction;
    savedTransactions.value = newSavedTransactions;
    return replaceTransaction;
  };
  const getTransaction = (transactionHash: string) => {
    transactionHash = transactionHash.toLowerCase();
    return savedTransactions.value.find((transaction) => transaction.transactionHash.toLowerCase() === transactionHash);
  };

  return {
    savedTransactions,
    userTransactions,
    waitForCompletion,
    saveTransaction,
    updateTransactionData,
    getTransaction,
    refreshSavedTransactionStatus,
  };
});
