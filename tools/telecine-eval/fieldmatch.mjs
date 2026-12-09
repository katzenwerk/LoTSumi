// Field matching experiment (evaluation only, not used by the engine).
//
// For every picture k this builds three candidate progressive pictures from
// the top field of picture k and the bottom field of the previous (p), the
// same (c) or the next (n) picture, measures how much combing each candidate
// has, and picks the cleanest one. A cleanest candidate below CLEAN means a
// weave exists that shows no combing, whatever the cadence. Absolute comb
// levels depend on the content (flat anime and noisy test patterns differ by
// ten times), so pictures are judged against a running floor, and a picture
// only counts as film when a rescue was seen recently: a picture whose own
// fields are combed (c) but which has a clean match (p or n). True interlaced
// motion never produces a rescue; static pictures weave anywhere (harmless).
//
// The idea follows the field matching used by IVTC filters such as ffmpeg's
// fieldmatch (LGPL 2.1+) and VIVTC/TFM; code of those filters was not copied.
// Assumes top field first.

export const COLUMNS = 192, ROWS = 108;
const TOOTH = 8;
const FLOOR_PICTURES = 150;      // history used for the clean floor
const RESCUE_MEMORY = 45;        // pictures a rescue keeps the film decision alive
const FLOOR_FACTOR = 2;          // weavable: best match within this factor of the floor
const RESCUE_RATIO = 3;          // rescue: own fields combed this many times more than the best match
const RESCUE_MIN = .02;          // ... and combed by at least this fraction
const FIELDS = ['p', 'c', 'n'];

// Four consecutive scanlines per sample point: bottom, top, bottom, top parity.
export function sampleLuma(luma, width, height, out) {
    let i = 0;
    for (let row = 0; row < ROWS; row++) {
        const line = Math.floor((row + .4) * height / (2 * ROWS)) * 2 - 1;
        const base = Math.max(1, Math.min(height - 5, line)) * width;
        for (let col = 0; col < COLUMNS; col++, i += 4) {
            const x = Math.floor(col * width / COLUMNS);
            for (let k = 0; k < 4; k++) out[i + k] = luma[base + k * width + x];
        }
    }
    return out;
}

function tooth(a, b, c) {
    const x = b - a, y = b - c;
    return (x > TOOTH && y > TOOTH) || (x < -TOOTH && y < -TOOTH);
}

// Comb fraction of the picture woven from the top field of `top` and the
// bottom field of `bottom` (both are sample arrays).
export function comb(top, bottom) {
    let teeth = 0;
    for (let i = 0; i < top.length; i += 4) {
        const a = bottom[i], b = top[i + 1], c = bottom[i + 2], d = top[i + 3];
        teeth += Number(tooth(a, b, c)) + Number(tooth(b, c, d));
    }
    return teeth / (top.length / 2);
}

export class FieldMatcher {
    #samples = [];

    // Feed samples for picture k; returns the matches of picture k - 1 (once the
    // lookahead picture has arrived), or undefined for the first call.
    push(samples) {
        this.#samples.push(samples);
        if (this.#samples.length > 3) this.#samples.shift();
        return this.#samples.length < 2 ? undefined : this.#match(this.#samples.length - 2);
    }

    // Matches of the last picture, which has no lookahead.
    flush() {
        return this.#match(this.#samples.length - 1);
    }

    #match(k) {
        const cur = this.#samples[k];
        const prev = this.#samples[k - 1], next = this.#samples[k + 1];
        const combs = [prev ? comb(cur, prev) : Infinity, comb(cur, cur), next ? comb(cur, next) : Infinity];
        // Prefer the picture's own fields unless another match is clearly cleaner.
        let best = 1;
        if (combs[0] < combs[best] * .67) best = 0;
        if (combs[2] < combs[best] * .67) best = 2;
        return {combs, pick: FIELDS[best], best: combs[best], own: combs[1]};
    }
}

// Turn a list of matches into decisions: film = weavable and a rescue seen
// within the last RESCUE_MEMORY pictures (causal apart from the one-picture
// lookahead of the matcher).
export function judge(matches) {
    const floors = [], out = [];
    let lastRescue = -Infinity;
    matches.forEach((m, k) => {
        const window = floors.slice(-FLOOR_PICTURES).sort((x, y) => x - y);
        const floor = Math.max(.003, window.length ? window[Math.floor(window.length * .2)] : m.best);
        floors.push(m.best);
        const rescue = m.own >= RESCUE_MIN && m.own >= RESCUE_RATIO * m.best && m.best <= floor * FLOOR_FACTOR;
        if (rescue) lastRescue = k;
        const weavable = m.best <= floor * FLOOR_FACTOR;
        out.push({...m, rescue, weavable, film: weavable && k - lastRescue <= RESCUE_MEMORY});
    });
    return out;
}
