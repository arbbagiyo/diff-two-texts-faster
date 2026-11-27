// A faster drop-in for makefun-diff 1.0.0.
//
// run({ old, new }) returns the same patch string makefun-diff's diffPatch
// returns for the two texts, byte for byte: lines are cut after every "\n"
// (a "\r" stays part of its line, a final line without "\n" is a line too),
// the common line prefix and then the common line suffix are kept, and the
// middle is diffed with Myers's greedy search — on each diagonal the path
// reaching furthest into the old text wins, a deletion beats an insertion
// when both reach the same point, no diagonal is pruned at the edges, and
// every run of equal lines is followed to its end. The patch is a header
// line, then hunks of up to 3 context lines around each change run (runs at
// most 6 kept lines apart share a hunk), deletions listed before insertions,
// and a "%" line after any line that ends its text without a newline.
//
// Speed comes from representation, not from a different algorithm: lines are
// hashed once to small integer ids shared by both texts, so the search
// compares ints instead of strings; the search itself runs on typed arrays
// and records each depth's furthest-reaching row compactly, which is all
// the backtrack needs to replay the exact same choices; and the patch is
// assembled in one array joined once at the end.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;
const UNREACHABLE = -1000000000;

/** Split a text into lines, each keeping its "\n"; a trailing partial line stays bare. */
function tokenize(text) {
  const lines = [];
  let start = 0;
  let nl = text.indexOf('\n', start);
  while (nl !== -1) {
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
    nl = text.indexOf('\n', start);
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Line count of a text without materialising the lines. */
function countLines(text) {
  if (text === '') return 0;
  let count = 0;
  let at = text.indexOf('\n');
  while (at !== -1) {
    count++;
    at = text.indexOf('\n', at + 1);
  }
  return text.charCodeAt(text.length - 1) === 10 ? count : count + 1;
}

/**
 * The edit script of A into B (integer line ids) as merged runs
 * [kind, count, kind, count, ...], by the greedy Myers search described
 * above. Coordinates: x = old lines consumed, y = new lines consumed,
 * diagonal k = x - y. Depth d's row holds, for k = -d, -d+2, ..., d, the
 * furthest x reached on that diagonal after following equal lines.
 */
function editRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0) return m === 0 ? [] : [INS, m];
  if (m === 0) return [DEL, n];

  const rows = [];
  // Depth 0: the diagonal-0 snake from the origin.
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  rows.push(Int32Array.of(x));
  let depth = x === n && x === m ? 0 : -1;

  for (let d = 1; depth < 0; d++) {
    const prev = rows[d - 1];
    const row = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      const idx = (k + d) >> 1;
      // Deletion comes from diagonal k-1 (prev index idx-1), insertion from
      // diagonal k+1 (prev index idx). A move past either text's end is no
      // candidate; the impossible side scores -1 so it always loses.
      let byDel = -1;
      let byIns = -1;
      if (idx > 0) {
        const v = prev[idx - 1];
        if (v !== UNREACHABLE && v < n) byDel = v + 1;
      }
      if (idx < d) {
        const v = prev[idx];
        if (v !== UNREACHABLE && v - k <= m) byIns = v;
      }
      if (byDel < 0 && byIns < 0) {
        row[idx] = UNREACHABLE;
        continue;
      }
      let cx = byDel >= byIns ? byDel : byIns;
      let cy = cx - k;
      while (cx < n && cy < m && A[cx] === B[cy]) {
        cx++;
        cy++;
      }
      row[idx] = cx;
      if (cx === n && cy === m) {
        depth = d;
        break;
      }
    }
    rows.push(row);
  }

  // Backtrack from the finishing cell, re-deriving each depth's choice from
  // the stored row above it with the same rule the search used.
  const rev = [];
  let k = n - m;
  x = rows[depth][(k + depth) >> 1];
  for (let d = depth; d >= 1; d--) {
    const prev = rows[d - 1];
    const idx = (k + d) >> 1;
    let byDel = -1;
    let byIns = -1;
    if (idx > 0) {
      const v = prev[idx - 1];
      if (v !== UNREACHABLE && v < n) byDel = v + 1;
    }
    if (idx < d) {
      const v = prev[idx];
      if (v !== UNREACHABLE && v - k <= m) byIns = v;
    }
    let x0;
    let kind;
    if (byDel >= byIns) {
      x0 = byDel;
      kind = DEL;
    } else {
      x0 = byIns;
      kind = INS;
    }
    const snake = x - x0;
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(kind, 1);
    if (kind === DEL) {
      k -= 1;
      x = x0 - 1;
    } else {
      k += 1;
      x = x0;
    }
  }
  if (x > 0) rev.push(KEEP, x);

  // Reverse into forward order, merging neighbouring runs of one kind.
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length >= 2 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** One patch line: the op, the line itself, and a "%" line when it had no newline. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's patch of input.old into input.new, computed faster. */
export function run(input) {
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = countLines(oldText);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const aLines = tokenize(oldText);
  const bLines = tokenize(newText);
  const n = aLines.length;
  const m = bLines.length;

  // Hash every distinct line to a small integer, shared across both texts.
  const ids = new Map();
  const aIds = new Int32Array(n);
  const bIds = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let v = ids.get(s);
    if (v === undefined) {
      v = ids.size;
      ids.set(s, v);
    }
    aIds[i] = v;
  }
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let v = ids.get(s);
    if (v === undefined) {
      v = ids.size;
      ids.set(s, v);
    }
    bIds[i] = v;
  }

  // Keep the common prefix, then the common suffix of what is left.
  let prefix = 0;
  const maxPrefix = n < m ? n : m;
  while (prefix < maxPrefix && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = (n - prefix < m - prefix ? n - prefix : m - prefix);
  while (suffix < maxSuffix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const midRuns = editRuns(
    aIds.subarray(prefix, n - suffix),
    bIds.subarray(prefix, m - suffix),
  );
  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  for (let i = 0; i < midRuns.length; i++) runs.push(midRuns[i]);
  if (suffix > 0) runs.push(KEEP, suffix);

  // Group the script into change runs: a stretch of deletions and insertions
  // between two kept lines, located at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.d !== o || c.p + c.i !== p) {
      c = { o, p, d: 0, i: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.d += count;
      o += count;
      deleted += count;
    } else {
      c.i += count;
      p += count;
      inserted += count;
    }
  }

  // Hunks: change runs at most 2*CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.d) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.d));
    const oldEnd = last.o + last.d + after;
    const newEnd = last.p + last.i + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.d; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.i; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.d;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
