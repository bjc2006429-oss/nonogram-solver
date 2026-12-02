// Nonogram solver: line constraint propagation (forward/backward DP per line)
// + full probing + depth-first backtracking.
//
// Deterministic by construction: no clock reads, no randomness, no environment
// input. The search is budgeted by work (line solves), never by wall time, so
// two executions on the same set write the same bytes.
//
// One run answers a whole set of 10 instances in /input/<id>/puzzle.txt and
// writes /output/<id>/solution.txt for each, always in the stated format
// (unknown cells, if any are left when the budget runs out, are written '.').
//
// Usage: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budget, in line solves, per puzzle by tier (the set's tiers run in
// order: 2 small, 2 mid-small, 2 mid, 4 large). The small and mid puzzles are
// the ones this solver can actually finish, so they get the generous share;
// the large ones get a capped share: they burn it without solving, and the
// cap keeps the whole run well inside the 60 s wall.
const TIER_BUDGET = [120000, 120000, 150000, 150000, 200000, 200000, 80000, 80000, 80000, 80000];

function parsePuzzle(text) {
  const lines = text.split('\n');
  const parts = lines[0].trim().split(/\s+/);
  const W = Number(parts[0]);
  const H = Number(parts[1]);
  const rows = [];
  const cols = [];
  for (let r = 0; r < H; r++) {
    const t = (lines[1 + r] || '').trim();
    rows.push(t === '0' || t === '' ? [] : t.split(/\s+/).map(Number));
  }
  for (let c = 0; c < W; c++) {
    const t = (lines[1 + H + c] || '').trim();
    cols.push(t === '0' || t === '' ? [] : t.split(/\s+/).map(Number));
  }
  return { W, H, rows, cols };
}

class Puzzle {
  constructor(p, budget) {
    this.W = p.W;
    this.H = p.H;
    this.rowClues = p.rows;
    this.colClues = p.cols;
    this.grid = new Int8Array(p.W * p.H);
    this.unknown = p.W * p.H;
    this.budget = budget;
    this.work = 0;
    this.nodes = 0;
    this.maxDepth = 0;
    this.exhausted = false;
    this.maxN = Math.max(p.W, p.H);
    let maxK = 0;
    for (const c of p.rows) maxK = Math.max(maxK, c.length);
    for (const c of p.cols) maxK = Math.max(maxK, c.length);
    this.maxK = maxK;
    // Scratch, reused by every line solve.
    this.pref = new Uint8Array((maxK + 1) * (this.maxN + 1));
    this.suff = new Uint8Array((maxK + 1) * (this.maxN + 1));
    this.line = new Int8Array(this.maxN);
    this.canF = new Uint8Array(this.maxN);
    this.canE = new Uint8Array(this.maxN);
    this.filledPref = new Int16Array(this.maxN + 1);
    this.emptyPref = new Int16Array(this.maxN + 1);
    this.changed = new Int16Array(this.maxN);
    // Trail of set cells, for cheap undo: cells only ever go UNKNOWN -> set
    // inside a trial, so truncating the trail restores the grid exactly.
    this.trail = new Int32Array(p.W * p.H);
    this.trailLen = 0;
    // Propagation queue over line ids: rows 0..H-1, columns H..H+W-1.
    this.queue = [];
    this.inQ = new Uint8Array(p.W + p.H);
    this.qHead = 0;
    // Unknowns per line, for branching choice and fast skips.
    this.rowUnknown = new Int16Array(p.H).fill(p.W);
    this.colUnknown = new Int16Array(p.W).fill(p.H);
    // Candidate-cell dedup stamp for probing rounds.
    this.triedStamp = new Int32Array(p.W * p.H);
    this.stamp = 0;
    // Line order scratch for probing candidate selection.
    this.lineOrder = new Int16Array(p.W + p.H);
  }

  pushLine(lid) {
    if (this.inQ[lid]) return;
    this.inQ[lid] = 1;
    this.queue.push(lid);
  }

  seedAll() {
    this.qHead = 0;
    this.queue.length = 0;
    this.inQ.fill(0);
    for (let l = 0; l < this.H + this.W; l++) this.pushLine(l);
  }

  seedCell(i) {
    this.qHead = 0;
    this.queue.length = 0;
    this.inQ.fill(0);
    const r = (i / this.W) | 0;
    const c = i % this.W;
    this.pushLine(r);
    this.pushLine(this.H + c);
  }

  setCell(i, v) {
    this.grid[i] = v;
    this.trail[this.trailLen++] = i;
    this.unknown--;
    const r = (i / this.W) | 0;
    const c = i % this.W;
    this.rowUnknown[r]--;
    this.colUnknown[c]--;
  }

  // Solve one line. Returns 'ok', 'bad' (contradiction) or 'budget'.
  // Deductions are written into the grid; changed cells are recorded so the
  // caller can enqueue the perpendicular lines.
  solveLine(lid) {
    this.work++;
    if (this.work > this.budget) {
      this.exhausted = true;
      return 'budget';
    }
    const isRow = lid < this.H;
    const idx = isRow ? lid : lid - this.H;
    // A fully known line was verified consistent by the solve that set its
    // last cell, and its cells never change again: skip the DP.
    if (isRow ? this.rowUnknown[idx] === 0 : this.colUnknown[idx] === 0) {
      this.lastChanged = 0;
      return 'ok';
    }
    const n = isRow ? this.W : this.H;
    const clue = isRow ? this.rowClues[idx] : this.colClues[idx];
    const k = clue.length;
    const line = this.line;
    const W = this.W;
    if (isRow) {
      const base = idx * W;
      for (let p = 0; p < n; p++) line[p] = this.grid[base + p];
    } else {
      for (let p = 0; p < n; p++) line[p] = this.grid[p * W + idx];
    }
    // Prefix counts of FILLED / EMPTY for O(1) range tests.
    const fp = this.filledPref;
    const ep = this.emptyPref;
    fp[0] = 0;
    ep[0] = 0;
    for (let p = 0; p < n; p++) {
      fp[p + 1] = fp[p] + (line[p] === FILLED ? 1 : 0);
      ep[p + 1] = ep[p] + (line[p] === EMPTY ? 1 : 0);
    }

    const pref = this.pref;
    const suff = this.suff;
    const stride = n + 1;
    // pref[j][i]: first j blocks fit in cells [0, i), trailing cells unfilled.
    for (let i = 0; i <= n; i++) pref[i] = fp[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const bj = clue[j - 1];
      const rowJ = j * stride;
      const rowJm = (j - 1) * stride;
      pref[rowJ] = 0;
      for (let i = 1; i <= n; i++) {
        let v = 0;
        if (pref[rowJ + i - 1] && line[i - 1] !== FILLED) v = 1;
        if (!v) {
          const st = i - bj;
          if (st >= 0 && ep[i] - ep[st] === 0) {
            if (j === 1) {
              if (pref[st]) v = 1;
            } else if (st > 0 && line[st - 1] !== FILLED && pref[rowJm + st - 1]) {
              v = 1;
            }
          }
        }
        pref[rowJ + i] = v;
      }
    }
    if (!pref[k * stride + n]) return 'bad';
    // suff[j][i]: blocks j..k-1 fit in cells [i, n).
    const rowK = k * stride;
    for (let i = 0; i <= n; i++) suff[rowK + i] = fp[n] - fp[i] === 0 ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const bj = clue[j];
      const rowJ = j * stride;
      const rowJp = (j + 1) * stride;
      suff[rowJ + n] = 0;
      for (let i = n - 1; i >= 0; i--) {
        let v = 0;
        if (suff[rowJ + i + 1] && line[i] !== FILLED) v = 1;
        if (!v) {
          const e = i + bj;
          if (e <= n && ep[e] - ep[i] === 0) {
            if (j === k - 1) {
              if (suff[rowK + e]) v = 1;
            } else if (e < n && line[e] !== FILLED && suff[rowJp + e + 1]) {
              v = 1;
            }
          }
        }
        suff[rowJ + i] = v;
      }
    }
    // Possible values per cell.
    const canF = this.canF;
    const canE = this.canE;
    canF.fill(0, 0, n);
    canE.fill(0, 0, n);
    for (let c = 0; c < n; c++) {
      if (line[c] !== UNKNOWN) continue;
      for (let j = 0; j <= k; j++) {
        if (pref[j * stride + c] && suff[j * stride + c + 1]) {
          canE[c] = 1;
          break;
        }
      }
    }
    for (let j = 0; j < k; j++) {
      const bj = clue[j];
      const rowJ = j * stride;
      const rowJp = (j + 1) * stride;
      for (let st = 0; st + bj <= n; st++) {
        let before;
        if (j === 0) before = pref[st] === 1;
        else before = st > 0 && line[st - 1] !== FILLED && pref[rowJ + st - 1] === 1;
        if (!before) continue;
        if (ep[st + bj] - ep[st] !== 0) continue;
        const e = st + bj;
        let after;
        if (j === k - 1) after = suff[rowK + e] === 1;
        else after = e < n && line[e] !== FILLED && suff[rowJp + e + 1] === 1;
        if (!after) continue;
        for (let c = st; c < e; c++) canF[c] = 1;
      }
    }
    // Apply deductions.
    let nChanged = 0;
    for (let c = 0; c < n; c++) {
      if (line[c] !== UNKNOWN) continue;
      const f = canF[c];
      const e = canE[c];
      if (!f && !e) return 'bad';
      if (f === e) continue;
      const v = f ? FILLED : EMPTY;
      if (isRow) this.setCell(idx * W + c, v);
      else this.setCell(c * W + idx, v);
      this.changed[nChanged++] = c;
    }
    this.lastChanged = nChanged;
    return 'ok';
  }

  // Propagate the queued lines to a fixed point.
  propagate() {
    while (this.qHead < this.queue.length) {
      const lid = this.queue[this.qHead++];
      this.inQ[lid] = 0;
      const r = this.solveLine(lid);
      if (r !== 'ok') return r;
      if (this.lastChanged === 0) continue;
      const isRow = lid < this.H;
      for (let t = 0; t < this.lastChanged; t++) {
        const c = this.changed[t];
        if (isRow) this.pushLine(this.H + c);
        else this.pushLine(c);
      }
    }
    return 'ok';
  }

  // Snapshot / restore for trials: the trail makes grid restore O(changes).
  snapshot() {
    return {
      trailLen: this.trailLen,
      unknown: this.unknown,
      rowUnknown: this.rowUnknown.slice(),
      colUnknown: this.colUnknown.slice(),
    };
  }

  restore(s) {
    while (this.trailLen > s.trailLen) {
      this.grid[this.trail[--this.trailLen]] = UNKNOWN;
    }
    this.unknown = s.unknown;
    this.rowUnknown.set(s.rowUnknown);
    this.colUnknown.set(s.colUnknown);
    this.qHead = 0;
    this.queue.length = 0;
    this.inQ.fill(0);
  }

  // Set one cell and propagate its two lines. Returns propagate() result.
  setAndPropagate(i, v) {
    this.setCell(i, v);
    this.seedCell(i);
    return this.propagate();
  }

  // One bounded probing round: try both values for up to `maxCells` unknown
  // cells, taken from the most constrained lines first. A value that
  // contradicts proves the other. Returns { status, deduced } where status is
  // 'solved' | 'ok' | 'bad' | 'budget'.
  probeRound(maxCells) {
    // Order lines by unknown count ascending.
    const total = this.H + this.W;
    const order = this.lineOrder;
    for (let l = 0; l < total; l++) order[l] = l;
    // Insertion sort: at most 140 lines, nearly sorted between rounds.
    for (let a = 1; a < total; a++) {
      const lid = order[a];
      const u = lid < this.H ? this.rowUnknown[lid] : this.colUnknown[lid - this.H];
      let b = a - 1;
      while (b >= 0) {
        const lb = order[b];
        const ub = lb < this.H ? this.rowUnknown[lb] : this.colUnknown[lb - this.H];
        if (ub <= u) break;
        order[b + 1] = lb;
        b--;
      }
      order[b + 1] = lid;
    }
    this.stamp++;
    const stamp = this.stamp;
    let tried = 0;
    let deduced = false;
    for (let oi = 0; oi < total && tried < maxCells; oi++) {
      const lid = order[oi];
      const isRow = lid < this.H;
      const idx = isRow ? lid : lid - this.H;
      const n = isRow ? this.W : this.H;
      for (let c = 0; c < n && tried < maxCells; c++) {
        const i = isRow ? idx * this.W + c : c * this.W + idx;
        if (this.grid[i] !== UNKNOWN) continue;
        if (this.triedStamp[i] === stamp) continue;
        this.triedStamp[i] = stamp;
        tried++;
        const snap = this.snapshot();
        let r = this.setAndPropagate(i, FILLED);
        if (r === 'bad') {
          this.restore(snap);
          r = this.setAndPropagate(i, EMPTY);
          if (r === 'bad') return { status: 'bad', deduced };
          if (r === 'budget') return { status: 'budget', deduced };
          deduced = true;
          if (this.unknown === 0) return { status: 'solved', deduced };
          continue;
        }
        if (r === 'budget') {
          this.restore(snap);
          return { status: 'budget', deduced };
        }
        if (this.unknown === 0) return { status: 'solved', deduced };
        this.restore(snap);
        r = this.setAndPropagate(i, EMPTY);
        if (r === 'bad') {
          this.restore(snap);
          r = this.setAndPropagate(i, FILLED);
          if (r === 'bad') return { status: 'bad', deduced };
          if (r === 'budget') return { status: 'budget', deduced };
          deduced = true;
          if (this.unknown === 0) return { status: 'solved', deduced };
          continue;
        }
        if (r === 'budget') {
          this.restore(snap);
          return { status: 'budget', deduced };
        }
        if (this.unknown === 0) return { status: 'solved', deduced };
        this.restore(snap);
      }
    }
    return { status: 'ok', deduced };
  }

  // Pick the branching cell: first unknown cell of the line (row or column)
  // with the fewest unknowns.
  pickCell() {
    let best = -1;
    let bestCount = 1e9;
    let bestIsRow = true;
    for (let r = 0; r < this.H; r++) {
      const u = this.rowUnknown[r];
      if (u > 0 && u < bestCount) {
        bestCount = u;
        best = r;
        bestIsRow = true;
      }
    }
    for (let c = 0; c < this.W; c++) {
      const u = this.colUnknown[c];
      if (u > 0 && u < bestCount) {
        bestCount = u;
        best = c;
        bestIsRow = false;
      }
    }
    if (best < 0) return -1;
    if (bestIsRow) {
      const base = best * this.W;
      for (let c = 0; c < this.W; c++) {
        if (this.grid[base + c] === UNKNOWN) return base + c;
      }
    } else {
      for (let r = 0; r < this.H; r++) {
        if (this.grid[r * this.W + best] === UNKNOWN) return r * this.W + best;
      }
    }
    return -1;
  }

  dfs(depth) {
    if (this.unknown === 0) return 'solved';
    if (this.work > this.budget) {
      this.exhausted = true;
      return 'budget';
    }
    this.nodes++;
    if (depth > this.maxDepth) this.maxDepth = depth;
    const i = this.pickCell();
    if (i < 0) return 'solved';
    for (const v of [FILLED, EMPTY]) {
      const snap = this.snapshot();
      const r = this.setAndPropagate(i, v);
      if (r === 'bad') {
        this.restore(snap);
        continue;
      }
      if (r === 'budget') {
        this.restore(snap);
        return 'budget';
      }
      if (this.unknown === 0) return 'solved';
      const r2 = this.dfs(depth + 1);
      if (r2 === 'solved') return 'solved';
      if (r2 === 'budget') {
        this.restore(snap);
        return 'budget';
      }
      this.restore(snap);
    }
    return 'fail';
  }

  solve() {
    this.seedAll();
    let r = this.propagate();
    if (r === 'bad') return 'bad';
    if (this.unknown === 0) return 'solved';
    if (r === 'budget') return 'budget';
    // Wide probing rounds at the root only: probing is the inference that
    // cracks the mid-size puzzles, but it is far too expensive to repeat at
    // every DFS node. Repeat while a round still proves cells.
    for (let round = 0; round < 8; round++) {
      const pr = this.probeRound(2000);
      if (pr.status === 'solved') return 'solved';
      if (pr.status === 'bad') return 'bad';
      if (pr.status === 'budget') return 'budget';
      if (!pr.deduced) break;
      if (this.unknown === 0) return 'solved';
    }
    r = this.dfs(0);
    if (r === 'solved') return 'solved';
    return r === 'fail' ? 'fail' : 'budget';
  }

  gridText() {
    const out = [];
    for (let r = 0; r < this.H; r++) {
      let s = '';
      const base = r * this.W;
      for (let c = 0; c < this.W; c++) {
        s += this.grid[base + c] === FILLED ? '#' : '.';
      }
      out.push(s);
    }
    return out.join('\n') + '\n';
  }
}

function main() {
  const ids = readdirSync(I).sort();
  const puzzles = [];
  for (const id of ids) {
    const p = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    puzzles.push({ id, p });
  }
  for (let pi = 0; pi < puzzles.length; pi++) {
    const { id, p } = puzzles[pi];
    const budget = TIER_BUDGET[pi] ?? 80000;
    const solver = new Puzzle(p, budget);
    const status = solver.solve();
    if (process.env.MAKEFUN_DEBUG) {
      console.error(`${id}: ${p.W}x${p.H} status=${status} work=${solver.work} nodes=${solver.nodes} maxDepth=${solver.maxDepth} unknown=${solver.unknown}`);
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), solver.gridText());
  }
}

main();
