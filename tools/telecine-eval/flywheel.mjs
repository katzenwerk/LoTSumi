// Idealised phase flywheel for 2:3 pulldown, driven only by a per-frame
// "repeated field" event sequence (0 = none, 1 = top, 2 = bottom), such as the
// one ffmpeg idet reports. It is an upper-bound estimate for redesign work; it
// is not an implementation for engine/telecine.js.
//
// Rules:
//  * lock: three alternating T/B events at gaps 2+3 or 3+2 (one 5-frame cycle).
//  * hold: a missing expected event is tolerated for `maxMiss` consecutive
//    expected slots (low-motion frames show no repeat evidence either way).
//  * unlock: `violationLimit` events at a slot that contradicts the phase, or
//    more than `maxMiss` consecutive misses.
//  * cut: the lock is dropped, but the phase is remembered for `memoryFrames`;
//    a single event that fits it re-locks at once (cutRelock).

const CYCLE = 5;

function expectedAt(phase, i) {
    const slot = i % CYCLE;
    return slot === phase.top ? 1 : slot === phase.bottom ? 2 : 0;
}

// Return {top, bottom} when the last three events form one consistent cycle.
function phaseFromEvents(recent) {
    if (recent.length < 3) return;
    const [a, b, c] = recent.slice(-3);
    if (a.e === b.e || a.e !== c.e) return;
    const g1 = b.i - a.i, g2 = c.i - b.i;
    if (!((g1 === 2 && g2 === 3) || (g1 === 3 && g2 === 2))) return;
    const top = (a.e === 1 ? a.i : b.i) % CYCLE;
    const bottom = (a.e === 2 ? a.i : b.i) % CYCLE;
    return {top, bottom};
}

export function simulateFlywheel(events, {
    maxMiss = 4, violationLimit = 2, cuts = null, cutRelock = true, memoryFrames = 150, forcedCuts = []
} = {}) {
    const n = events.length;
    const locked = new Uint8Array(n);
    const forced = new Set(forcedCuts);
    let phase, recent = [], misses = 0, violations = 0, memory;
    for (let i = 0; i < n; i++) {
        const e = events[i];
        if ((cuts && cuts[i]) || forced.has(i)) {
            if (phase) memory = {phase, until: i + memoryFrames};
            phase = undefined;
            recent = [];
            misses = violations = 0;
        }
        if (!phase) {
            if (e) {
                if (cutRelock && memory && i <= memory.until && expectedAt(memory.phase, i) === e) {
                    phase = memory.phase;
                    memory = undefined;
                    misses = violations = 0;
                } else {
                    if (recent.length && i - recent[recent.length - 1].i > 3) recent = [];
                    recent.push({i, e});
                    phase = phaseFromEvents(recent);
                    if (phase) { recent = []; misses = violations = 0; }
                }
            }
            locked[i] = phase ? 1 : 0;
            continue;
        }
        const expected = expectedAt(phase, i);
        if (e) {
            if (e === expected) misses = 0;
            else if (++violations >= violationLimit) { phase = undefined; recent = []; }
        } else if (expected && ++misses > maxMiss) {
            phase = undefined;
            recent = [];
        }
        locked[i] = phase ? 1 : 0;
    }
    return locked;
}
