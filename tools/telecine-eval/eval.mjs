#!/usr/bin/env node
// Offline evaluation harness for engine/telecine.js.
//
// It decodes a segment with ffmpeg, feeds the luma frames to TelecineDetector
// (both the committed HEAD version and the working-tree version of
// engine/telecine.js, in one pass) and compares, frame by frame, the detector's
// raw repeated-field classification and its lock state with the repeated-field
// flags that ffmpeg idet reports for the same segment. idet is a heuristic
// reference, not ground truth.
//
// Nothing in the repository is modified: the detector sources are read, patched
// in memory with observation hooks (comparison result, unlock sites, private
// state) and written to a temporary directory.
//
// Usage:
//   node tools/telecine-eval/eval.mjs --input FILE [--ss SEC] [--t SEC]
//        [--idet FILE] [--size WxH] [--json OUT.json] [--dump OUT.tsv]
//        [--splice-idet FILE] [--revs REV,REV] [--tmp DIR] [--hint film]
//   --hint   telecine hint passed to every detector (older revisions ignore it).
//   --revs   committed revisions of engine/telecine.js to evaluate (default
//            HEAD); the working-tree file is always evaluated as "work".
//   --idet   reuse an idet output made with the same -ss/-t; otherwise it is
//            generated with:
//            ffmpeg -ss SEC -i FILE -t T -map 0:v:0 -an -sn -dn \
//              -vf 'idet,metadata=mode=print:key=lavfi.idet.repeated.current_frame:file=-' -f null -
//   --splice-idet  append another idet event list (for example true 60i) to
//            measure how long the idealised flywheel keeps a false lock.
//
// Assumptions: constant 1001/30000 frame period (pts = index * period), top
// field first, 8-bit 4:2:0 input. Only the luma plane is fed to the detector.

import {spawn, execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {simulateFlywheel} from './flywheel.mjs';
import {FieldMatcher, judge, sampleLuma, COLUMNS, ROWS} from './fieldmatch.mjs';
import {runHybrid} from './hybrid.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const PERIOD = 1001 / 30000;
const CYCLE = 5;
const CLASS = ['none', 'top', 'bottom'];

function args() {
    const out = {ss: 0, t: 0};
    const a = process.argv.slice(2);
    for (let i = 0; i < a.length; i += 2) out[a[i].replace(/^--/, '').replace(/-./g, m => m[1].toUpperCase())] = a[i + 1];
    if (!out.input) throw new Error('--input is required');
    return out;
}

// ---- detector loading with observation hooks -------------------------------

function instrument(source, hook) {
    let code = source;
    const patch = (re, to) => {
        if (!re.test(code)) throw new Error(`cannot instrument telecine.js: ${re}`);
        code = code.replace(re, to);
    };
    patch(/export class TelecineDetector \{/, m => `${m}\n    __state() { return {pattern: this.#pattern, index: this.#index, valid: this.#valid}; }`);
    patch(/(const comparison = [^;]*;)/, `$1 ${hook}.compare(comparison);`);
    patch(/    reset\(([^)]*)\) \{/, (m) => `${m} ${hook}.unlock(-1, this.#pattern !== undefined);`);
    const start = Math.max(0, code.indexOf('#remember(')) || code.indexOf('#inspect(frame) {');
    if (start < 0) throw new Error('#inspect not found');
    const labels = [];
    const lines = code.slice(start).split('\n');
    let lastCond = '(none)';
    for (let k = 0; k < lines.length; k++) {
        const t = lines[k].trim();
        if (/^(\} else|else|if \()/.test(t)) lastCond = t.replace(/\s*\{$/, '');
        const call = t.match(/this\.#(unlock|drop|suspect)\(([^)]*)\);/);
        if (call) {
            lines[k] = lines[k].replace(call[0], `{ ${hook}.unlock(${labels.length}, this.#pattern !== undefined); ${call[0]} }`);
            labels.push(`${call[1]}${call[2] ? '(' + call[2] + ')' : ''}: ${lastCond}`);
        }
    }
    return {code: code.slice(0, start) + lines.join('\n'), labels};
}

async function load(name, source, dir) {
    const hook = `globalThis.__tcEval_${name}`;
    const {code, labels} = instrument(source, hook);
    const file = join(dir, `telecine-${name}.mjs`);
    writeFileSync(file, code);
    const state = {frame: null, unlocks: {}, unlocksHeld: {}};
    globalThis[`__tcEval_${name}`] = {
        compare: c => { state.frame.cmp = c; },
        unlock: (id, held) => {
            const label = id < 0 ? 'reset()' : labels[id];
            state.unlocks[label] = (state.unlocks[label] || 0) + 1;
            if (held) state.unlocksHeld[label] = (state.unlocksHeld[label] || 0) + 1;
        }
    };
    const {TelecineDetector} = await import(pathToFileURL(file).href);
    const det = new TelecineDetector({hint: a.hint ?? null});
    det.enableDiagnostics?.();
    return {name, det, state, rows: []};
}

// ---- idet reference ---------------------------------------------------------

function idetEvents(text) {
    const out = [];
    for (const m of text.matchAll(/lavfi\.idet\.repeated\.current_frame=(\w+)/g)) out.push(m[1] === 'top' ? 1 : m[1] === 'bottom' ? 2 : 0);
    return Uint8Array.from(out);
}

function generateIdet(a) {
    const cmd = ['-hide_banner', '-loglevel', 'error'];
    if (+a.ss) cmd.push('-ss', a.ss);
    cmd.push('-i', a.input);
    if (+a.t) cmd.push('-t', a.t);
    cmd.push('-map', '0:v:0', '-an', '-sn', '-dn', '-vf', 'idet,metadata=mode=print:key=lavfi.idet.repeated.current_frame:file=-', '-f', 'null', '-');
    return execFileSync('ffmpeg', cmd, {encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore']});
}

// Global phase: the most common (frame index mod 5) of top and of bottom events.
function globalPhase(events) {
    const hist = [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]];
    const count = [0, 0];
    events.forEach((e, i) => { if (e) { hist[e - 1][i % CYCLE]++; count[e - 1]++; } });
    const mode = h => h.indexOf(Math.max(...h));
    const top = mode(hist[0]), bottom = mode(hist[1]);
    return {top, bottom, topShare: count[0] ? hist[0][top] / count[0] : 0, bottomShare: count[1] ? hist[1][bottom] / count[1] : 0, events: count};
}

// Frames where the reference shows a clean, phase-consistent 2:3 cadence: a
// +-15 frame window with at least three events, all at the global phase.
function cleanFrames(events, phase, half = 15) {
    const n = events.length, clean = new Uint8Array(n);
    const ok = (e, i) => (e === 1 && i % CYCLE === phase.top) || (e === 2 && i % CYCLE === phase.bottom);
    for (let i = 0; i < n; i++) {
        let seen = 0, good = 0;
        for (let j = Math.max(0, i - half); j < Math.min(n, i + half); j++) {
            if (events[j]) { seen++; good += ok(events[j], j); }
        }
        clean[i] = seen >= 3 && good === seen ? 1 : 0;
    }
    return clean;
}

// ---- main ------------------------------------------------------------------

const a = args();
const dir = a.tmp ? resolve(a.tmp) : mkdtempSync(join(tmpdir(), 'telecine-eval-'));
mkdirSync(dir, {recursive: true});
// Committed revisions to evaluate (default HEAD) plus the working tree.
const revs = (a.revs || 'HEAD').split(',');
const sources = revs.map(r => ({name: r.slice(0, 8), source: execFileSync('git', ['-C', repo, 'show', `${r}:engine/telecine.js`], {encoding: 'utf8'})}));
sources.push({name: 'work', source: readFileSync(join(repo, 'engine/telecine.js'), 'utf8')});
const detectors = [];
for (const s of sources) {
    const d = await load(s.name, s.source, dir);
    d.mixedResets = /comparison\.cut \|\| comparison\.mixed/.test(s.source);
    detectors.push(d);
}
const identical = sources.at(-1).source === sources.at(-2).source;

let W, H;
if (a.size) [W, H] = a.size.split('x').map(Number);
else [W, H] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', a.input], {encoding: 'utf8'}).trim().split('x').map(Number);

const idetText = a.idet ? readFileSync(a.idet, 'utf8') : generateIdet(a);
const ref = idetEvents(idetText);

const ffArgs = ['-hide_banner', '-loglevel', 'error'];
if (+a.ss) ffArgs.push('-ss', a.ss);
ffArgs.push('-i', a.input);
if (+a.t) ffArgs.push('-t', a.t);
ffArgs.push('-map', '0:v:0', '-an', '-sn', '-dn', '-vf', 'extractplanes=y', '-pix_fmt', 'gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
const child = spawn('ffmpeg', ffArgs, {stdio: ['ignore', 'pipe', 'inherit']});

const FRAME = W * H;
const ab = new ArrayBuffer(FRAME), view = new Uint8Array(ab);
let fill = 0, n = 0;
const matcher = new FieldMatcher();
const matches = [];
function handle() {
    const found = matcher.push(sampleLuma(view, W, H, new Uint8Array(COLUMNS * ROWS * 4)));
    if (found) matches.push(found);
    const frame = {
        pts: n * PERIOD, duration: PERIOD, width: W, height: H, sar: 1, top: true, full: false, colorspace: 1, interlaced: true, buffer: ab,
        planes: [{offset: 0, length: FRAME, width: W, height: H, stride: W},
                 {offset: 0, length: 0, width: W / 2, height: H / 2, stride: W / 2},
                 {offset: 0, length: 0, width: W / 2, height: H / 2, stride: W / 2}]
    };
    for (const d of detectors) {
        d.state.frame = {cmp: null};
        const r = d.det.inspect(frame);
        const s = d.det.__state();
        const cmp = d.state.frame.cmp;
        let phase;
        if (s.pattern) phase = {top: (((n - s.index + s.pattern.top) % CYCLE) + CYCLE) % CYCLE, bottom: (((n - s.index + s.pattern.bottom) % CYCLE) + CYCLE) % CYCLE};
        d.rows.push({kind: r ? r.kind : null, cls: cmp ? cmp.repeat : -1, cut: !!(cmp && cmp.cut), mixed: !!(cmp && cmp.mixed), low: !!(cmp && cmp.lowMotion), held: !!s.pattern, phase});
    }
    n++;
}
for await (const chunk of child.stdout) {
    let off = 0;
    while (off < chunk.length) {
        const take = Math.min(FRAME - fill, chunk.length - off);
        view.set(chunk.subarray(off, off + take), fill);
        fill += take; off += take;
        if (fill === FRAME) { handle(); fill = 0; }
    }
}

matches.push(matcher.flush());
const judged = judge(matches);

// ---- metrics ----------------------------------------------------------------

const frames = Math.min(n, ref.length);
const notes = [];
if (n !== ref.length) notes.push(`frame count differs: decoded ${n}, idet ${ref.length}; using first ${frames}`);
const events = ref.subarray(0, frames);
const phase = globalPhase(events);
const clean = cleanFrames(events, phase);
const cleanCount = clean.reduce((s, v) => s + v, 0);
const pct = (x, y) => y ? (100 * x / y).toFixed(1) + '%' : 'n/a';

function runs(flags) {
    const lens = [];
    let len = 0;
    for (let i = 0; i < flags.length; i++) {
        if (flags[i]) len++; else if (len) { lens.push(len); len = 0; }
    }
    if (len) lens.push(len);
    return lens;
}

function evaluate(d) {
    const rows = d.rows.slice(0, frames);
    const confusion = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    let noCompare = 0;
    rows.forEach((r, i) => { if (r.cls < 0) noCompare++; else confusion[events[i]][r.cls]++; });
    const total = confusion.flat().reduce((s, v) => s + v, 0);
    const agree = confusion[0][0] + confusion[1][1] + confusion[2][2];
    const lockFlags = rows.map(r => r.kind !== null ? 1 : 0);
    const heldFlags = rows.map(r => r.held ? 1 : 0);
    const lockRuns = runs(lockFlags), heldRuns = runs(heldFlags);
    const mean = l => l.length ? l.reduce((s, v) => s + v, 0) / l.length : 0;
    const sum = f => f.reduce((s, v) => s + v, 0);
    let lockClean = 0, lockOther = 0, phaseHeld = 0, phaseOk = 0, phaseSwapped = 0, localSeen = 0, localFit = 0;
    rows.forEach((r, i) => {
        if (r.kind !== null) { if (clean[i]) lockClean++; else lockOther++; }
        if (r.kind !== null && r.phase) {
            phaseHeld++;
            if (r.phase.top === phase.top && r.phase.bottom === phase.bottom) phaseOk++;
            else if (r.phase.top === phase.bottom && r.phase.bottom === phase.top) phaseSwapped++;
            // Local check: do the idet events within +-15 pictures fit this phase?
            let seen = 0, fit = 0;
            for (let j = Math.max(0, i - 15); j < Math.min(frames, i + 15); j++) {
                if (events[j]) { seen++; fit += (events[j] === 1 && j % CYCLE === r.phase.top) || (events[j] === 2 && j % CYCLE === r.phase.bottom); }
            }
            if (seen >= 2) { localSeen++; if (fit === seen) localFit++; }
        }
    });
    // Frames inside a reset-free stretch of at least HISTORY (15) frames: the
    // only places where the exact-match lock rule can ever be satisfied.
    // Revisions whose source resets on `mixed` also count mixed pictures (approximation).
    const resetFlags = rows.map(r => r.cls < 0 || r.cut || (d.mixedResets && r.mixed) ? 1 : 0);
    const stretches = [];
    let stretch = 0;
    for (const f of resetFlags) { if (f) { stretches.push(stretch); stretch = 0; } else stretch++; }
    stretches.push(stretch);
    const lockable = stretches.filter(l => l >= 15).reduce((s, v) => s + v, 0);
    return {
        name: d.name, frames, noComparison: noCompare,
        resets: sum(resetFlags), meanStretchFrames: mean(stretches), lockableFrameRatio: lockable / frames, confusion, accuracy: total ? agree / total : 0,
        lockFrames: sum(lockFlags), lockRatio: sum(lockFlags) / frames,
        lockRatioInCleanReference: cleanCount ? lockClean / cleanCount : 0,
        lockFramesOutsideCleanReference: lockOther, lockRatioOutsideCleanReference: frames - cleanCount ? lockOther / (frames - cleanCount) : 0,
        lockEpisodes: lockRuns.length, shortLocks: lockRuns.filter(l => l < 15).length, meanLockFrames: mean(lockRuns), meanLockSeconds: mean(lockRuns) * PERIOD, maxLockFrames: Math.max(0, ...lockRuns),
        heldRatio: sum(heldFlags) / frames, heldEpisodes: heldRuns.length, meanHeldFrames: mean(heldRuns),
        outputNullWhileHeld: rows.filter(r => r.held && r.kind === null).length,
        unlockReasonsAll: d.state.unlocks, unlockReasonsWhileHeld: d.state.unlocksHeld,
        diagnostics: d.det.diagnostics && {counts: d.det.diagnostics.counts, locks: d.det.diagnostics.locks, lastRun: d.det.diagnostics.lastRun, log: d.det.diagnostics.log.slice(-3)},
        flags: {cut: rows.filter(r => r.cut).length, mixed: rows.filter(r => r.mixed).length, lowMotion: rows.filter(r => r.low).length},
        phase: {heldFrames: phaseHeld, agree: phaseOk, swappedTopBottom: phaseSwapped, agreeRatio: phaseHeld ? phaseOk / phaseHeld : 0, localFrames: localSeen, localAgree: localFit}
    };
}

const results = detectors.map(evaluate);

// Cross-check the detector's own diagnostics (rolling strips and phase scores)
// against values recomputed from the harness rows.
const checks = detectors.map(d => {
    const diag = d.det.diagnostics;
    if (!diag?.classes) return undefined;
    const tail = d.rows.slice(-diag.classes.length);
    const expectedClasses = tail.map(r => r.cls < 0 ? '|' : r.cut ? 'X' : r.cls ? ('TB'[r.cls - 1])[r.mixed ? 'toLowerCase' : 'toString']() : r.low ? '?' : '.').join('');
    const expectedLocked = tail.map(r => r.kind !== null ? 'L' : '-').join('');
    const lockedOnly = diag.states.replace(/[HW]/g, c => c === 'H' ? 'L' : '-');
    // Scores: top repeats at slot p, bottom at p+2 or p+3, from the last 30 pictures.
    const lastIndex = d.rows.length - 2; // picture index of the last frame (the first has no comparison)
    const tops = [0, 0, 0, 0, 0], bottoms = [0, 0, 0, 0, 0];
    d.rows.forEach((r, i) => {
        const index = i - 1;
        if (r.cls > 0 && index > lastIndex - 30 && index >= 0) (r.cls === 1 ? tops : bottoms)[index % 5] += r.mixed ? .5 : 1;
    });
    const scores = tops.map((t, p) => t + Math.max(bottoms[(p + 2) % 5], bottoms[(p + 3) % 5]));
    return {
        classesMatch: expectedClasses === diag.classes, strip: diag.classes,
        // A picture across a cut keeps the lock but is not woven, so it is skipped.
        locksMatch: [...expectedLocked].filter((c, i) => c === lockedOnly[i] || expectedClasses[i] === 'X').length,
        stripLength: expectedLocked.length, scoresMatch: JSON.stringify(scores) === JSON.stringify(diag.scores), scores: diag.scores, expectedScores: scores,
        state: diag.state, margin: diag.margin
    };
});


// Idealised flywheel on the reference alone. Cuts come from the HEAD detector's
// cut flag (idet has none); a variant without cut handling is included.
const cuts = detectors[0].rows.slice(0, frames).map(r => r.cut ? 1 : 0);
const variants = [];
for (const maxMiss of [2, 4, 8, 16, 1e9]) {
    for (const cutRelock of [true, false]) {
        const lock = simulateFlywheel(events, {maxMiss, cuts, cutRelock});
        let inClean = 0, outside = 0, all = 0;
        lock.forEach((v, i) => { all += v; if (v) { if (clean[i]) inClean++; else outside++; } });
        variants.push({maxMiss: maxMiss === 1e9 ? 'inf' : maxMiss, cutRelock, lockRatio: all / frames,
            lockRatioInCleanReference: cleanCount ? inClean / cleanCount : 0, lockRatioOutsideCleanReference: frames - cleanCount ? outside / (frames - cleanCount) : 0,
            episodes: runs(lock).length});
    }
}

// Same flywheel fed with the detector's own raw per-frame classes instead of
// idet: shows whether the raw classification or the lock rule is the limit.
const onDetector = detectors.map(d => {
    const rows = d.rows.slice(0, frames);
    const ev = Uint8Array.from(rows.map(r => r.cls > 0 ? r.cls : 0));
    const cutFlags = rows.map(r => r.cut ? 1 : 0);
    return {name: d.name, variants: [4, 16].map(maxMiss => {
        const lock = simulateFlywheel(ev, {maxMiss, cuts: cutFlags, cutRelock: true});
        let inClean = 0, outside = 0, all = 0;
        lock.forEach((v, i) => { all += v; if (v) { if (clean[i]) inClean++; else outside++; } });
        return {maxMiss, lockRatio: all / frames, lockRatioInCleanReference: cleanCount ? inClean / cleanCount : 0, lockRatioOutsideCleanReference: frames - cleanCount ? outside / (frames - cleanCount) : 0};
    })};
});

// Field matching (B): stateless per picture, so lock figures count pictures
// judged film. Residual combing is the comb fraction of the picture that would
// be shown: the own fields (c) for a weave, previous bottom + own top (p) for a
// join, the chosen match for field matching; repeats are not shown.
function stats(values) {
    const v = values.slice().sort((x, y) => x - y);
    return v.length ? {n: v.length, mean: v.reduce((x, y) => x + y, 0) / v.length, p50: v[Math.floor(v.length * .5)], p95: v[Math.floor(v.length * .95)]} : {n: 0, mean: NaN, p50: NaN, p95: NaN};
}
const aDet = detectors.at(-1);
const aRows = aDet.rows.slice(0, frames);
const bRows = judged.slice(0, frames);
const sumArr = f => f.reduce((x, y) => x + y, 0);
const filmFlags = bRows.map(r => r.film ? 1 : 0);
const filmRuns = runs(filmFlags);
let filmClean = 0, filmOutside = 0;
bRows.forEach((r, i) => { if (r.film) { if (clean[i]) filmClean++; else filmOutside++; } });
const topEvents = [];
events.forEach((e, i) => { if (e === 1) topEvents.push(i); });
const rescueFrames = [];
bRows.forEach((r, i) => { if (r.rescue) rescueFrames.push(i); });
const rescueHit = rescueFrames.filter(i => events[i] === 1 || events[i - 1] === 1).length;
const eventHit = topEvents.filter(i => bRows[i].rescue || bRows[i + 1]?.rescue).length;
const bComb = [], aComb = [], bothA = [], bothB = [];
aRows.forEach((r, i) => {
    const m = matches[i];
    let a;
    if (r.kind === 'weave') a = m.combs[1];
    else if (r.kind === 'join') a = m.combs[0];
    if (a !== undefined) aComb.push(a);
    if (bRows[i].film) bComb.push(bRows[i].best);
    if (a !== undefined && bRows[i].film) { bothA.push(a); bothB.push(bRows[i].best); }
});
let transitions = 0, transitionsAtCut = 0;
for (let i = 1; i < frames; i++) {
    if (filmFlags[i - 1] && !filmFlags[i]) { transitions++; if (aRows[i].cut || aRows[i - 1].cut) transitionsAtCut++; }
}
const picks = {p: 0, c: 0, n: 0};
bRows.forEach(r => picks[r.pick]++);
const matcherResult = {
    filmRatio: sumArr(filmFlags) / frames, filmInCleanReference: cleanCount ? filmClean / cleanCount : 0,
    filmOutsideCleanReference: frames - cleanCount ? filmOutside / (frames - cleanCount) : 0,
    episodes: filmRuns.length, meanFilmFrames: filmRuns.length ? sumArr(filmRuns) / filmRuns.length : 0, maxFilmFrames: Math.max(0, ...filmRuns),
    picks, rescues: rescueFrames.length, rescuePrecision: rescueFrames.length ? rescueHit / rescueFrames.length : NaN, topEventRecall: topEvents.length ? eventHit / topEvents.length : NaN,
    transitions, transitionsAtCut, residualComb: {a: stats(aComb), b: stats(bComb), bothA: stats(bothA), bothB: stats(bothB)}
};

// Hybrid (C): conservative repeat votes + comb safety valve, field matching
// while unlocked. Driven by the detector's raw per-picture classes and cuts.
const hybrid = runHybrid(aRows.map(r => ({cls: Math.max(0, r.cls), cut: r.cut, low: r.low})), matches.slice(0, frames), judged.slice(0, frames));
const cFilm = hybrid.rows.map(r => r.mode === 'L' || r.mode === 'M' ? 1 : 0);
const cLocked = hybrid.rows.filter(r => r.mode === 'L').length;
let cClean = 0, cOutside = 0, cPhase = 0, cPhaseOk = 0;
hybrid.rows.forEach((r, i) => {
    if (cFilm[i]) { if (clean[i]) cClean++; else cOutside++; }
    if (r.mode === 'L') { cPhase++; if (r.phase === phase.top) cPhaseOk++; }
});
const cRuns = runs(cFilm);
const cLockedRuns = runs(hybrid.rows.map(r => r.mode === 'L' || r.mode === 'X' ? 1 : 0));
const cShown = hybrid.rows.filter(r => r.shown).map(r => r.comb);
// Regret: shown pictures whose comb is more than twice the best match and
// above 1% teeth, i.e. a clearly cleaner weave existed.
const regret = (shown, best) => shown.length ? shown.filter((v, i) => v > 2 * best[i] && v > .01).length / shown.length : NaN;
const aShownBest = [], aShownComb = [];
aRows.forEach((r, i) => {
    const v = r.kind === 'weave' ? matches[i].combs[1] : r.kind === 'join' ? matches[i].combs[0] : undefined;
    if (v !== undefined) { aShownComb.push(v); aShownBest.push(matches[i].best); }
});
const cShownBest = [], cShownCombL = [];
hybrid.rows.forEach((r, i) => { if (r.mode === 'L' && r.shown) { cShownCombL.push(r.comb); cShownBest.push(matches[i].best); } });
const hybridResult = {
    regretA: regret(aShownComb, aShownBest), regretC: regret(cShownCombL, cShownBest),
    filmRatio: sumArr(cFilm) / frames, lockedRatio: cLocked / frames, filmInCleanReference: cleanCount ? cClean / cleanCount : 0,
    filmOutsideCleanReference: frames - cleanCount ? cOutside / (frames - cleanCount) : 0,
    episodes: cRuns.length, meanFilmFrames: cRuns.length ? sumArr(cRuns) / cRuns.length : 0, maxFilmFrames: Math.max(0, ...cRuns),
    lockEpisodes: cLockedRuns.length, meanLockFrames: cLockedRuns.length ? sumArr(cLockedRuns) / cLockedRuns.length : 0, maxLockFrames: Math.max(0, ...cLockedRuns),
    phaseAgreement: cPhase ? cPhaseOk / cPhase : NaN, releases: hybrid.reasons, residualComb: stats(cShown),
    modes: hybrid.rows.reduce((acc, r) => (acc[r.mode] = (acc[r.mode] || 0) + 1, acc), {})
};

// Parameter sweep for C (--sweep 1): one value at a time around the defaults,
// plus a grid for the comb safety valve.
let sweepLines = [];
if (a.sweep) {
    const detRows = aRows.map(r => ({cls: Math.max(0, r.cls), cut: r.cut, low: r.low}));
    const summarize = overrides => {
        const h = runHybrid(detRows, matches.slice(0, frames), judged.slice(0, frames), overrides);
        let locked = 0, filmClean = 0, filmOut = 0, shown = 0, bad = 0;
        const src = {repeats: 0, scores: 0}; let dropped = 0;
        h.rows.forEach((r, i) => {
            if (r.mode === 'L') locked++;
            if (r.mode === 'L') { src[r.source]++; if (!r.shown) dropped++; }
            if (r.mode === 'L' || r.mode === 'M') { if (clean[i]) filmClean++; else filmOut++; }
            if (r.mode === 'L' && r.shown) { shown++; if (r.comb > 2 * matches[i].best && r.comb > .01) bad++; }
        });
        const lockedRuns = runs(h.rows.map(r => r.mode === 'L' || r.mode === 'X' ? 1 : 0));
        return `locked ${(100 * locked / frames).toFixed(1)}%  film clean ${(100 * filmClean / Math.max(1, cleanCount)).toFixed(1)}%  film outside ${(100 * filmOut / Math.max(1, frames - cleanCount)).toFixed(1)}%  runs ${lockedRuns.length}  regret ${shown ? (100 * bad / shown).toFixed(2) : 'n/a'}%  releases ${JSON.stringify(h.reasons)}  lockedBy ${JSON.stringify(src)}  droppedByLock ${(100 * dropped / frames).toFixed(1)}%`;
    };
    sweepLines.push('', '== sweep of C parameters ==', `defaults: ${summarize({})}`);
    for (const valveFactor of [1.5, 2, 3, 4]) for (const valveFloor of [.004, .008, .012, .02, .04]) sweepLines.push(`valveFactor ${valveFactor} valveFloor ${valveFloor}: ${summarize({valveFactor, valveFloor})}`);
    for (const scoreRunnerUpMin of [.002, .004, .008, .016]) sweepLines.push(`scoreRunnerUpMin ${scoreRunnerUpMin}: ${summarize({scoreRunnerUpMin})}`);
    sweepLines.push(`engine (votesOnly, no matching): ${summarize({scoreAcquire: false, matchUnlocked: false})}`);
    sweepLines.push(`votesOnly: ${summarize({scoreAcquire: false})}`);
    sweepLines.push(`dropNeedsRepeat: ${summarize({dropNeedsRepeat: true})}`);
    sweepLines.push(`votesOnly+dropNeedsRepeat: ${summarize({scoreAcquire: false, dropNeedsRepeat: true})}`);
    sweepLines.push(`scoreNeedsCandidate: ${summarize({scoreNeedsCandidate: true})}`);
    for (const lockConfirmations of [2, 3, 4, 5]) sweepLines.push(`lockConfirmations ${lockConfirmations}: ${summarize({lockConfirmations})}`);
    for (const maxMiss of [6, 12, 24, 48]) sweepLines.push(`maxMiss ${maxMiss}: ${summarize({maxMiss})}`);
    for (const scoreRatio of [1.5, 2.5, 4, 1e9]) sweepLines.push(`scoreRatio ${scoreRatio === 1e9 ? 'off' : scoreRatio}: ${summarize({scoreRatio})}`);
}

let splice;
if (a.spliceIdet) {
    const tail = idetEvents(readFileSync(a.spliceIdet, 'utf8'));
    const joined = new Uint8Array(frames + tail.length);
    joined.set(events); joined.set(tail, frames);
    splice = [];
    for (const maxMiss of [2, 4, 8, 16, 1e9]) {
        for (const marked of [true, false]) {
            const lock = simulateFlywheel(joined, {maxMiss, cuts: cuts.concat(new Array(tail.length).fill(0)), forcedCuts: marked ? [frames] : []});
            let falseLock = 0;
            for (let i = frames; i < joined.length; i++) falseLock += lock[i];
            splice.push({maxMiss: maxMiss === 1e9 ? 'inf' : maxMiss, spliceMarkedAsCut: marked, tailFrames: tail.length, falseLockFrames: falseLock, falseLockRatio: falseLock / tail.length});
        }
    }
}

// ---- report -------------------------------------------------------------------

const out = [];
out.push(`input: ${a.input}  ss=${a.ss} t=${a.t}  ${W}x${H}  frames=${frames}`);
out.push(`telecine.js revisions: ${sources.map(s => s.name).join(', ')}${identical ? ' (last revision == working tree)' : ''}`);
out.push(`idet reference: top=${phase.events[0]} bottom=${phase.events[1]} neither=${frames - phase.events[0] - phase.events[1]}; global phase (frame index mod 5): top=${phase.top} (${pct(phase.topShare, 1)}), bottom=${phase.bottom} (${pct(phase.bottomShare, 1)})`);
out.push(`clean reference cadence frames (+-15 window, >=3 events, all at global phase): ${cleanCount} (${pct(cleanCount, frames)})`);
notes.forEach(t => out.push('note: ' + t));
for (const r of results) {
    out.push('', `== detector: ${r.name} ==`);
    out.push('per-frame raw classification vs idet (rows idet, columns detector)', '            det:none  det:top  det:bottom');
    CLASS.forEach((c, i) => out.push(`  idet:${c.padEnd(7)}${r.confusion[i].map(v => String(v).padStart(9)).join(' ')}`));
    const c = r.confusion;
    const pr = k => `precision ${pct(c[k][k], c[0][k] + c[1][k] + c[2][k])} recall ${pct(c[k][k], c[k][0] + c[k][1] + c[k][2])}`;
    out.push(`  accuracy ${pct(c[0][0] + c[1][1] + c[2][2], c.flat().reduce((s, v) => s + v, 0))}; top: ${pr(1)}; bottom: ${pr(2)}; frames without comparison: ${r.noComparison}`);
    out.push(`lock (non-null decision): ${pct(r.lockFrames, frames)} of frames; in clean reference ${pct(r.lockRatioInCleanReference * 1e3, 1e3)}; outside ${pct(r.lockRatioOutsideCleanReference * 1e3, 1e3)}`);
    out.push(`  episodes ${r.lockEpisodes} (shorter than 15 frames: ${r.shortLocks}), mean ${r.meanLockFrames.toFixed(1)} frames (${r.meanLockSeconds.toFixed(2)} s), max ${r.maxLockFrames} frames`);
    out.push(`  pattern held (incl. null decisions): ${pct(r.heldRatio * 1e3, 1e3)}, episodes ${r.heldEpisodes}, mean ${r.meanHeldFrames.toFixed(1)} frames; null while held: ${r.outputNullWhileHeld}`);
    out.push(`  reset-free stretches: ${r.resets} resets, mean stretch ${r.meanStretchFrames.toFixed(1)} frames; frames in stretches >= 15: ${pct(r.lockableFrameRatio * 1e3, 1e3)}`);
    out.push(`  flags: cut ${r.flags.cut}, mixed ${r.flags.mixed}, lowMotion ${r.flags.lowMotion}`);
    out.push(`unlock reasons while locked (all calls in parentheses):`);
    for (const k of new Set([...Object.keys(r.unlockReasonsWhileHeld), ...Object.keys(r.unlockReasonsAll)])) out.push(`  ${String(r.unlockReasonsWhileHeld[k] || 0).padStart(6)} (${r.unlockReasonsAll[k]})  ${k}`);
    const chk = checks[results.indexOf(r)];
    if (chk) out.push(`diagnostics self-check: strip ${chk.classesMatch ? 'matches' : 'DIFFERS from'} harness classes; lock marks ${chk.locksMatch}/${chk.stripLength} match; scores ${chk.scoresMatch ? 'match' : 'DIFFER'} (${chk.scores.join(',')}) state ${chk.state} margin ${chk.margin}`);
    if (r.diagnostics) out.push(`detector diagnostics: locks ${r.diagnostics.locks}, counts ${JSON.stringify(r.diagnostics.counts)}`);
    out.push(`phase (frames with a film decision) vs idet global phase: agree ${r.phase.agree}/${r.phase.heldFrames} (${pct(r.phase.agree, r.phase.heldFrames)}), top/bottom swapped ${r.phase.swappedTopBottom}`);
    out.push(`phase vs idet events within +-15 pictures (>=2 events nearby): all fit ${r.phase.localAgree}/${r.phase.localFrames} (${pct(r.phase.localAgree, r.phase.localFrames)})`);
}
out.push('', '== idealised flywheel on the idet reference (upper bound, not an implementation) ==',
    'maxMiss cutRelock  lock    inClean  outsideClean  episodes');
for (const v of variants) out.push(`${String(v.maxMiss).padStart(7)} ${String(v.cutRelock).padEnd(9)} ${pct(v.lockRatio * 1e3, 1e3).padStart(7)} ${pct(v.lockRatioInCleanReference * 1e3, 1e3).padStart(8)} ${pct(v.lockRatioOutsideCleanReference * 1e3, 1e3).padStart(12)} ${String(v.episodes).padStart(9)}`);
{
    const m = matcherResult, w = results.at(-1), f = x => x.toFixed(4), P = (x, y) => (100 * x).toFixed(1) + '%';
    out.push('', '== B: field matching (evaluation only) vs A: working-tree detector ==',
        'metric                                 A (detector)      B (field matching)',
        `weave/lock ratio (overall)             ${P(w.lockRatio).padEnd(17)} ${P(m.filmRatio)}`,
        `  inside clean reference               ${P(w.lockRatioInCleanReference).padEnd(17)} ${P(m.filmInCleanReference)}`,
        `  outside clean reference              ${P(w.lockRatioOutsideCleanReference).padEnd(17)} ${P(m.filmOutsideCleanReference)}`,
        `episodes / mean / max (frames)         ${[w.lockEpisodes, w.meanLockFrames.toFixed(1), w.maxLockFrames].join(' / ').padEnd(17)} ${[m.episodes, m.meanFilmFrames.toFixed(1), m.maxFilmFrames].join(' / ')}`,
        `residual comb of shown pictures mean   ${f(m.residualComb.a.mean).padEnd(17)} ${f(m.residualComb.b.mean)}   (p95 ${f(m.residualComb.a.p95)} / ${f(m.residualComb.b.p95)}; pictures ${m.residualComb.a.n} / ${m.residualComb.b.n})`,
        `  on pictures both treat as film       ${f(m.residualComb.bothA.mean).padEnd(17)} ${f(m.residualComb.bothB.mean)}   (p95 ${f(m.residualComb.bothA.p95)} / ${f(m.residualComb.bothB.p95)}; pictures ${m.residualComb.bothA.n})`,
        `phase agreement with idet              ${P(w.phase.agreeRatio).padEnd(17)} rescues at top events: precision ${P(m.rescuePrecision)}, recall ${P(m.topEventRecall)}`,
        `releases (film -> not film)            ${String(Object.values(w.diagnostics?.counts ?? {}).reduce((x, y) => x + y, 0)).padEnd(17)} ${m.transitions} (${m.transitionsAtCut} at a cut flag); stateless, no reasons`,
        `picks p/c/n, rescues (B)               ${''.padEnd(17)} ${m.picks.p}/${m.picks.c}/${m.picks.n}, ${m.rescues}`);
    const c = hybridResult;
    out.push('', '== C: hybrid (repeat votes + comb valve, field matching while unlocked) ==',
        `film ratio overall / inside clean / outside   ${P(c.filmRatio)} / ${P(c.filmInCleanReference)} / ${P(c.filmOutsideCleanReference)}   (locked ${P(c.lockedRatio)}; modes ${JSON.stringify(c.modes)})`,
        `film runs / mean / max (frames)               ${c.episodes} / ${c.meanFilmFrames.toFixed(1)} / ${c.maxFilmFrames}`,
        `locked runs (cut pictures included) / mean / max  ${c.lockEpisodes} / ${c.meanLockFrames.toFixed(1)} / ${c.maxLockFrames}`,
        `residual comb of shown pictures mean / p95    ${f(c.residualComb.mean)} / ${f(c.residualComb.p95)} (pictures ${c.residualComb.n})`,
        `phase agreement with idet (locked pictures)   ${P(c.phaseAgreement)}`,
        `regret (shown weave with a clearly cleaner match available)  A ${P(c.regretA)}  C-locked ${P(c.regretC)}`,
        `releases by reason                            ${JSON.stringify(c.releases)}`);
}
out.push('', '== same flywheel (cutRelock) fed with the detector raw classes ==');
for (const o of onDetector) for (const v of o.variants) out.push(`  ${o.name} maxMiss ${v.maxMiss}: lock ${pct(v.lockRatio * 1e3, 1e3)}, in clean ${pct(v.lockRatioInCleanReference * 1e3, 1e3)}, outside ${pct(v.lockRatioOutsideCleanReference * 1e3, 1e3)}`);
if (splice) {
    out.push('', `== flywheel false lock after splicing ${a.spliceIdet} (${splice[0].tailFrames} frames) ==`);
    for (const s of splice) out.push(`  maxMiss ${String(s.maxMiss).padStart(3)} spliceMarkedAsCut ${String(s.spliceMarkedAsCut).padEnd(5)} false-lock frames ${s.falseLockFrames} (${pct(s.falseLockFrames, s.tailFrames)})`);
}
out.push(...sweepLines);
console.log(out.join('\n'));

if (a.json) writeFileSync(a.json, JSON.stringify({input: a.input, ss: a.ss, t: a.t, frames, phase, cleanCount, results, flywheel: variants, flywheelOnDetector: onDetector, fieldMatching: matcherResult, hybrid: hybridResult, splice}, null, 1));
if (a.dump) {
    // One row per picture: the idet event, then per detector the raw class,
    // film decision, whether a phase is held, the phase (top/bottom slot) and
    // the cut flag.
    const header = ['frame', 'idet', 'clean', 'fm_pick', 'fm_film', 'fm_best', 'fm_own'];
    for (const d of detectors) header.push(...['cls', 'kind', 'held', 'top', 'bottom', 'cut'].map(k => `${d.name}_${k}`));
    const lines = [header.join('\t')];
    for (let i = 0; i < frames; i++) {
        const row = [i, CLASS[events[i]], clean[i], bRows[i].pick, +bRows[i].film, bRows[i].best.toFixed(4), bRows[i].own.toFixed(4)];
        for (const d of detectors) {
            const r = d.rows[i];
            row.push(CLASS[r.cls] ?? '-', r.kind ?? '-', +r.held, r.phase ? r.phase.top : '-', r.phase ? r.phase.bottom : '-', +r.cut);
        }
        lines.push(row.join('\t'));
    }
    writeFileSync(a.dump, lines.join('\n') + '\n');
}
