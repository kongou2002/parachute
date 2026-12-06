# Parachute: liquidation cover for perp traders on Solana

Getting liquidated hurts most when you were right: one wick tags your liquidation price, the position is closed, and the price bounces back. Parachute lets a perp trader buy **cover that pays out in full if price touches their liquidation level before expiry**, for a premium of a few percent of their margin.

> Example: long SOL 10x, $1,000 margin, liquidation 9% below. 24h of $1,000 cover costs about $49. If price touches the level, the trader receives $1,000 and can re-enter. If not, they lose only the premium.

Built for the Solana *Perps and Prediction Markets* hackathon.

## How it works

```
 trader ──buy_cover(strike, size, duration)──▶  Parachute program  ◀──deposit/withdraw── LPs
                                                  │  vault (USDC)
 Pyth SOL/USD account ──▶ Go keeper ──update_price┤  every cover is fully collateralised
                              └──settle_cover─────┘  (coverage locked at purchase)
```

* **One market per position.** A cover is a binary "touch" contract: pays `coverage` if SOL ≤ strike (long) or ≥ strike (short) before expiry. It is the YES side of a prediction market on "will my position be liquidated?".
* **LP vault takes the NO side.** LPs deposit USDC and receive vault shares. The vault sells every cover, earns 90–95% of premiums, and pays claims.
* **Always solvent.** Buying a cover locks the full payout in the vault. Locked funds cannot be withdrawn, and the vault refuses to lock more than 30% of NAV.
* **Priced on-chain.** Premium = probability of touching the strike (reflection principle on a log-normal walk, daily vol σ) × 1.25 + 0.4% + utilisation × 2%. It rises as the strike gets closer, the duration longer, or the vault busier. The program computes it; the trader only sets a max premium.
* **Volume-based platform fee.** The platform keeps 10% of each premium from wallets with under $10k lifetime cover, 7.5% from $10k–$100k, and 5% above $100k (tracked per wallet on-chain). The trader pays the same price; heavy traders leave more of the premium to LPs.
* **Permissionless settlement.** Anyone can call `settle_cover` once the on-chain price touches the strike; the Go keeper does it within one tick (~4s).

## Repository

| Path | What |
|---|---|
| `programs/parachute` | Anchor 1.2 program (Rust): vault, LP shares, cover purchase, pricing, settlement, expiry |
| `programs/parachute/tests` | LiteSVM tests of the full flow and the guards |
| `backend` | Go service: reads Pyth's on-chain SOL/USD account, pushes it on-chain, settles and expires covers, serves a small read API |
| `web` | Next.js 16 app: protect a position, see your covers, deposit as LP |
| `web/scripts/e2e.ts` | End-to-end check: buy cover, crash price, verify payout |

## Run it

Prerequisites: Solana CLI, Anchor 1.2, Go 1.22+, Node 20+.

```bash
anchor build
cargo test -p parachute                 # 8 tests: pricing + LiteSVM flows
```

Deploy to devnet (the deployer needs ~2 SOL; get it from https://faucet.solana.com):

```bash
solana program deploy target/deploy/parachute.so \
  --program-id target/deploy/parachute-keypair.json -k .keys/deployer.json -u devnet
cd backend && go build -o bin/ ./cmd/... && \
  ./bin/setup -program $(solana address -k ../target/deploy/parachute-keypair.json) -seed 50000
```

Run the backend and the web app:

```bash
cd backend && PROGRAM_ID=<program id> ORACLE_KEYPAIR=../.keys/deployer.json ./bin/parachute
cd web && cp .env.example .env.local && npm install && npm run dev
```

Open http://localhost:3000, connect a devnet wallet, press **Get 1,000 test USDC**, then protect a position. The demo buttons under the chart shift the oracle price ±11% for 90 seconds so you can watch a payout without waiting for the market.

## Limitations and next steps

* **Oracle trust.** The program trusts a price pushed by the keeper's key (read from Pyth's on-chain account). Next: verify Pyth `PriceUpdateV2` accounts directly in `settle_cover`, and disable demo shocks outside devnet.
* **Touch detection is discrete.** A wick between two keeper ticks is missed. Next: settle against Pyth price updates with publish-time ranges, or use the exchange's own liquidation event.
* **Position is entered by hand.** The trader types their liquidation price. Next: read positions from Phoenix / Jupiter / Drift and buy cover in the same transaction as opening the position.
* **LP risk.** Payouts are correlated: a crash triggers many long covers at once. The utilisation cap and utilisation-based premium limit this, but the vault can still lose money.
* Test USDC is minted by the program's faucet; nothing here uses real funds.
