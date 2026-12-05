import { ZKSYS_L1_REGISTRY_BRIDGE_ABI, ZKSYS_MEMBERSHIP_REGISTRY_ABI } from "@/data/abis/zksysEarnAbi";

export default () => {
  const earn = useZkSysEarnStore();
  const onboard = useOnboardStore();
  const { selectedNetwork } = storeToRefs(useNetworkStore());
  const { result, error, execute, reset } = usePromise(
    async () => {
      const contracts = earn.earnContracts;
      if (!contracts) return;
      const l1 = onboard.getPublicClient();
      const bridge = await earn.getEarnPublicClient().readContract({
        address: contracts.membershipRegistry,
        abi: ZKSYS_MEMBERSHIP_REGISTRY_ABI,
        functionName: "l1RegistryBridge",
      });
      return Promise.all([
        l1.readContract({ address: bridge, abi: ZKSYS_L1_REGISTRY_BRIDGE_ABI, functionName: "seniorityLevel1Bps" }),
        l1.readContract({ address: bridge, abi: ZKSYS_L1_REGISTRY_BRIDGE_ABI, functionName: "seniorityLevel2Bps" }),
      ]);
    },
    { cache: 300_000 }
  );

  const refresh = (force = false) => execute({ force }).catch(() => undefined);
  watch(
    () => selectedNetwork.value.key,
    () => {
      reset();
      refresh();
    },
    { immediate: true, flush: "sync" }
  );

  onScopeDispose(reset);

  const label = computed(() => {
    if (error.value) return "Unavailable";
    if (!result.value) return "…";
    const [first, second] = result.value;
    if (first === 0 && second === 0) return "Off";
    return `Tier 1 +${first / 100}% · Tier 2 +${second / 100}%`;
  });
  return { label, refresh };
};
