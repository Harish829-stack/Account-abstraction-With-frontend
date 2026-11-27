import { buildChainSeed, getEnabledChainIds, isChainEnabled } from "../src/config/chains-env";

describe("env-driven chains", () => {
  it("parses ENABLED_CHAIN_IDS and ignores whitespace and duplicates", () => {
    expect(getEnabledChainIds({ ENABLED_CHAIN_IDS: " 84532 , 421614,84532" } as any)).toEqual([84532, 421614]);
  });

  it("enables nothing when unset and rejects unknown or invalid ids", () => {
    expect(getEnabledChainIds({} as any)).toEqual([]);
    expect(() => getEnabledChainIds({ ENABLED_CHAIN_IDS: "999999" } as any)).toThrow(/not in chain-catalog/);
    expect(() => getEnabledChainIds({ ENABLED_CHAIN_IDS: "abc" } as any)).toThrow(/invalid/);
  });

  it("only enabled chains are active, with per-chain env applied", () => {
    const env = {
      ENABLED_CHAIN_IDS: "84532",
      CHAIN_84532_RPC_URL: "https://rpc.example/base",
      CHAIN_84532_BUNDLER_URL: "https://bundler.example/base",
      CHAIN_84532_PAYMASTER: "0x0000000000000000000000000000000000000001"
    } as any;
    const seed = buildChainSeed(env);
    const base = seed.find((c) => c.chainId === 84532)!;
    const arb = seed.find((c) => c.chainId === 421614)!;
    expect(base).toMatchObject({ isActive: true, viewOnly: false, rpcUrl: "https://rpc.example/base", bundlerUrl: "https://bundler.example/base" });
    expect(base.contracts.paymaster).toBe("0x0000000000000000000000000000000000000001");
    expect(base.contracts.usdcToken).toBe("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
    expect(arb).toMatchObject({ isActive: false, viewOnly: true, rpcUrl: "", contracts: {} });
    expect(isChainEnabled(421614, env)).toBe(false);
    expect(isChainEnabled(84532, env)).toBe(true);
  });
});
