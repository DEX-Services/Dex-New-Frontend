// The platform's deposit allowlist: which (asset, chain) combinations are
// permitted at all. This is a product/compliance restriction, independent of
// which chains actually have a working on-chain listener today (only
// Avalanche has one — see Dex-Backend's internal/chain.Listener) — the
// allowlist says what's ALLOWED to be offered; TransferDialog additionally
// checks isChainLive() before letting a deposit actually submit.
//
// - BI2XUSD and BI2X: Avalanche only. Both are the platform's own assets with
//   no independent existence on any other chain (BI2XUSD is pegged 1:1 to
//   USDT internally; BI2X only trades on this exchange) — allowing them on
//   BEP20/ERC20/etc. would create a token that doesn't actually exist there.
// - USDT and USDC: real, widely-bridged stablecoins, allowed across the
//   chains they actually circulate on.
export type Chain = "BEP20" | "ERC20" | "AVAX" | "TON" | "TRC20" | "Polygon" | "Arbitrum";
export type DepositAsset = "USDT" | "USDC" | "BI2XUSD" | "BI2X";

export const ALL_CHAINS: Chain[] = ["BEP20", "ERC20", "AVAX", "TON", "TRC20", "Polygon", "Arbitrum"];

export const DEPOSIT_ALLOWLIST: Record<DepositAsset, Chain[]> = {
  BI2XUSD: ["AVAX"],
  BI2X: ["AVAX"],
  USDT: ["BEP20", "ERC20", "AVAX", "TON", "TRC20", "Polygon", "Arbitrum"],
  USDC: ["BEP20", "ERC20", "AVAX", "TON", "TRC20", "Polygon", "Arbitrum"],
};

export const DEPOSIT_ASSETS = Object.keys(DEPOSIT_ALLOWLIST) as DepositAsset[];

export function chainsFor(asset: string): Chain[] {
  return DEPOSIT_ALLOWLIST[asset as DepositAsset] ?? [];
}

export function isDepositAllowed(asset: string, chain: string): boolean {
  return chainsFor(asset).includes(chain as Chain);
}

// isDepositLive: of the allowed (asset, chain) combinations above, which one
// this build can actually submit a real on-chain deposit for right now.
//
// Only ONE combination is real: USDC on Avalanche, via the deployed
// DexVault contract + Dex-Backend's chain.Listener (see internal/chain).
// Every other allowed combination — including BI2XUSD/BI2X on Avalanche
// itself — has no deployed contract or listener behind it yet.
//
// USDT on Avalanche specifically: Dex-Backend's listener and
// DexVault.depositToken itself both now support it in principle (as of
// the chain-listener token-labeling fix), and a real USDT test token
// address is configured (VITE_USDT_ADDRESS) — but the deployed DexVault
// contract's own supportedTokens(usdtAddress) still returns false
// on-chain (confirmed directly via eth_call), so depositToken would
// revert "token not supported" if submitted. Flip this to true only
// once the vault owner has actually called
// setSupportedToken(usdtAddress, true) on-chain — that's a real
// transaction nothing in this codebase can submit on its own.
//
// Keeping this as a single pair-level check (not a per-chain flag) means
// turning on the next real combination later — say BI2XUSD on Avalanche,
// once a BI2XUSD-specific vault path exists — is adding one line here, not
// restructuring this function's shape.
export function isDepositLive(asset: string, chain: string): boolean {
  return asset === "USDC" && chain === "AVAX";
}
