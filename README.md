# nonogram-solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/bjc2006429-oss/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/bjc2006429-oss/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram solver that answers a whole set of 10 puzzles in one run. It combines exact line solving (forward/backward dynamic programming over each row and column) with full probing and depth-first backtracking, all budgeted by work — never by the clock — so two runs on the same set write byte-identical answers.

## How it works

- **Line solving**: for every row and column, a forward/backward DP over the block clues computes exactly which cells can be filled and which can be empty in some consistent placement; cells forced one way are set, and propagation runs to a fixed point through a work queue.
- **Probing**: at the root, every unknown cell (most-constrained lines first) is tried both ways; a value that contradicts proves the other value. Rounds repeat while they still prove cells.
- **Backtracking**: depth-first search branching on the first unknown cell of the most-constrained line, with trail-based undo (cells only ever go unknown → set inside a trial, so restoring is exact and cheap).
- **Budgeting**: the search is capped in line solves, allocated per puzzle by tier, so the whole set stays well inside the 60-second wall on any draw. If a puzzle's budget runs out, its partial grid is still written in the required format.

## Run it

Requires Node 22 (the entry runs as `node main.ts`; plain JavaScript, no dependencies, no network).

```sh
node main.ts
```

By default it reads `/input/<id>/puzzle.txt` and writes `/output/<id>/solution.txt` for each instance. For local runs, point it elsewhere:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice-set score: 600,000 out of 1,000,000 (6 of 10 puzzles solved; the house baseline line-guess 1.0.0 scores 200,000 on the same set). Verified with the kit's local grader (`grade-local --driver process`): both executions reproduced byte for byte, slowest run 9.2 s of the 60 s wall budget.

---

<sub>Entered on [make.fun](https://make.fun/?ref=wjabc6q2&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
