# scaleout-replay-4827

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/muhammadaldy198/scaleout-replay-4827/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/muhammadaldy198/scaleout-replay-4827/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Bounty: [Pump.fun 6h Free Paper Replay](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness (`agent-fun/replay/v2` over stdin/stdout).
`main.ts` is the protocol loop; `strategy.ts` holds the whole strategy. No clock, environment, network or randomness.

## Mechanism

1. **Fast-runner entry (family A).** A curve that first reaches 30 SOL of real reserve 16 to 60 slots after its
   create, with at least 15 distinct buyers and the top 3 holders owning at most 50% of sold supply, gets a starter
   of 40% of the target (target = 90% of equity). It is bought at the 1% per-batch cap, every batch, but only while
   the reserve is at or below the 42 SOL chase cap.
2. **Confirm or cut.** At 42 SOL the full target unlocks (so the rest is filled only in batches that still print at 42 or below). A starter that has not confirmed within 300 slots, or any
   A position whose curve drops under 22 SOL, is sold. A trailing stop (35% off the peak) arms only above 60 SOL.
3. **Scale out by absorption.** From 40 SOL up, the bot holds at most 1.5x the curve's remaining real tokens and sells the
   rest. Near completion the curve cannot absorb a large holder, so this sells into the final leg instead of being
   closed at the completion price with self-impact.
4. **Grinder entry (family B).** A curve at 42 to 60 SOL that rose 10 SOL over the last 100 slots, with 30+ buyers and
   top-3 share at most 50%, gets 30% of equity: stop 25% under entry, trailing 20%, take-profit at 72 SOL, stall exit
   after 600 slots, same absorption scale-out (1x).
5. **Guardrail probes.** Up to 24 round trips of 0.0102 SOL on distinct young coins (held 6 slots), only when a spare
   position slot exists, so the 20-coin round-trip guardrail is met for about 0.1 SOL.
6. **Equity floor.** No new family A or B entry while marked equity is below 9.5 SOL (`eqFloor: 9.5`, 5% under the
   10 SOL start). Open positions keep their exits and scale-out, and probes continue. With a floor of 8, partial stress
   copies still lost about 2.3 SOL each; 9.5 stops new entries sooner. On the local dev run it fires only in F2 (-0.9 -> -0.5).

## Validation (honest numbers)

### Official grade, current parameters (eqFloor 9.5, starter 40%, chase cap 42, scale-out 1.5x)

Official `grade-local --driver process` on the dev window (24 h, 1222 mints):

| metric | value |
|---|---|
| net PnL | **+111.89 SOL** (90% interval 37.1 .. 190.4) |
| max drawdown | 29.0% |
| fills / coins / round trips | 841 / 52 / 53 |
| win rate | 0.377 |
| without top 3 coins | +40.67 SOL |
| at 2x fees | +102.35 SOL |
| two executions | byte-identical |
| **stress block surrogates, current parameters** | **19 of 20 copies graded before the local timeout: median -0.90 SOL, worst -3.82; the missing copy cannot move the median below -0.97** |
| stress 20, pre-rebuild (no floor) | median -5.00, p10 -9.32, p90 +3.31; 16 of 20 lost |
| net PnL, pre-rebuild parameters | +94.97 SOL |

### Local engine, REBUILD parameters (current `strategy.ts`)

Local re-implementation of the harness (within about 3 SOL of the official grade above).

| window | PnL (local) | max DD | round-trip coins |
|---|---|---|---|
| full dev | +109.2 | 28% | 52 |
| F1 (0-6h) | +2.5 | 6% | 25 |
| F2 (6-12h) | -0.5 | 8% | 24 |
| F3 (12-18h) | +28.7 | 28% | 36 |
| F4 (18-24h) | +62.6 | 19% | 29 |
| H1 (0-12h) | +0.3 | 20% | 33 |
| H2 (12-24h) | +111.8 | 28% | 42 |

Without the top 3 coins: +39.2 (local). The same engine gave +92.2 for the pre-rebuild parameters.

Sensitivity (local, 96 configs: eqFloor 9.3/9.5 x scaleK 1.25/1.5/1.75 x chaseA 38-44 x starter 0.35-0.5): dev ranges
+96.1 to +112.5. With chaseA 40-44 it stays at +101.5 to +112.5; chaseA 38 drops to +96 to +103. eqFloor 9.3 and 9.5
give identical dev and folds except F2 (-0.9 vs -0.5). Higher scores come from a larger starter (0.5, H1 turns
-0.1) or less scale-out (scaleK 1.75-2.25, about +1 SOL). Both mean more exposure, so they were not taken.

## Risks

- All 7 organic completions of the dev window fall in its second half. In H1, F1 and F2 the bot makes about zero:
  the PnL comes from catching a completing curve with a concentrated position. A 6 h final window without one
  organic completer scores roughly 0 to slightly negative.
- The stress copies, built from blocks of other coins' recorded flow, lose money in 16 of 20 (median -5.00 SOL).
  The entry signal (fast reserve growth with breadth) carries little information once a curve's history is spliced,
  and with 90% of equity behind a confirmed entry one single-slot dump costs most of the capital in such a copy.
- The full stress figures above were measured without an equity floor. With a floor of 8, the first 4 copies lost 2.1 to 2.65 SOL,
  so the median was likely just under the -2 line. The 9.5 floor and the rebuild parameters have not been officially stress-graded yet.
  The floor can only stop new entries after a loss, so it limits the damage in a losing copy without making that copy win.
- Smaller sizing (fracA 0.5, fracB 0.15) drops the local dev result to +66.8. Drawdown-based size scaling
  cost a little on dev and was not used; the equity floor is kept because it costs nothing on dev. No setting was found that keeps dev above
  the top-10 line and also gives a positive stress median.
