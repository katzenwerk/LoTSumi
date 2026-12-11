const VERTEX = `#version 300 es
out vec2 uv;
void main() {
    vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
    uv = vec2(corner.x, 1.0 - corner.y);
}`;

const FRAGMENT_HEADER = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D yPlane, uPlane, vPlane;
uniform vec2 coefficients;
uniform bool fullRange;
out vec4 color;`;

const BOB = `
uniform int field;

float samplePlane(sampler2D plane, int field) {
    if (field < 0) return texture(plane, uv).r;
    float height = float(textureSize(plane, 0).y);
    float parity = min(float(field), height - 1.0);
    float line = (uv.y * height - 0.5 - parity) * 0.5;
    float last = floor((height - 1.0 - parity) * 0.5);
    float a = clamp(floor(line), 0.0, last) * 2.0 + parity;
    float b = clamp(floor(line) + 1.0, 0.0, last) * 2.0 + parity;
    return mix(texture(plane, vec2(uv.x, (a + 0.5) / height)).r,
               texture(plane, vec2(uv.x, (b + 0.5) / height)).r, fract(line));
}`;

const COLOR = `
vec4 rgb(float y, vec2 chroma) {
    chroma -= 128.0 / 255.0;
    if (!fullRange) {
        y = (y - 16.0 / 255.0) * (255.0 / 219.0);
        chroma *= 255.0 / 224.0;
    }
    float kr = coefficients.x, kb = coefficients.y, kg = 1.0 - kr - kb;
    float r = y + 2.0 * (1.0 - kr) * chroma.y;
    float b = y + 2.0 * (1.0 - kb) * chroma.x;
    float g = (y - kr * r - kb * b) / kg;
    return vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}`;

const FRAGMENT = FRAGMENT_HEADER + BOB + COLOR + `
void main() {
    color = rgb(samplePlane(yPlane, field), vec2(samplePlane(uPlane, field), samplePlane(vPlane, field)));
}`;

const WEAVE = FRAGMENT_HEADER + BOB + COLOR + `
uniform sampler2D priorY, priorU, priorV;

float chromaLine(sampler2D plane, int height, int parity) {
    // Subsampled chroma is reconstructed within the contributing field.
    return samplePlane(plane, textureSize(plane, 0).y == height ? -1 : parity);
}

void main() {
    int height = textureSize(yPlane, 0).y;
    int parity = min(int(uv.y * float(height)), height - 1) % 2;
    if (parity == field) {
        color = rgb(texture(yPlane, uv).r,
                    vec2(chromaLine(uPlane, height, parity), chromaLine(vPlane, height, parity)));
    } else {
        color = rgb(texture(priorY, uv).r,
                    vec2(chromaLine(priorU, height, parity), chromaLine(priorV, height, parity)));
    }
}`;

// Motion-adaptive deinterlacing (docs/deinterlace-spec.md).
//
// MOTION runs once per uploaded interlaced picture and keeps, per luma
// sample, how recently it moved: a change between this picture and the
// previous one on the same line (so always within the same field parity)
// raises the value at once, and stillness lowers it a step per picture. A
// sample counts as still only after it has stayed unchanged for several
// pictures, so noise near the threshold does not toggle the result.
const MOTION_LOW = '6.0 / 255.0';
const MOTION_HIGH = '18.0 / 255.0';
const SETTLE_STEP = '0.25';

const MOTION = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D yPlane, previousY, motion;
uniform bool continuous;
out vec4 color;

void main() {
    ivec2 size = textureSize(yPlane, 0);
    // The framebuffer row is the luma row (gl_FragCoord, not uv), so the
    // drawing pass can read this texture with the luma coordinates.
    ivec2 at = min(ivec2(gl_FragCoord.xy), size - 1);
    float change = 0.0;
    for (int dx = -1; dx <= 1; dx++) {
        ivec2 p = ivec2(clamp(at.x + dx, 0, size.x - 1), at.y);
        change = max(change, abs(texelFetch(yPlane, p, 0).r - texelFetch(previousY, p, 0).r));
    }
    float now = smoothstep(${MOTION_LOW}, ${MOTION_HIGH}, change);
    float before = continuous ? texelFetch(motion, at, 0).r : 1.0;
    color = vec4(max(now, before - ${SETTLE_STEP}), 0.0, 0.0, 1.0);
}`;

// ADAPTIVE draws one field. Lines of the displayed field are copied; each
// missing line is woven from the opposite field where the motion history is
// still, and interpolated along the local edge where it moves.
const ADAPTIVE = FRAGMENT_HEADER + '\nprecision highp int;' + BOB + COLOR + `
uniform sampler2D previousY, previousU, previousV, motion;
uniform bool firstField;

float lumaAt(sampler2D plane, int x, int y, ivec2 size) {
    return texelFetch(plane, ivec2(clamp(x, 0, size.x - 1), y), 0).r;
}

const float COMB_LOW = 10.0 / 255.0;
const float COMB_HIGH = 24.0 / 255.0;

// How far line y of this picture lies outside the lines next to it (signed).
float excess(int x, int y, ivec2 size) {
    if (y < 1 || y + 1 >= size.y) return 0.0;
    float w = texelFetch(yPlane, ivec2(x, y), 0).r;
    float a = texelFetch(yPlane, ivec2(x, y - 1), 0).r;
    float b = texelFetch(yPlane, ivec2(x, y + 1), 0).r;
    return w - clamp(w, min(a, b), max(a, b));
}

// Movement around the sample: 0 still for several pictures, 1 moving.
float movement(ivec2 at, ivec2 size) {
    float m = texelFetch(motion, at, 0).r;
    m = max(m, texelFetch(motion, ivec2(at.x, max(at.y - 1, 0)), 0).r);
    return max(m, texelFetch(motion, ivec2(at.x, min(at.y + 1, size.y - 1)), 0).r);
}

// Chroma of the woven frame: each chroma line belongs to the field of its
// parity, taken from the displayed picture or from the weave source.
float wovenChroma(sampler2D shown, sampler2D source) {
    ivec2 size = textureSize(shown, 0);
    float position = uv.y * float(size.y) - 0.5;
    float base = floor(position);
    int x = min(int(uv.x * float(size.x)), size.x - 1);
    int r0 = clamp(int(base), 0, size.y - 1);
    int r1 = clamp(int(base) + 1, 0, size.y - 1);
    float a = r0 % 2 == field ? texelFetch(shown, ivec2(x, r0), 0).r : texelFetch(source, ivec2(x, r0), 0).r;
    float b = r1 % 2 == field ? texelFetch(shown, ivec2(x, r1), 0).r : texelFetch(source, ivec2(x, r1), 0).r;
    return mix(a, b, position - base);
}

void main() {
    ivec2 size = textureSize(yPlane, 0);
    ivec2 at = min(ivec2(uv * vec2(size)), size - 1);
    float still = 1.0 - movement(at, size);
    float weave = still;
    bool fromPrevious = false;
    float luma;
    if (at.y % 2 == field) {
        luma = texelFetch(yPlane, at, 0).r;
    } else {
        int up = at.y > 0 ? at.y - 1 : at.y + 1;
        int down = at.y + 1 < size.y ? at.y + 1 : at.y - 1;
        float u0 = lumaAt(yPlane, at.x, up, size);
        float d0 = lumaAt(yPlane, at.x, down, size);
        float vertical = 0.5 * (u0 + d0);
        // The opposite field of this picture follows the first field and
        // precedes the second. For the first field the previous picture's
        // opposite field precedes it as well: weave whichever fits the
        // displayed lines better.
        float woven = texelFetch(yPlane, at, 0).r;
        if (firstField) {
            float earlier = texelFetch(previousY, at, 0).r;
            if (abs(earlier - vertical) < abs(woven - vertical)) {
                woven = earlier;
                fromPrevious = true;
            }
        }
        // A woven line outside its neighbours looks like combing. While the
        // area is settling this vetoes the weave. Once it has been still for
        // several pictures the veto is lifted for an isolated line, so that a
        // static one-line detail (a thin rule, the edge of a caption) stays
        // woven; combing repeats on the neighbouring missing lines (a frozen
        // interlaced picture, for example) and keeps the veto.
        float comb = max(woven - max(u0, d0), min(u0, d0) - woven);
        float combVeto = smoothstep(COMB_LOW, COMB_HIGH, comb);
        float guard = smoothstep(0.0, 0.3, 1.0 - still);
        if (combVeto > 0.0 && guard < 1.0) {
            float direction = sign(woven - vertical);
            float repeat = max(direction * excess(at.x, at.y - 2, size), direction * excess(at.x, at.y + 2, size));
            guard = max(guard, smoothstep(COMB_LOW, COMB_HIGH, repeat));
        }
        weave = still * (1.0 - combVeto * guard);
        float spatial = vertical;
        if (weave < 0.999) {
            // Edge-directed interpolation over three directions; vertical
            // unless a diagonal matches clearly better.
            float u[5];
            float d[5];
            for (int i = 0; i < 5; i++) {
                u[i] = lumaAt(yPlane, at.x + i - 2, up, size);
                d[i] = lumaAt(yPlane, at.x + i - 2, down, size);
            }
            float straight = abs(u[1] - d[1]) + abs(u[2] - d[2]) + abs(u[3] - d[3]);
            float left = abs(u[0] - d[2]) + abs(u[1] - d[3]) + abs(u[2] - d[4]);
            float right = abs(u[2] - d[0]) + abs(u[3] - d[1]) + abs(u[4] - d[2]);
            float limit = straight * 0.7 - 2.0 / 255.0;
            if (left < limit && left <= right) spatial = 0.5 * (u[1] + d[3]);
            else if (right < limit) spatial = 0.5 * (u[3] + d[1]);
        }
        luma = mix(spatial, woven, weave);
    }
    vec2 chroma = vec2(samplePlane(uPlane, field), samplePlane(vPlane, field));
    if (weave > 0.001) {
        vec2 woven = fromPrevious
            ? vec2(wovenChroma(uPlane, previousU), wovenChroma(vPlane, previousV))
            : vec2(wovenChroma(uPlane, uPlane), wovenChroma(vPlane, vPlane));
        chroma = mix(chroma, woven, weave);
    }
    color = rgb(luma, chroma);
}`;

// FFmpeg AVColorSpace values for the matrix families used here.
const MATRIX = {
    1: [0.2126, 0.0722], // BT.709
    4: [0.30, 0.11],    // FCC
    5: [0.299, 0.114],  // BT.470BG
    6: [0.299, 0.114],  // SMPTE 170M
    7: [0.212, 0.087],  // SMPTE 240M
    9: [0.2627, 0.0593], // BT.2020 non-constant luminance
};

function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL2 シェーダー: ${message}`);
}

function link(gl, fragment) {
    const program = gl.createProgram();
    const shaders = [];
    try {
        shaders.push(compile(gl, gl.VERTEX_SHADER, VERTEX));
        shaders.push(compile(gl, gl.FRAGMENT_SHADER, fragment));
        for (const shader of shaders) gl.attachShader(program, shader);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(`WebGL2 リンク: ${gl.getProgramInfoLog(program)}`);
        }
        return program;
    } catch (error) {
        gl.deleteProgram(program);
        throw error;
    } finally {
        for (const shader of shaders) gl.deleteShader(shader);
    }
}

function createTextures(gl, program, samplers, offset) {
    return samplers.map((sampler, index) => {
        const texture = gl.createTexture();
        const unit = offset + index;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.uniform1i(gl.getUniformLocation(program, sampler), unit);
        return {texture, width: 0, height: 0};
    });
}

const CURRENT_SAMPLERS = ['yPlane', 'uPlane', 'vPlane'];
const PREVIOUS_SAMPLERS = ['previousY', 'previousU', 'previousV'];
// Units 0-2 hold the current picture and 3-5 the inverse-telecine prior.
const PREVIOUS_UNIT = 6;
const MOTION_UNIT = 9;

export class VideoRenderer {
    constructor(canvas) {
        this.canvas = canvas;
        const gl = canvas.getContext('webgl2', {alpha: false, antialias: false});
        if (!gl) throw new Error('この端末では WebGL2 を利用できません。');
        this.gl = gl;
        this.textures = [];
        try {
            this.program = link(gl, FRAGMENT);
            gl.useProgram(this.program);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            this.textures = createTextures(gl, this.program, CURRENT_SAMPLERS, 0);
            this.coefficients = gl.getUniformLocation(this.program, 'coefficients');
            this.fullRange = gl.getUniformLocation(this.program, 'fullRange');
            this.field = gl.getUniformLocation(this.program, 'field');
        } catch (error) {
            this.close();
            throw error;
        }
    }

    /** 'adaptive' (motion-adaptive) or 'bob'. Adaptive falls back to bob where it cannot be prepared. */
    get deinterlace() { return this.#adaptiveWanted ? 'adaptive' : 'bob'; }

    setDeinterlace(mode) {
        this.#adaptiveWanted = mode === 'adaptive';
        if (!this.#adaptiveWanted) this.#releaseAdaptive();
    }

    #adaptiveWanted = false;
    #adaptive;
    #adaptiveUnavailable = false;
    #motionReady = false;

    #prepareAdaptive() {
        if (!this.#adaptiveWanted || this.#adaptiveUnavailable) return false;
        if (this.#adaptive) return true;
        const {gl} = this;
        try {
            const draw = link(gl, ADAPTIVE);
            const motion = link(gl, MOTION);
            const state = {draw, motion, history: [], read: 0, width: 0, height: 0};
            this.#adaptive = state;
            gl.useProgram(draw);
            for (const [index, sampler] of CURRENT_SAMPLERS.entries()) {
                gl.uniform1i(gl.getUniformLocation(draw, sampler), index);
            }
            state.previous = createTextures(gl, draw, PREVIOUS_SAMPLERS, PREVIOUS_UNIT);
            gl.uniform1i(gl.getUniformLocation(draw, 'motion'), MOTION_UNIT);
            state.coefficients = gl.getUniformLocation(draw, 'coefficients');
            state.fullRange = gl.getUniformLocation(draw, 'fullRange');
            state.field = gl.getUniformLocation(draw, 'field');
            state.firstField = gl.getUniformLocation(draw, 'firstField');
            gl.useProgram(motion);
            gl.uniform1i(gl.getUniformLocation(motion, 'yPlane'), 0);
            gl.uniform1i(gl.getUniformLocation(motion, 'previousY'), PREVIOUS_UNIT);
            gl.uniform1i(gl.getUniformLocation(motion, 'motion'), MOTION_UNIT);
            state.continuous = gl.getUniformLocation(motion, 'continuous');
            return true;
        } catch {
            this.#adaptiveUnavailable = true;
            this.#releaseAdaptive();
            return false;
        } finally {
            gl.useProgram(this.program);
        }
    }

    // Two history textures: one is read while the other is written.
    #ensureHistory(width, height) {
        const {gl} = this;
        const state = this.#adaptive;
        if (state.width === width && state.height === height) return true;
        this.#releaseHistory();
        for (let i = 0; i < 2; i++) {
            const texture = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0 + MOTION_UNIT);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);
            const framebuffer = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
            const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            state.history.push({texture, framebuffer});
            if (!complete) return false;
        }
        state.width = width;
        state.height = height;
        return true;
    }

    #releaseHistory() {
        const {gl} = this;
        const state = this.#adaptive;
        if (!state) return;
        if (!gl.isContextLost()) {
            for (const {texture, framebuffer} of state.history) {
                gl.deleteFramebuffer(framebuffer);
                gl.deleteTexture(texture);
            }
        }
        state.history = [];
        state.width = state.height = 0;
    }

    #releaseAdaptive() {
        const {gl} = this;
        const state = this.#adaptive;
        this.#motionReady = false;
        if (!state) return;
        this.#releaseHistory();
        if (!gl.isContextLost()) {
            for (const {texture} of state.previous ?? []) gl.deleteTexture(texture);
            gl.deleteProgram(state.draw);
            gl.deleteProgram(state.motion);
        }
        this.#adaptive = undefined;
    }

    // Update the motion history from the picture just uploaded and the one
    // before it. Without a continuous predecessor every sample counts as moving.
    #updateMotion(continuous) {
        const {gl} = this;
        const state = this.#adaptive;
        const luma = this.textures[0];
        if (!this.#ensureHistory(luma.width, luma.height)) {
            this.#adaptiveUnavailable = true;
            this.#releaseAdaptive();
            return;
        }
        const previous = state.previous[0];
        const comparable = continuous && previous.width === luma.width && previous.height === luma.height;
        const read = state.history[state.read];
        const write = state.history[1 - state.read];
        gl.useProgram(state.motion);
        gl.uniform1i(state.continuous, comparable);
        gl.activeTexture(gl.TEXTURE0 + MOTION_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, read.texture);
        gl.bindFramebuffer(gl.FRAMEBUFFER, write.framebuffer);
        gl.viewport(0, 0, luma.width, luma.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        gl.useProgram(this.program);
        state.read = 1 - state.read;
        this.#motionReady = true;
    }

    /** `continuous`: the frame directly follows the previously uploaded one. */
    upload(frame, continuous = false) {
        const {gl, canvas} = this;
        const aspect = frame.width * frame.sar / frame.height;
        if (this.aspect !== aspect) {
            this.aspect = aspect;
            canvas.style.aspectRatio = String(aspect);
        }
        if (this.width !== frame.width || this.height !== frame.height) {
            this.width = frame.width;
            this.height = frame.height;
            canvas.width = frame.width;
            canvas.height = frame.height;
            gl.viewport(0, 0, canvas.width, canvas.height);
        }
        const matrix = MATRIX[frame.colorspace] || MATRIX[frame.height >= 720 ? 1 : 6];
        if (this.matrix !== matrix) {
            this.matrix = matrix;
            gl.uniform2fv(this.coefficients, matrix);
        }
        if (this.full !== frame.full) {
            this.full = frame.full;
            gl.uniform1i(this.fullRange, frame.full);
        }
        // Motion-adaptive drawing keeps the previous picture: the texture sets
        // trade places, so nothing is copied and the upload stays one picture.
        const adaptive = frame.interlaced && this.#prepareAdaptive();
        if (adaptive) {
            const state = this.#adaptive;
            [state.previous, this.textures] = [this.textures, state.previous];
            for (const [index, {texture}] of state.previous.entries()) {
                gl.activeTexture(gl.TEXTURE0 + PREVIOUS_UNIT + index);
                gl.bindTexture(gl.TEXTURE_2D, texture);
            }
        }
        this.#uploadPlanes(frame, this.textures, 0);
        if (adaptive) this.#updateMotion(continuous);
        else this.#motionReady = false;
    }

    #uploadPlanes(frame, textures, offset) {
        const {gl} = this;
        for (const [index, plane] of frame.planes.entries()) {
            const target = textures[index];
            const pixels = new Uint8Array(frame.buffer, plane.offset, plane.length);
            gl.activeTexture(gl.TEXTURE0 + offset + index);
            gl.bindTexture(gl.TEXTURE_2D, target.texture);
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, plane.stride);
            if (target.width !== plane.width || target.height !== plane.height) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, plane.width, plane.height, 0,
                    gl.RED, gl.UNSIGNED_BYTE, pixels);
                target.width = plane.width;
                target.height = plane.height;
            } else {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
                    gl.RED, gl.UNSIGNED_BYTE, pixels);
            }
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    }

    /**
     * Draw one field (0 top, 1 bottom) or a progressive picture (-1).
     * `second`: the field is the later one of its picture.
     * Returns the method used: 'progressive', 'bob' or 'adaptive'.
     */
    draw(field, second = false) {
        const {gl} = this;
        const state = this.#adaptive;
        if (field >= 0 && this.#motionReady && state) {
            gl.useProgram(state.draw);
            try {
                gl.uniform2fv(state.coefficients, this.matrix);
                gl.uniform1i(state.fullRange, this.full);
                gl.uniform1i(state.field, field);
                gl.uniform1i(state.firstField, !second);
                gl.activeTexture(gl.TEXTURE0 + MOTION_UNIT);
                gl.bindTexture(gl.TEXTURE_2D, state.history[state.read].texture);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
            } finally {
                gl.useProgram(this.program);
            }
            return 'adaptive';
        }
        gl.uniform1i(this.field, field);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return field < 0 ? 'progressive' : 'bob';
    }

    prepareWeave() {
        const {gl} = this;
        if (this.weaveUnavailable) return false;
        if (this.weaveProgram) return true;
        try {
            this.weaveProgram = link(gl, WEAVE);
            gl.useProgram(this.weaveProgram);
            for (const [index, sampler] of CURRENT_SAMPLERS.entries()) {
                gl.uniform1i(gl.getUniformLocation(this.weaveProgram, sampler), index);
            }
            this.priorTextures = createTextures(gl, this.weaveProgram, ['priorY', 'priorU', 'priorV'], 3);
            this.weaveCoefficients = gl.getUniformLocation(this.weaveProgram, 'coefficients');
            this.weaveFullRange = gl.getUniformLocation(this.weaveProgram, 'fullRange');
            this.weaveField = gl.getUniformLocation(this.weaveProgram, 'field');
            return true;
        } catch {
            this.weaveUnavailable = true;
            this.releaseWeave();
            return false;
        } finally {
            gl.useProgram(this.program);
        }
    }

    drawJoined(prior, field) {
        const {gl} = this;
        gl.useProgram(this.weaveProgram);
        try {
            this.#uploadPlanes(prior, this.priorTextures, 3);
            gl.uniform2fv(this.weaveCoefficients, this.matrix);
            gl.uniform1i(this.weaveFullRange, this.full);
            gl.uniform1i(this.weaveField, field);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        } finally {
            gl.useProgram(this.program);
        }
    }

    releaseWeave() {
        const {gl} = this;
        if (this.weaveProgram && !gl.isContextLost()) {
            for (const {texture} of this.priorTextures ?? []) gl.deleteTexture(texture);
            gl.deleteProgram(this.weaveProgram);
        }
        this.weaveProgram = this.priorTextures = undefined;
    }

    close() {
        const {gl, canvas} = this;
        this.releaseWeave();
        this.#releaseAdaptive();
        if (!gl.isContextLost()) {
            for (const {texture} of this.textures) gl.deleteTexture(texture);
            gl.useProgram(null);
            if (this.program) gl.deleteProgram(this.program);
        }
        this.textures.length = 0;
        // Resizing releases the large default framebuffer. CSS keeps its layout.
        canvas.width = 1;
        canvas.height = 1;
    }
}
