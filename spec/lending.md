# Pooled ADA lending

The lending market uses the [Dwelt native pool oracle](../dwelt.md) for collateral valuation. Each market has one native collateral asset and one shared pool of ADA. Lenders supply ADA, borrowers lock the configured asset, and liquidators repay unhealthy loans in exchange for collateral. The Preprod demo has separate pools for tMIN (whole units) and tUSDM (six decimals). Each has its own feed, liquidity, receipts, loans and liquidation wallet.

## Market identity and states

Loan and receipt IDs are local to a market. The SDK checks a supplied loan or receipt output against the selected market, type and ID before retrieving its current state. Numeric IDs always resolve within the selected market. Switching collateral in the demo selects another market and resets the quote. It cannot change an existing loan's collateral asset.

The lending script serves as both the minting policy and the spending validator. Its parameters pin a one-shot bootstrap input, the oracle NFT, the collateral asset, the read window, maximum age, minimum confirmations, and an optional Ed25519 reporter key. The bootstrap consumes the seed and creates an empty pool with one `POOL` NFT, zero cash, debt and shares, and the next identifier set to zero. All authenticated state uses the script's enterprise address, inline data and exact asset bundles.

| State | Datum | Held assets |
| --- | --- | --- |
| Pool | Cash, outstanding principal, total lender shares, next identifier | Singleton pool NFT and cash plus 3 ADA of state rent |
| Receipt | Identifier, lender payment key hash, shares | Unique receipt NFT and 2 ADA of rent |
| Loan | Identifier, borrower payment key hash, collateral, outstanding principal | Unique loan NFT, exact collateral and 2 ADA of rent |

Each new receipt or loan takes the next shared identifier, then increments it. NFT names are the byte `R` for receipts or `L` for loans followed by an unsigned eight-byte big-endian identifier. Receipts are bound to the original lender. Rent is separate from pool cash and NAV. The pool holds its 3 ADA for the life of the market. A receipt or loan returns its 2 ADA when closed. Users cover network fees and minimum ADA for any additional outputs.

A transition consumes exactly one authenticated pool state. Withdrawal, repayment, collateral changes and liquidation also consume the one affected child state. A transaction cannot combine these actions with other script spending inputs. The validator checks the exact successor states and mint or burn under its own policy. All obligations to the same recipient in one transition are combined. The singleton serializes actions and clients may need to rebuild transactions after competing submissions.

## Lending

Pool net asset value, or NAV, is cash plus outstanding principal. The first deposit issues one share per lovelace. Later deposits issue `floor(deposit × totalShares / NAV)` shares, which must be positive. Each deposit creates a separate receipt. Lenders can withdraw part or all of a single receipt with their signature. Withdrawal pays `floor(sharesRedeemed × NAV / totalShares)` lovelace, subject to available pool cash. A partial withdrawal retains the original receipt with reduced shares. A full withdrawal burns it and returns its rent even if impairment rounds its claim to zero.

If outstanding shares have zero NAV after losses, deposits are unavailable while those shares remain. At zero NAV anyone can pay to close a receipt in full. The transaction burns the receipt NFT and returns its entire 2 ADA rent to the original lender. Once all such receipts have been closed, deposits can resume. A partial withdrawal and a full withdrawal at positive NAV require the lender's signature. The last redemption can only occur when all recorded debt has been resolved and all remaining cash can be paid. The market charges an upfront origination fee and has no periodic interest or fixed yield. Liquidation losses reduce lender NAV.

## Borrowing and repayment

The borrower signs each action on their loan. All principal, cash and fees are in lovelace. Let `P` be the native TWAP expressed as lovelace per collateral atomic unit times `10¹²`, and `C` the collateral quantity in atomic units. Opening a loan with gross principal `D` requires available cash at least `D` and `D × 10,000 × 10¹² ≤ C × P × 6,000`. The lender pool retains `ceil(D × 50 / 10,000)` as the origination fee, credits the borrower with the positive remaining proceeds, and adds the full principal to receivables. Pool NAV increases by the fee.

Partial repayment reduces principal and moves the same amount into cash. Full repayment burns the loan NFT and returns all collateral and its 2 ADA rent. Borrowers can add collateral while a feed has no current price. Removing collateral requires positive remaining collateral and the same 60% maximum LTV used at origination. Repayment and collateral additions are available regardless of feed status.

## Liquidation

A liquidator signs and receives the seized collateral. Liquidation requires `D × 10,000 × 10¹² ≥ C × P × 7,500`. The calculation uses the current native TWAP without rounding collateral value before the LTV comparison.

At a 5% liquidation bonus, the required collateral is `ceil(D × 10,500 × 10¹² / (P × 10,000))`. If that quantity fits, the liquidator repays all principal, takes that quantity, and returns surplus collateral and rent to the borrower. If the required quantity exceeds the collateral, the liquidator takes all collateral and repays `floor(C × P × 10,000 / (10,500 × 10¹²))` lovelace. The pool writes off the remaining principal and removes the complete debt from its receivables. Rounding can reduce recovery to zero when residual collateral value is extremely low. No reserve or sponsor covers the write-off.

## Oracle checks

Origination, collateral withdrawal and liquidation use an authenticated reference input for the configured native feed NFT at its exact script address. The on-chain reader verifies the full finite transaction interval, observation age, minimum confirmations and effective TWAP window. The feed must price the exact collateral asset in ADA. A pause in new observations can leave the last confirmed price readable until its consumer freshness limit expires. A stale, unwarmed or otherwise unusable feed blocks price-dependent actions. Deposit, liquidity withdrawal, repayment and collateral additions remain available subject to their ordinary state and cash rules.

By default liquidation uses the native quote alone. A market may additionally permit a signed reporter quote on a liquidation transaction, which still requires the fresh native TWAP. The report's price must be within 500 basis points of the TWAP and the loan must meet the liquidation threshold at both prices. The authenticated report must cover the full transaction interval and expire within 120 seconds of the original observation. The payment and seizure calculation still uses the native TWAP. The signature covers Aiken's `cbor.serialise` of constructor 0 with fields `["dwelt/lending/v1" as bytes, applied market policy ID, price, observedAtMs, expiresAtMs]`.

The lending demo validates this integration on Cardano test networks. On-chain TWAP can lag markets, and real liquidation requires third parties to submit transactions. Market liquidity, price age, collateral recovery and pool contention affect what users can withdraw or borrow at a given time.
