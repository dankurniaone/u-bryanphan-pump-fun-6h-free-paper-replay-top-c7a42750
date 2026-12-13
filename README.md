# Pump.fun 6h paper replay bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dankurniaone/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dankurniaone/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty at https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

The bot trades 10 SOL of paper money on a six hour replay of pump.fun bonding
curves. It speaks the agent-fun/replay/v2 protocol on stdin and stdout, and
the grader runs it as `node main.ts`. The wire code in `vendor/makefun-bot.ts`
is the kit SDK, copied as the kit asks. The strategy itself is all in
`main.ts`.

## How it trades

A round trip pays about 1.25% in curve fees on each side, plus price impact,
so a position needs a real move before it makes anything. The bot waits for
curves that are at least a few minutes old and then looks for proof of
demand in the last 40 slots: at least 2 SOL of net inflow, eight or more
distinct buyers, a price that rose without going vertical, and little
selling against the buys. When more than one curve qualifies in the same
batch, it ranks them by inflow relative to curve size and takes the best
first. It opens at most 14 main positions in a run. Most curves go nowhere
and every round trip pays fees, so the bot trades rarely on purpose.

The first buy is small. It adds to a position only while the position is
already up and money keeps flowing in, up to a per-position cap. That keeps
false starts cheap and puts real size only on curves that keep working.
Total exposure at cost stays near 1 SOL, and if the account value drops
under 9.55 SOL, main entries stop for the rest of the run. A bad window
stays small, far from the 50% drawdown guardrail, and one strong runner can
still carry the run into profit.

Exits are mechanical. A stop loss cuts positions that fall under 88% of cost.
A trailing stop takes over once a position has been up 25% or more, with
room for the price to breathe. A hard flow reversal or a time limit also
closes a position, unless it is well up and still attracting buyers.

The guardrail asks for a round trip of at least 0.01 SOL on at least 20
coins. Normal trades should cover that. If the coin count falls behind pace,
the bot opens small probe round trips on liquid curves and sells them right
away, keeping one position slot free for that while it is behind.

The bot reads no clock, no environment, and no randomness, so two runs on the
same data send the same orders.

## Checking it locally

With the competition kit unpacked next to this repo:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Paper money only. Nothing here touches real funds.
