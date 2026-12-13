const FRAME_PERIOD = 1001 / 30000;
const PTS_TOLERANCE = .004;
const COLUMNS = 96, ROWS = 54;
const TILE_WIDTH = 16, TILE_HEIGHT = 9;
const PIXELS = COLUMNS * ROWS;
const CYCLE = 5;
const TOP = 1, BOTTOM = 2;

// Rules and the evidence behind each value: docs/ivtc-spec.md.
const LOCK_CONFIRMATIONS = 3;       // consistent repeats (both fields) that lock
const FILM_LOCK_CONFIRMATIONS = 2;  // the same when the caller hints that the programme is film
const CANDIDATE_TIMEOUT = 30;       // pictures after which an unconfirmed candidate is forgotten
const SCORE_WINDOW = 20;            // pictures summed to restore a recently released phase
const SCORE_MOTION_PICTURES = 3;    // combed pictures needed to trust those sums
const SCORE_RATIO = 2.5;            // runner-up must exceed the best phase by this factor
const RECOVERY_WINDOW = 150;        // pictures after a release in which sums may restore it
const VALVE_FACTOR = 2;             // release when the woven comb exceeds this times the mean ...
const VALVE_RUN = 2;                // consecutive over-threshold pictures that release
const VALVE_FLOOR = .012;           // ... and this fraction
const MEAN_PICTURES = 30;           // length of the running mean
const MAX_MISS = 12;                // expected repeats missed on moving pictures before release
const OWN_COMB_MOTION = .02;        // own-field comb that counts as visible motion
const REPEAT_MAX_DIFF = 2;           // mean luma difference a repeated field may still show (encoder noise)
const REPEAT_RATIO = .28;           // repeated field's difference relative to the other field
const LOG_LIMIT = 20000;           // diagnostics: lock and release events kept (a long session stays under ~2 MB)
const STRIP_LENGTH = 60;            // diagnostics: pictures kept in the rolling strips
const MOTION_RATIO = .18;
const REPEAT_MIN_MOTION = PIXELS * 1.25;
const FINE_COLUMNS = 192, FINE_ROWS = 108;
const COMB_TOOTH = 8;

function sample(frame, out) {
    const plane = frame.planes[0];
    const y = new Uint8Array(frame.buffer, plane.offset, plane.length);
    let i = 0;
    for (let row = 0; row < ROWS; row++) {
        // Preserve parity and use neighboring source scanlines for comb checks.
        const line = Math.floor((row + .4) * plane.height / (2 * ROWS)) * 2 - 1;
        const base = Math.max(1, Math.min(plane.height - 5, line)) * plane.stride;
        for (let col = 0; col < COLUMNS; col++, i += 4) {
            const x = Math.floor(col * plane.width / COLUMNS);
            const end = Math.min(x + 3, plane.width - 1);
            for (let fieldLine = 0; fieldLine < 4; fieldLine++) {
                const offset = base + fieldLine * plane.stride;
                out[i + fieldLine] = (y[offset + x] + y[offset + end] + 1) >> 1;
            }
        }
    }
}


// Four consecutive scanlines per sample point (bottom, top, bottom, top
// parity) on a finer grid, used to measure combing of a woven picture.
function sampleFine(frame, out) {
    const plane = frame.planes[0];
    const y = new Uint8Array(frame.buffer, plane.offset, plane.length);
    let i = 0;
    for (let row = 0; row < FINE_ROWS; row++) {
        const line = Math.floor((row + .4) * plane.height / (2 * FINE_ROWS)) * 2 - 1;
        const base = Math.max(1, Math.min(plane.height - 5, line)) * plane.stride;
        for (let col = 0; col < FINE_COLUMNS; col++, i += 4) {
            const x = Math.floor(col * plane.width / FINE_COLUMNS);
            for (let k = 0; k < 4; k++) out[i + k] = y[base + k * plane.stride + x];
        }
    }
}

function fineTooth(a, b, c) {
    const x = b - a, y = b - c;
    return (x > COMB_TOOTH && y > COMB_TOOTH) || (x < -COMB_TOOTH && y < -COMB_TOOTH);
}

// Fraction of comb teeth in the picture woven from the top field of `top` and
// the bottom field of `bottom`.
function combFraction(top, bottom) {
    let teeth = 0;
    for (let i = 0; i < top.length; i += 4) {
        teeth += Number(fineTooth(bottom[i], top[i + 1], bottom[i + 2])) +
            Number(fineTooth(top[i + 1], bottom[i + 2], top[i + 3]));
    }
    return teeth / (top.length / 2);
}

// Slots p and p + 1 of the cadence weave the previous bottom field (index 0),
// the others the picture's own (index 1).
function matchIndex(phase, index) {
    return (index % CYCLE - phase + CYCLE) % CYCLE <= 1 ? 0 : 1;
}

function tooth(a, b, c) {
    const x = b - a, y = b - c;
    return (x > 8 && y > 8) || (x < -8 && y < -8);
}

function compare(current, prior, first) {
    let top = 0, bottom = 0, same = 0, joined = 0, localTop = false, localBottom = false;
    let localSame = false, localJoined = false;
    for (let row = 0; row < ROWS; row += TILE_HEIGHT) {
        for (let col = 0; col < COLUMNS; col += TILE_WIDTH) {
            let topMotion = 0, bottomMotion = 0, topActive = 0, bottomActive = 0;
            let sameComb = 0, joinedComb = 0;
            for (let j = row; j < row + TILE_HEIGHT; j++) {
                let i = (j * COLUMNS + col) * 4;
                const end = i + TILE_WIDTH * 4;
                for (; i < end; i += 4) {
                    const a = current[i], b = current[i + 1], c = current[i + 2], d = current[i + 3];
                    const dt = Math.abs(b - prior[i + 1]), db = Math.abs(c - prior[i + 2]);
                    topMotion += dt;
                    bottomMotion += db;
                    topActive += dt >= 4;
                    bottomActive += db >= 4;
                    sameComb += Number(tooth(a, b, c)) + Number(tooth(b, c, d));
                    const x = first === TOP ? prior[i] : a;
                    const y = first === TOP ? b : prior[i + 1];
                    const z = first === TOP ? prior[i + 2] : c;
                    const w = first === TOP ? d : prior[i + 3];
                    joinedComb += Number(tooth(x, y, z)) + Number(tooth(y, z, w));
                }
            }
            top += topMotion;
            bottom += bottomMotion;
            same += sameComb;
            joined += joinedComb;
            // Motion in the allegedly repeated field can be confined to a ticker.
            const topMoving = topActive >= 8, bottomMoving = bottomActive >= 8;
            const topVeto = topMoving && topMotion > bottomMotion * MOTION_RATIO;
            const bottomVeto = bottomMoving && bottomMotion > topMotion * MOTION_RATIO;
            localTop ||= topVeto;
            localBottom ||= bottomVeto;
            // Prefer the cadence's pairing, but veto local combing it introduces.
            localSame ||= sameComb > 20 && sameComb - joinedComb > 12;
            localJoined ||= joinedComb > 20 && joinedComb - sameComb > 12;
        }
    }
    const low = Math.min(top, bottom), high = Math.max(top, bottom);
    const repeat = low <= PIXELS * REPEAT_MAX_DIFF && high >= REPEAT_MIN_MOTION && low <= high * REPEAT_RATIO
        ? top < bottom ? TOP : BOTTOM : 0;
    return {
        repeat, cut: low >= PIXELS * 16,
        lowMotion: high < REPEAT_MIN_MOTION,
        localMotion: (localTop ? TOP : 0) | (localBottom ? BOTTOM : 0),
        mixed: repeat === TOP ? localTop : repeat === BOTTOM && localBottom,
        badSame: localSame || same > PIXELS * 2 * .045 || same - joined > PIXELS * 2 * .008,
        badJoined: localJoined || joined > PIXELS * 2 * .045 || joined - same > PIXELS * 2 * .008
    };
}

export class TelecineDetector {
    #current = new Uint8Array(PIXELS * 4);
    #prior = new Uint8Array(PIXELS * 4);
    #fine = new Uint8Array(FINE_COLUMNS * FINE_ROWS * 4);
    #finePrior = new Uint8Array(FINE_COLUMNS * FINE_ROWS * 4);
    #decisions = new WeakMap();
    #index = -1;
    #valid = 0;
    #pattern;              // {top, bottom} of the held phase, undefined when unlocked
    #candidate = -1;
    #confirmations = 0;
    #lockConfirmations = LOCK_CONFIRMATIONS;
    #sawTop = false;
    #sawBottom = false;
    #lastEvent = -Infinity;
    #mean = 0;
    #meanCount = 0;
    #valveRun = 0;
    #misses = 0;
    #recent = [];          // per picture {index, combs: [previous, own]} for the sums
    #lastPhase = -1;
    #lastRelease = -Infinity;
    #stats;
    #char = '|';
    #lastPts;
    #format;

    // `hint`: 'film' when the caller knows the programme is likely 24-frame
    // material (anime, cinema); null for the standard rules.
    constructor({hint = null} = {}) {
        this.setHint(hint);
    }

    // Takes effect from the next vote; a held lock is kept.
    setHint(hint) {
        this.#lockConfirmations = hint === 'film' ? FILM_LOCK_CONFIRMATIONS : LOCK_CONFIRMATIONS;
    }

    // Opt-in diagnostics: counts and remembers why locks end. Nothing is
    // recorded unless this has been called.
    enableDiagnostics() {
        this.#stats ??= {
            counts: {}, locks: 0, run: 0, lastRun: 0, sinceCut: 0, last: undefined, log: [],
            frames: 0, passes: 0, classes: '', states: ''
        };
        return this.#stats;
    }

    // The recorded values plus a snapshot of the current state. Classes: T/B
    // repeated top/bottom field (lower case: local motion elsewhere), . none,
    // ? none on a low-motion picture, X cut, | break. States: L locked, H
    // locked and missing expected repeats, - unlocked.
    get diagnostics() {
        const stats = this.#stats;
        if (!stats) return undefined;
        stats.state = !this.#pattern ? 'unlocked' : this.#misses > 0 ? 'holding' : 'locked';
        stats.missesLeft = this.#pattern ? Math.max(0, MAX_MISS - this.#misses) : undefined;
        stats.pattern = this.#pattern && {...this.#pattern};
        stats.scores = this.#phaseSums();
        const ranked = stats.scores.map((score, phase) => ({score, phase})).sort((x, y) => x.score - y.score);
        stats.margin = Number((ranked[1].score - ranked[0].score).toFixed(3));
        stats.index = this.#index;
        return stats;
    }

    #record() {
        const stats = this.#stats;
        const state = !this.#pattern ? '-' : this.#misses > 0 ? 'H' : 'L';
        stats.classes = (stats.classes + this.#char).slice(-STRIP_LENGTH);
        stats.states = (stats.states + state).slice(-STRIP_LENGTH);
        stats.frames++;
        if (this.#pattern) stats.run++;
        stats.sinceCut++;
    }

    // `reason` names who asked for the reset when the playback layer does.
    reset(reason = 'reset') {
        this.#lastPts = this.#format = undefined;
        this.#decisions = new WeakMap();
        this.#index = -1;
        this.#valid = 0;
        this.#recent = [];
        this.#lastPhase = -1;
        this.#lastRelease = -Infinity;
        this.#release(reason);
    }

    // The whole session is kept (up to LOG_LIMIT events); `at` is the
    // inspected-picture count, to line the log up with the strips.
    #logEvent(event) {
        const stats = this.#stats;
        event.at = stats.frames;
        stats.log.push(event);
        if (stats.log.length > LOG_LIMIT) stats.log.shift();
    }

    #note(reason) {
        const stats = this.#stats;
        stats.counts[reason] = (stats.counts[reason] || 0) + 1;
        stats.last = {reason, visible: true, pts: this.#lastPts, run: stats.run, sinceCut: stats.sinceCut};
        this.#logEvent(stats.last);
        stats.lastRun = stats.run;
        stats.run = 0;
    }

    // Forget the phase and the votes. `reason` is only used for diagnostics.
    #release(reason) {
        if (this.#pattern) {
            if (this.#stats) this.#note(reason);
            this.#lastPhase = this.#pattern.top;
            this.#lastRelease = this.#index;
        }
        this.#pattern = undefined;
        this.#candidate = -1;
        this.#confirmations = 0;
        this.#sawTop = this.#sawBottom = false;
        this.#mean = this.#meanCount = this.#misses = 0;
    }

    #lock(phase, source) {
        this.#pattern = {top: phase, bottom: (phase + 2) % CYCLE};
        this.#mean = this.#meanCount = this.#misses = 0;
        if (this.#stats) {
            this.#stats.locks++;
            this.#stats.source = source;
            this.#logEvent({reason: 'lock', source, phase, visible: true, pts: this.#lastPts, run: 0, sinceCut: this.#stats.sinceCut});
        }
    }

    reject(frame, reason = 'reject') {
        this.reset(reason);
        this.#decisions.set(frame, null);
    }

    inspect(frame) {
        if (this.#decisions.has(frame)) return this.#decisions.get(frame);
        this.#char = '|';
        const decision = this.#inspect(frame);
        if (this.#stats && this.#char !== '_') this.#record();
        this.#decisions.set(frame, decision);
        return decision;
    }

    // Summed comb per phase over the recent pictures.
    #phaseSums() {
        const sums = Array(CYCLE).fill(0);
        for (const picture of this.#recent) {
            for (let phase = 0; phase < CYCLE; phase++) sums[phase] += picture.combs[matchIndex(phase, picture.index)];
        }
        return sums.map(sum => Number(sum.toFixed(3)));
    }

    // Repeat votes: an observed repeat votes for the phase it implies, silence
    // changes nothing, and a disagreeing repeat starts the count again.
    #vote(index, repeat) {
        if (repeat) {
            const phase = repeat === TOP ? index % CYCLE : (index - 2 + CYCLE) % CYCLE;
            if (this.#candidate === phase) this.#confirmations++;
            else {
                this.#candidate = phase;
                this.#confirmations = 1;
                this.#sawTop = this.#sawBottom = false;
            }
            if (repeat === TOP) this.#sawTop = true; else this.#sawBottom = true;
            this.#lastEvent = index;
        } else if (this.#candidate >= 0 && index - this.#lastEvent > CANDIDATE_TIMEOUT) {
            this.#candidate = -1;
            this.#confirmations = 0;
            this.#sawTop = this.#sawBottom = false;
        }
        if (this.#candidate >= 0 && this.#confirmations >= this.#lockConfirmations && this.#sawTop && this.#sawBottom) {
            this.#lock(this.#candidate, 'repeats');
        }
    }

    // Only the phase of a lock released a moment ago may come back from the
    // comb sums, never a new one: still pictures weave cleanly at any phase.
    #restore(index) {
        if (this.#lastPhase < 0 || index - this.#lastRelease > RECOVERY_WINDOW || this.#recent.length < SCORE_WINDOW) return;
        const sums = this.#phaseSums();
        let motion = 0;
        for (const picture of this.#recent) if (picture.combs[1] >= OWN_COMB_MOTION) motion++;
        const order = sums.map((sum, phase) => ({sum, phase})).sort((x, y) => x.sum - y.sum);
        if (motion >= SCORE_MOTION_PICTURES && order[0].phase === this.#lastPhase &&
            (this.#candidate < 0 || this.#candidate === order[0].phase) &&
            order[1].sum >= order[0].sum * SCORE_RATIO) this.#lock(order[0].phase, 'scores');
    }

    #inspect(frame) {
        const {pts, duration, width, height, sar, top, full, colorspace, planes} = frame;
        if (!frame.interlaced || !top || height < 108 || height % 2 || Math.abs(duration - FRAME_PERIOD) > PTS_TOLERANCE) {
            // Only top-field-first interlaced video at 29.97 is handled.
            if (this.#format !== undefined) this.reset('format');
            this.#char = '_';
            return null;
        }
        const format = `${width}/${height}/${sar}/${top}/${colorspace}/${full}/${planes[1].width}/${planes[1].height}`;
        const step = pts - this.#lastPts;
        const continuous = format === this.#format && Math.abs(step - FRAME_PERIOD) <= PTS_TOLERANCE;
        const previous = this.#lastPts;
        this.#lastPts = pts;
        this.#format = format;
        sample(frame, this.#current);
        sampleFine(frame, this.#fine);
        const comparison = continuous ? compare(this.#current, this.#prior, TOP) : undefined;
        const finePrior = continuous ? this.#finePrior : undefined;
        [this.#prior, this.#current] = [this.#current, this.#prior];
        const fine = this.#fine;
        [this.#finePrior, this.#fine] = [this.#fine, this.#finePrior];
        if (!comparison) {
            this.reset('discontinuity');
            // reset() cleared the format; the picture itself starts a new run.
            this.#lastPts = pts;
            this.#format = format;
            return null;
        }

        const index = ++this.#index;
        this.#valid++;
        const {repeat, cut, lowMotion} = comparison;
        const own = combFraction(fine, fine);
        const combs = [finePrior ? combFraction(fine, finePrior) : Infinity, own];
        this.#recent.push({index, combs: combs.map(value => Math.min(value, 1))});
        if (this.#recent.length > SCORE_WINDOW) this.#recent.shift();
        if (this.#stats) {
            const letter = repeat === TOP ? 'T' : repeat === BOTTOM ? 'B' : null;
            this.#char = cut ? 'X' : letter ? (comparison.mixed ? letter.toLowerCase() : letter) : lowMotion ? '?' : '.';
            if (cut) { this.#stats.sinceCut = 0; if (this.#pattern) this.#stats.passes++; }
        }

        if (!this.#pattern) {
            this.#vote(index, cut ? 0 : repeat);
            if (!this.#pattern) this.#restore(index);
        }
        if (!this.#pattern) return null;

        // The held phase. A picture across a cut is not woven but the lock
        // survives it; only the comb valve and a vanished cadence end a lock.
        if (cut) return null;
        const position = (index - this.#pattern.top + CYCLE) % CYCLE;
        const comb = combs[matchIndex(this.#pattern.top, index)];
        if (this.#meanCount >= 5 && comb > VALVE_FACTOR * this.#mean && comb > VALVE_FLOOR) {
            if (++this.#valveRun >= VALVE_RUN) {
                this.#valveRun = 0;
                this.#release('comb');
                return null;
            }
        } else this.#valveRun = 0;
        const expected = position === 0 ? TOP : position === 2 ? BOTTOM : 0;
        if (expected && repeat === expected) this.#misses = 0;
        else if (expected && !lowMotion && !repeat && ++this.#misses > MAX_MISS) {
            this.#release('no-repeat');
            return null;
        }
        this.#mean = this.#meanCount ? this.#mean + (comb - this.#mean) / Math.min(this.#meanCount + 1, MEAN_PICTURES) : comb;
        this.#meanCount++;

        if (position === 0) return {kind: 'repeat'};
        // Four pictures evenly spaced over five input periods. Tie each
        // position to source PTS so this cannot accumulate clock drift.
        return {
            kind: position === 1 ? 'join' : 'weave',
            pts: pts + (position - 1) * FRAME_PERIOD / 4,
            previous
        };
    }
}
