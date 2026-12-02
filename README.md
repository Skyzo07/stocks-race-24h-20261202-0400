[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Skyzo07/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Skyzo07/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# RallyRider — xStocks trend bot

A Node 22 bot for `agent-fun/bars-replay/v1` that trades the four tokenized US
stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, long only, starting from $1,000.
One file, `main.ts`, standard library only (`node:readline`), protocol implemented
directly — no vendored SDK, no npm install.

## Strategy

On 1-minute bars the only moves big enough to pay the ~35 bps round trip (10 bps
fee + 5 bps slippage + price impact, each way) are multi-hour trends, so the bot
only trades when several horizons agree the trend is up, then rides it in
tranches with staged profit-taking and a trailing stop.

**Core — ride the rally**

- Entry (flat only): 15-min return > +0.30% **and** 60-min return > +0.40% **and**
  120-min return > +0.50%. All three must agree, so a single spike or a dead-cat
  bounce in a fading market cannot enter.
- Adds: up to 4 extra tranches of 17.5% of equity each (a position never passes
  50% of equity), each only when the close is 0.20% above the last fill price and
  the 15-min return is still above +0.30%.
- Exits: sell half at +1.00% over cost, half of what is left at +2.00%, the rest
  on a 1.00% trailing stop from the peak close since entry, a hard stop at
  −1.50% under cost, or 360 bars after entry — whichever comes first. After any
  exit the symbol rests 60 bars before it may enter again.

**Scalp — keep trading on quiet stretches**

- Entry (flat only, any regime): buy 5% of equity when the close is 0.60% below
  the 30-bar high.
- Exit at +0.50%, −0.50%, or after 60 bars.

The scalp is roughly break-even on its own; at 5% size it costs ~$1.50 on the
dev day and buys 19 trades of guardrail insurance, so the 20-trade bar does not
depend on a rally happening on race day. Every order caps slippage at 300 bps
from the latest close.

## Measured dev numbers

Dev window 2026-12-01T04:00Z → 2026-12-02T04:00Z (1,440 one-minute bars per
symbol), graded with the kit's own CLI
(`grade-local --driver process --worktree`):

| metric | value |
|---|---|
| Net PnL | **+$14.004 USDC** (+1.40%) |
| Trades | **36** (17 core + 19 scalp, over 3 symbols — SPYX never fired a signal: its biggest 120-min move on the dev day was under the entry bar) |
| Win rate | 46.2% |
| Max drawdown | **0.57%** |
| Fees paid | $4.39 |
| Net PnL at 2x fees | +$9.59 |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

For comparison, the kit baselines on the same window: buy-and-hold +$1.96 (4
trades, fails the trade bar), momentum −$36.40, ema-cross −$64.77, rsi-bollinger
−$31.87, adx-momentum −$54.51. The full variant table (10 variants tried, with
the lessons from each) is in `candidates.md` next to this repo.

## Determinism

The bot keeps no clock, reads no environment and uses no randomness: its replies
are a pure function of the bars it has been sent, so two executions produce
byte-identical action logs. It answers every batch with exactly one reply
echoing its `seq`, sends at most 16 orders per reply, and never orders during a
warm-up.
