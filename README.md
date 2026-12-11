# Pump.fun Paper Sprint — momentum scalp bot

[![competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Devfina05/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Devfina05/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the make.fun competition
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).

**Paper only.** The bot answers the `agent-fun/replay/v2` harness
(hello / batch / done JSON lines on stdin/stdout, one reply per batch) with
buy/sell orders against paper SOL. It never touches a wallet, a network, or
real funds.

## Strategy

- Tracks every mint's recent trade flow: distinct buyers, buy/sell volume,
  largest single trade, creator share, and price path over rolling
  2/5/15-minute windows (event timestamps are the only clock).
- Enters only liquid, broadly bought curves in a non-parabolic uptrend:
  real-reserve floor, many distinct buyers, buy volume dominating sell
  volume, no single wallet or the creator dominating, no large recent
  sell, completed curves skipped.
- Sizes small (roughly 0.016–0.045 SOL, always inside the per-reply
  1%-of-real-reserve cap, at most 5 open positions), so a rug costs little
  and drawdown stays far below the 50% guardrail against 10 SOL capital.
- Exits fast, because dev-window spikes are brief: stop-loss, partial
  take-profit then a tight trailing stop, flow-fade and large-dump exits,
  near-completion exit, and short time stops. One tranche add into a
  winner whose flow stays buy-dominated. Slippage bounds are sane
  (700 bps buys, 800–1500 bps sells), never wide open.
- Pacing guard for the guardrails (round trips ≥ 0.01 SOL on ≥ 20 distinct
  mints, max drawdown ≤ 50%): entry filters relax on a schedule if
  completed-plus-open round trips fall behind, open right up late if still
  short of 20, new entries stop near the end of the six-hour window, and
  everything is sold before it ends.
- Deterministic: no clock, environment, or `Math.random` reads; the same
  replay produces byte-identical replies (verified locally, two runs).

## Honest expectation

Breakeven-or-worse. After ~1.25% curve fees each way plus transaction
fees, most pump.fun paper bots finish at or below zero; on four 6-hour
slices of the kit's dev window a local replay simulator put this bot at
roughly −0.04 SOL per slice with 19–23 distinct round trips and max
drawdown under 0.6%. It is built to lose slowly, meet the guardrails, and
keep upside if momentum persists — not to promise a profit.

## Run / verify

```sh
node main.ts --verify   # local self-test of the window maths and pacing
node main.ts            # speaks the replay protocol on stdin/stdout
```

`main.ts` is the entrypoint (Node 22+ type-stripping, zero dependencies);
`vendor/makefun-bot.ts` is the wire shim. MIT licensed.
