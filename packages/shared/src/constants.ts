/** cNGN on Base mainnet (canonical deployment). */
export const CNGN_BASE_MAINNET = "0x46C85152bFe9f96829aA94755D9f915F9B10EF5F" as const;

/**
 * Base Sepolia has no single public cNGN deployment — set `CNGN_ADDRESS` in `.env`
 * to your mock ERC-20 from `Deploy.s.sol`. This constant is documentation-only.
 */
export const CNGN_REQUIRES_ENV_ON_SEPOLIA = true;

export const CHAIN_ID_BASE = 8453;
export const CHAIN_ID_BASE_SEPOLIA = 84532;

export const PAYCREST_DEFAULT_BASE_URL = "https://api.paycrest.io/v2";
export const PAYCREST_NETWORK = "base";
export const PAYCREST_TOKEN_CNGN = "cNGN";
export const PAYCREST_FIAT_NGN = "NGN";

export type ChainConfig = {
  chainId: number;
  cngnAddress: `0x${string}`;
  defaultRpcUrl: string;
};

const DEFAULT_RPC: Record<number, string> = {
  [CHAIN_ID_BASE]: "https://mainnet.base.org",
  [CHAIN_ID_BASE_SEPOLIA]: "https://sepolia.base.org"
};

export function getChainConfig(chainId: number): ChainConfig {
  const envCngn = process.env.CNGN_ADDRESS as `0x${string}` | undefined;

  if (chainId === CHAIN_ID_BASE) {
    return {
      chainId,
      cngnAddress: envCngn ?? (CNGN_BASE_MAINNET as `0x${string}`),
      defaultRpcUrl: DEFAULT_RPC[CHAIN_ID_BASE]!
    };
  }

  if (!envCngn) {
    throw new Error(
      `CNGN_ADDRESS is required for chain ${chainId}. Base Sepolia has no baked-in cNGN; use the mock token address from your deployment.`
    );
  }

  return {
    chainId,
    cngnAddress: envCngn,
    defaultRpcUrl: DEFAULT_RPC[chainId] ?? DEFAULT_RPC[CHAIN_ID_BASE_SEPOLIA]!
  };
}
