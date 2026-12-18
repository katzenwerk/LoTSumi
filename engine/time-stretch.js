// Changes the speed of PCM without changing its pitch (WSOLA): frames of the
// input are overlapped at a fixed output hop, each taken near its nominal
// position where it best continues the frame before it.

const HOP_SECONDS = 0.012;
const SEARCH_SECONDS = 0.008;
// The coarse search tries every this many samples, on every this many samples of a mono mix.
const DECIMATE = 4;

export class TimeStretch {
    // `channels` arrays of PCM at `sampleRate` go in; the input sample index
    // counts from the first sample pushed.
    constructor(channels, sampleRate) {
        this.channels = channels;
        this.sampleRate = sampleRate;
        this.hop = Math.max(64, Math.round(sampleRate * HOP_SECONDS));
        this.frame = this.hop * 2;
        this.search = Math.max(DECIMATE, Math.round(sampleRate * SEARCH_SECONDS / DECIMATE) * DECIMATE);
        this.window = new Float32Array(this.frame);
        // A periodic Hann window: two of them overlapped by half sum to one.
        for (let i = 0; i < this.frame; i++) this.window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / this.frame);
        this.input = Array.from({length: channels}, () => new Float32Array(this.frame * 8));
        // The channels summed, for the search.
        this.mono = new Float32Array(this.frame * 8);
        this.length = 0;
        // Absolute input index of input[c][0].
        this.base = 0;
        this.position = 0;
        this.next = undefined;
        this.tail = Array.from({length: channels}, () => new Float32Array(this.hop));
        this.rate = 1;
    }

    // Appends `samples` samples from each array of `pcm` and returns the output
    // ready so far: {pcm, samples, from, to}, where `from` and `to` are the input
    // indexes that the start and the end of this output correspond to.
    push(pcm, samples) {
        this.#append(pcm, samples);
        const from = this.position;
        const steps = Math.ceil((this.length + this.base - this.position) / (this.hop * Math.min(this.rate, 1))) + 1;
        const out = Array.from({length: this.channels}, () => new Float32Array(steps * this.hop));
        let produced = 0;
        while (produced < out[0].length && this.#ready()) {
            this.#step(out, produced);
            produced += this.hop;
        }
        return {pcm: out.map(channel => channel.subarray(0, produced)), samples: produced, from, to: this.position};
    }

    #append(pcm, samples) {
        // Drop input that no later frame can reach.
        const keep = Math.floor(Math.min(this.position - this.search, this.next ?? Infinity)) - this.base;
        if (keep > 0) {
            for (const channel of this.input) channel.copyWithin(0, keep, this.length);
            this.mono.copyWithin(0, keep, this.length);
            this.length -= keep;
            this.base += keep;
        }
        if (this.length + samples > this.input[0].length) {
            const size = Math.max(this.input[0].length * 2, this.length + samples);
            const grow = (channel) => {
                const grown = new Float32Array(size);
                grown.set(channel.subarray(0, this.length));
                return grown;
            };
            this.input = this.input.map(grow);
            this.mono = grow(this.mono);
        }
        const {mono, length} = this;
        mono.fill(0, length, length + samples);
        for (let c = 0; c < this.channels; c++) {
            const source = pcm[c];
            this.input[c].set(source.subarray(0, samples), length);
            for (let i = 0; i < samples; i++) mono[length + i] += source[i];
        }
        this.length += samples;
    }

    #ready() {
        const end = this.base + this.length;
        const nominal = Math.round(this.position);
        if (this.next === undefined) return nominal + this.frame <= end;
        return nominal + this.search + this.frame <= end && this.next + this.hop <= end;
    }

    #step(out, produced) {
        const nominal = Math.round(this.position);
        const start = this.next === undefined ? nominal : this.#best(nominal);
        const at = start - this.base;
        const {hop, window} = this;
        for (let c = 0; c < this.channels; c++) {
            const source = this.input[c];
            const tail = this.tail[c];
            const chunk = out[c];
            if (this.next === undefined) {
                chunk.set(source.subarray(at, at + hop), produced);
            } else {
                for (let i = 0; i < hop; i++) chunk[produced + i] = tail[i] + source[at + i] * window[i];
            }
            for (let i = 0; i < hop; i++) tail[i] = source[at + hop + i] * window[hop + i];
        }
        this.next = start + hop;
        this.position += hop * this.rate;
    }

    // The start near `nominal` whose first half best matches the natural
    // continuation of the previous frame, searched coarsely and then exactly.
    #best(nominal) {
        const low = Math.max(this.base, nominal - this.search);
        const high = nominal + this.search;
        const reference = this.next - this.base;
        let best = nominal;
        let score = -Infinity;
        for (let start = low; start <= high; start += DECIMATE) {
            const value = this.#correlate(reference, start - this.base, DECIMATE);
            if (value > score) { score = value; best = start; }
        }
        const coarse = best;
        score = -Infinity;
        for (let start = Math.max(low, coarse - DECIMATE + 1); start <= Math.min(high, coarse + DECIMATE - 1); start++) {
            const value = this.#correlate(reference, start - this.base, 2);
            if (value > score) { score = value; best = start; }
        }
        return best;
    }

    // Normalized cross-correlation over the first `hop` samples, every `stride`th.
    #correlate(a, b, stride) {
        const {mono, hop} = this;
        let product = 0;
        let energy = 1e-9;
        for (let i = 0; i < hop; i += stride) {
            const y = mono[b + i];
            product += mono[a + i] * y;
            energy += y * y;
        }
        return product / Math.sqrt(energy);
    }
}
