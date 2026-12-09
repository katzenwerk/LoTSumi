// Hybrid inverse telecine experiment C (evaluation only, not used by the engine).
//
// The rules and the evidence for each value are written down in
// docs/ivtc-spec.md. In short:
//  * A phase candidate collects votes from observed field repeats. Silence
//    changes nothing; a disagreeing repeat starts the count over.
//  * A second detector sums, per phase, the comb of the pictures that phase
//    would weave. It is used only when there is visible motion and one phase
//    is clearly the best.
//  * A held lock ends when a woven picture combs well above its recent mean,
//    or when moving pictures keep lacking the expected repeat.
//  * Without a lock, a picture is woven if field matching finds a clean
//    match, and only otherwise left to the bob path.
//
// Only 2:3 phases of a top-field-first stream are considered: the top field
// repeats at slot p and the bottom field at slot p + 2 (what idet reports for
// the recording). Slot p and p + 1 pictures use the previous bottom field.

const CYCLE = 5;

// Tunable values, see docs/ivtc-spec.md for the evidence behind each.
export const DEFAULTS = {
    lockConfirmations: 3,     // consistent repeats (both fields) needed to lock
    candidateTimeout: 30,     // pictures after which an unconfirmed candidate is forgotten
    scoreWindow: 20,          // pictures summed by the score detector
    scoreMotionPictures: 3,   // pictures with combed own fields needed to trust scores
    scoreRatio: 2.5,          // runner-up score must exceed the winner by this factor
    valveFactor: 2,           // release when comb exceeds this times the running mean ...
    valveFloor: .012,         // ... and this absolute fraction
    meanPictures: 30,         // running mean length
    maxMiss: 12,              // expected repeats missed on moving pictures before release
    ownCombMotion: .02,       // own-field comb that counts as visible motion
    scoreRunnerUpMin: 0,      // mean comb per picture the runner-up phase must reach (0 = off)
    matchUnlocked: true,      // false: leave unlocked pictures to the bob path (no field matching)
    scoreAcquire: true,       // false: the score detector may only restore the phase of a recent lock
    recoveryWindow: 150,      // pictures after a release during which scores may restore it
    dropNeedsRepeat: false,   // true: the repeated picture is dropped only if its repeat was seen
    scoreNeedsCandidate: false // the score detector may only confirm a phase a repeat has voted for
};

// Comb of the picture a phase weaves at picture k: slots p and p + 1 take the
// previous bottom field (index 0), the others the picture's own (index 1).
function pickIndex(phase, k) {
    const rel = (k % CYCLE - phase + CYCLE) % CYCLE;
    return rel <= 1 ? 0 : 1;
}

// rows: per picture {cls (0 none, 1 top, 2 bottom), cut, low}, matches: per
// picture {combs: [p, c, n], own, best}, judged: B decisions.
export function runHybrid(rows, matches, judged, overrides = {}) {
    const P = {...DEFAULTS, ...overrides};
    const n = rows.length;
    const out = [];
    const reasons = {};
    let candidate = -1, confirmations = 0, sawTop = false, sawBottom = false, lastEvent = -Infinity;
    let lastPhase = -1, lastRelease = -Infinity;
    let locked = -1, source, mean = 0, meanCount = 0, misses = 0;
    const release = reason => { reasons[reason] = (reasons[reason] || 0) + 1; lastPhase = locked; lastRelease = currentK; locked = -1; candidate = -1; confirmations = 0; sawTop = sawBottom = false; misses = 0; meanCount = 0; mean = 0; };
    let currentK = 0;
    for (let k = 0; k < n; k++) {
        currentK = k;
        const {cls, cut, low} = rows[k];
        const m = matches[k];
        // Candidate tracking: events add votes, silence changes nothing.
        if (locked < 0) {
            if (cls > 0) {
                const phase = cls === 1 ? k % CYCLE : (k - 2 + CYCLE) % CYCLE;
                if (candidate === phase) { confirmations++; } else { candidate = phase; confirmations = 1; sawTop = sawBottom = false; }
                if (cls === 1) sawTop = true; else sawBottom = true;
                lastEvent = k;
            } else if (candidate >= 0 && k - lastEvent > P.candidateTimeout) {
                candidate = -1; confirmations = 0; sawTop = sawBottom = false;
            }
            if (candidate >= 0 && confirmations >= P.lockConfirmations && sawTop && sawBottom) {
                locked = candidate; source = 'repeats'; mean = 0; meanCount = 0; misses = 0;
            } else if (k >= P.scoreWindow) {
                // Score detector: summed comb per phase over the last pictures.
                const sums = Array(CYCLE).fill(0);
                let motion = 0;
                for (let j = k - P.scoreWindow + 1; j <= k; j++) {
                    for (let p = 0; p < CYCLE; p++) sums[p] += matches[j].combs[pickIndex(p, j)];
                    if (matches[j].own >= P.ownCombMotion) motion++;
                }
                const order = sums.map((s, p) => ({s, p})).sort((a, b) => a.s - b.s);
                if (motion >= P.scoreMotionPictures && order[1].s >= order[0].s * P.scoreRatio && order[1].s >= P.scoreRunnerUpMin * P.scoreWindow && (candidate < 0 ? !P.scoreNeedsCandidate : candidate === order[0].p) && (P.scoreAcquire || (order[0].p === lastPhase && k - lastRelease <= P.recoveryWindow))) {
                    locked = order[0].p; source = 'scores'; mean = 0; meanCount = 0; misses = 0;
                }
            }
        }
        if (locked >= 0) {
            const idx = pickIndex(locked, k);
            const comb = m.combs[idx];
            const rel = (k % CYCLE - locked + CYCLE) % CYCLE;
            if (cut) {
                // A picture across a cut is not woven and says nothing.
                out.push({mode: 'X', phase: locked, source});
                continue;
            }
            if (meanCount >= 5 && comb > P.valveFactor * mean && comb > P.valveFloor) {
                release('comb');
            } else {
                // Repeats are only counted while locked to detect a vanished cadence.
                const expected = rel === 0 ? 1 : rel === 2 ? 2 : 0;
                if (expected && cls === expected) misses = 0;
                else if (expected && !low && cls === 0 && ++misses > P.maxMiss) { release('no-repeat'); }
                if (locked >= 0) {
                    mean = meanCount ? mean + (comb - mean) / Math.min(meanCount + 1, P.meanPictures) : comb;
                    meanCount++;
                    out.push({mode: 'L', phase: locked, source, comb, shown: rel !== 0 || (P.dropNeedsRepeat && cls !== 1)});
                    continue;
                }
            }
        }
        // Not locked: field matching instead of Bob.
        if (!P.matchUnlocked) { out.push({mode: 'B'}); continue; }
        const j = judged[k];
        out.push(j.film ? {mode: 'M', comb: j.best, shown: true} : {mode: 'B'});
    }
    return {rows: out, reasons};
}
