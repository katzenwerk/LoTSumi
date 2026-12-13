#!/usr/bin/env node
// Runs eval.mjs over many recordings and tabulates the results.
//
// For every input (a .ts file, or a directory searched for .ts files) and every
// requested hint, eval.mjs is run on the working-tree engine/telecine.js. The
// per-picture dump, the JSON report and the text log are kept in the output
// directory, and three tables are written:
//   summary.tsv   one row per input and hint: idet repeat density, lock ratio,
//                 locked pictures that still show motion, pictures dropped on
//                 those, residual comb of the pictures shown
//   segments.tsv  locked stretches with their start and end times, to find
//                 them in a player
//   summary.txt   the summary as an aligned table (also printed)
//
// Usage:
//   node tools/telecine-eval/batch.mjs [options] FILE|DIR ...
//   --hint standard|film|both   hint(s) to evaluate (default both)
//   --out DIR                   output directory (default ./telecine-batch)
//   --jobs N                    parallel runs (default half the CPUs, at most 4)
//   --ss SEC --t SEC            evaluate only this part of every input
//
// idet (ffmpeg) is a heuristic reference, not ground truth: a recording with
// many idet repeats is likely telecined, one with none is likely video.

import {spawn} from 'node:child_process';
import {mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PERIOD = 1001 / 30000;
const MOTION = .02;          // own-field comb that counts as visible motion (as in telecine.js)
const SEGMENT_GAP = 60;      // locked runs closer than this (pictures) are reported as one stretch
const SEGMENT_MIN = 30;      // shorter stretches are left out of segments.tsv

function parse() {
    const opts = {hint: 'both', out: 'telecine-batch', jobs: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))), inputs: []};
    const a = process.argv.slice(2);
    for (let i = 0; i < a.length; i++) {
        if (a[i].startsWith('--')) opts[a[i].slice(2)] = a[++i];
        else opts.inputs.push(a[i]);
    }
    if (!opts.inputs.length) {
        console.error('usage: batch.mjs [--hint standard|film|both] [--out DIR] [--jobs N] [--ss SEC --t SEC] FILE|DIR ...');
        process.exit(2);
    }
    if (!['standard', 'film', 'both'].includes(opts.hint)) throw new Error(`--hint: ${opts.hint}`);
    opts.jobs = Number(opts.jobs);
    return opts;
}

function collect(paths) {
    const files = [];
    for (const p of paths) {
        if (statSync(p).isDirectory()) {
            for (const name of readdirSync(p).sort()) if (/\.(m2)?ts$/i.test(name)) files.push(join(p, name));
        } else files.push(p);
    }
    return files.map(f => resolve(f));
}

function run(file, hint, opts) {
    const id = `${basename(file).replace(/\.[^.]+$/, '')}.${hint}`;
    const base = join(opts.out, id);
    const args = [join(here, 'eval.mjs'), '--input', file, '--tmp', join(opts.out, 'tmp', id),
        '--dump', `${base}.tsv`, '--json', `${base}.json`];
    if (hint === 'film') args.push('--hint', 'film');
    if (opts.ss) args.push('--ss', opts.ss);
    if (opts.t) args.push('--t', opts.t);
    return new Promise(done => {
        const child = spawn(process.execPath, args, {stdio: ['ignore', 'pipe', 'pipe']});
        let log = '';
        child.stdout.on('data', d => log += d);
        child.stderr.on('data', d => log += d);
        child.on('close', code => {
            writeFileSync(`${base}.txt`, log);
            done({file, hint, id, base, ok: code === 0 && existsSync(`${base}.tsv`)});
        });
    });
}

function summarize(job, ss) {
    const lines = readFileSync(`${job.base}.tsv`, 'utf8').trim().split('\n');
    const head = lines.shift().split('\t');
    const col = Object.fromEntries(head.map((h, i) => [h, i]));
    const rows = lines.map(l => l.split('\t'));
    const n = rows.length;
    let repeats = 0, locked = 0, moving = 0, dropped = 0;
    const segments = [];
    let start = -1, last = -1;
    rows.forEach((r, i) => {
        if (r[col.idet] === 'top' || r[col.idet] === 'bottom') repeats++;
        const kind = r[col.work_kind];
        if (kind === '-') return;
        locked++;
        if (Number(r[col.fm_own]) >= MOTION) {
            moving++;
            if (kind === 'repeat') dropped++;
        }
        if (start < 0 || i - last > SEGMENT_GAP) {
            if (start >= 0) segments.push([start, last + 1]);
            start = i;
        }
        last = i;
    });
    if (start >= 0) segments.push([start, last + 1]);
    let comb = {};
    try { comb = JSON.parse(readFileSync(`${job.base}.json`, 'utf8')).fieldMatching?.residualComb?.a ?? {}; } catch {}
    const offset = Number(ss || 0);
    return {
        name: basename(job.file), hint: job.hint, frames: n, seconds: n * PERIOD,
        idetRate: repeats / n, lockRatio: locked / n, moving, dropped,
        combMean: comb.mean, combP95: comb.p95,
        segments: segments.filter(([a, b]) => b - a >= SEGMENT_MIN).map(([a, b]) => ({
            start: offset + a * PERIOD, end: offset + b * PERIOD, frames: b - a,
            moving: rows.slice(a, b).filter(r => r[col.work_kind] !== '-' && Number(r[col.fm_own]) >= MOTION).length
        }))
    };
}

const clock = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const num = (v, d = 4) => Number.isFinite(v) ? v.toFixed(d) : '-';
const pct = v => `${(100 * v).toFixed(1)}%`;

const opts = parse();
opts.out = resolve(opts.out);
mkdirSync(join(opts.out, 'tmp'), {recursive: true});
const files = collect(opts.inputs);
const hints = opts.hint === 'both' ? ['standard', 'film'] : [opts.hint];
const queue = files.flatMap(file => hints.map(hint => ({file, hint})));
const results = [];
let next = 0, finished = 0;
console.error(`${queue.length} runs (${files.length} inputs × ${hints.join(', ')}), ${opts.jobs} at a time → ${opts.out}`);
await Promise.all(Array.from({length: Math.min(opts.jobs, queue.length)}, async () => {
    while (next < queue.length) {
        const {file, hint} = queue[next++];
        const job = await run(file, hint, opts);
        finished++;
        if (job.ok) results.push(summarize(job, opts.ss));
        console.error(`[${finished}/${queue.length}] ${job.ok ? 'ok    ' : 'FAILED'} ${job.id}${job.ok ? '' : ` (see ${job.base}.txt)`}`);
    }
}));
results.sort((x, y) => x.name.localeCompare(y.name) || hints.indexOf(x.hint) - hints.indexOf(y.hint));

const header = ['file', 'hint', 'frames', 'seconds', 'idet_repeats_per_frame', 'lock_ratio', 'locked_moving', 'dropped_moving', 'residual_comb_mean', 'residual_comb_p95'];
writeFileSync(join(opts.out, 'summary.tsv'), [header.join('\t'), ...results.map(r =>
    [r.name, r.hint, r.frames, r.seconds.toFixed(1), r.idetRate.toFixed(4), r.lockRatio.toFixed(4), r.moving, r.dropped, num(r.combMean), num(r.combP95)].join('\t'))].join('\n') + '\n');
writeFileSync(join(opts.out, 'segments.tsv'), [['file', 'hint', 'start', 'end', 'start_sec', 'end_sec', 'frames', 'locked_moving'].join('\t'),
    ...results.flatMap(r => r.segments.map(s => [r.name, r.hint, clock(s.start), clock(s.end), s.start.toFixed(1), s.end.toFixed(1), s.frames, s.moving].join('\t')))].join('\n') + '\n');

const table = [['ファイル', 'ヒント', '秒', 'idet繰り返し/枚', 'ロック', '動きあり', 'うち落とした', '残る縞(平均)', 'ロック区間']];
for (const r of results) table.push([r.name, r.hint, r.seconds.toFixed(0), r.idetRate.toFixed(3), pct(r.lockRatio), r.moving, r.dropped, num(r.combMean), r.segments.length]);
const width = table[0].map((_, c) => Math.max(...table.map(row => [...String(row[c])].reduce((w, ch) => w + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0))));
const pad = (v, w) => String(v) + ' '.repeat(w - [...String(v)].reduce((s, ch) => s + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0));
const text = table.map(row => row.map((v, c) => pad(v, width[c])).join('  ')).join('\n') + '\n';
writeFileSync(join(opts.out, 'summary.txt'), text);
process.stdout.write(text);
console.error(`\nsummary.tsv / segments.tsv / summary.txt in ${opts.out}; per-run dumps: <name>.<hint>.tsv / .json / .txt`);
