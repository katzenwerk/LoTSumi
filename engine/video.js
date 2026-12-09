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

    upload(frame) {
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
        this.#uploadPlanes(frame, this.textures, 0);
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

    draw(field) {
        this.gl.uniform1i(this.field, field);
        this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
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
