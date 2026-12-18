'use strict';

const controller = new AbortController();
const BURST_MS = 12;
const MAX_STEPS = 12;
const RECYCLE_LIMIT = 3;
const FRAME_RESERVATION = 8 * 1024 ** 2;
const RANGE_BYTES = 4 * 1024 ** 2;
const RANGE_PREFETCH_BYTES = RANGE_BYTES / 2;
const CAN_DEMUX = 1;
const CAN_AUDIO = 2;
const CAN_VIDEO = 4;
const AUDIO_EOF = 8;
const VIDEO_EOF = 16;
const VIDEO_PRESSURE = 32;
const DEMUX_EOF = 64;
// Chase playback: how often the recording status is asked, how long a
// finished recording must stay the same size, and how long failures may last.
const CHASE_POLL_MS = 2000;
const CHASE_SETTLE_MS = 2000;
const CHASE_STATUS_TIMEOUT_MS = 5000;
const CHASE_GIVE_UP_MS = 30000;
const pool = [];
let stopped = false;
let running = false;
let decoder;
let chunk;
let offset = 0;
let liveReader;
let inputError;
let decoderError;
let frames = [];
let transfers = [];
let videoSlots = 0;
let videoBytes = 0;
let videoBufferSize = 0;
let videoDecodeMs = 4;
let lastAudioEnd;
let tsUrl;
let rangeOffset = 0;
let rangeTotal;
let rangeRequest;
let targetPts;
let referencePts;
// Chase state: the status URL, the last status and when trouble began.
let chaseUrl;
let chase;
let chasePhase = 'reading';
let chaseStatusFailedAt = 0;
let chaseReadFailedAt = 0;
let completeObservedAt = 0;
let chaseTimeline;
let measuring = false;
let statusWaiters = [];
const audioTracks = [];
// Opt-in measurement mode ('audio', 'decode', 'transfer' or 'render') set by
// the demo probe. It stays undefined in normal playback and changes nothing.
let probeKind;
const probeStats = {decoded: 0, videoMs: 0, audioMs: 0};

function flush(pipeline) {
    if (!pipeline && !frames.length) return;
    const message = {type: 'batch', frames, pipeline};
    if (probeKind) message.probe = {...probeStats};
    self.postMessage(message, transfers);
    frames = [];
    transfers = [];
}

function readTs(destination, size) {
    if (!chunk) return -2; // No bytes at hand. Only this path needs Asyncify.
    const count = Math.min(size, chunk.length - offset);
    decoder.HEAPU8.set(chunk.subarray(offset, offset + count), destination);
    offset += count;
    if (!rangeRequest && offset >= RANGE_PREFETCH_BYTES && (chaseUrl || rangeOffset < rangeTotal)) requestRange();
    if (offset === chunk.length) {
        chunk = undefined;
        offset = 0;
    }
    return count;
}

async function waitTs(destination, size) {
    try {
        // Release decoded output before waiting on HTTP, even inside a burst.
        if (!stopped) flush();
        if (liveReader) {
            // Keep only the chunk that AVIO is consuming. The next read waits for demand.
            do {
                const {done, value} = await liveReader.read();
                if (done) throw new Error('LIVEのTS配信が終了しました。');
                chunk = value;
            } while (!chunk.length);
        } else {
            const result = await requestRange();
            rangeRequest = undefined;
            if (result.error) throw result.error;
            chunk = result.data;
        }
        if (stopped) return -1;
        return chunk ? readTs(destination, size) : 0;
    } catch (error) {
        inputError = error;
        return -1;
    }
}

function planeLength(stride, width, height) {
    return (height - 1) * stride + width;
}

function copyPlane(target, offset, pointer, sourceStride, width, height) {
    const heap = decoder.HEAPU8;
    const stride = sourceStride >= width ? sourceStride : width;
    const length = planeLength(stride, width, height);
    if (sourceStride >= width) {
        target.set(heap.subarray(pointer, pointer + length), offset);
    } else {
        for (let row = 0; row < height; row++) {
            const start = pointer + sourceStride * row;
            target.set(heap.subarray(start, start + width), offset + row * stride);
        }
    }
    return {offset, length, width, height, stride};
}

function outputVideo(pts, duration, width, height, sarNum, sarDen, colorspace,
    full, interlaced, top, cw, ch, y, u, v, ys, us, vs) {
    if (!Number.isFinite(pts)) return;
    pts = nearestPts(pts, lastAudioEnd ?? referencePts);
    if (targetPts !== undefined && pts + duration <= targetPts) return;

    const yLength = planeLength(Math.max(ys, width), width, height);
    const uLength = planeLength(Math.max(us, cw), cw, ch);
    const bytes = yLength + uLength + planeLength(Math.max(vs, cw), cw, ch);
    if (!videoSlots || bytes > FRAME_RESERVATION || videoBytes < bytes) {
        throw new Error('デコード済み映像の予約容量を超えました。');
    }

    if (videoBufferSize !== bytes) {
        videoBufferSize = bytes;
        pool.length = 0;
    }
    const reuse = pool.findIndex((item) => item.byteLength === bytes);
    const buffer = reuse < 0 ? new ArrayBuffer(bytes) : pool.splice(reuse, 1)[0];
    const target = new Uint8Array(buffer);
    const planes = [
        copyPlane(target, 0, y, ys, width, height),
        copyPlane(target, yLength, u, us, cw, ch),
        copyPlane(target, yLength + uLength, v, vs, cw, ch),
    ];
    frames.push({type: 'video', pts, duration, width, height,
        sar: sarNum > 0 && sarDen > 0 ? sarNum / sarDen : 1,
        colorspace, full, interlaced, top, buffer, planes});
    transfers.push(buffer);
    videoSlots--;
    videoBytes -= bytes;
}

function outputAudio(pts, left, right, samples, channels, rate) {
    const duration = samples / rate;
    pts = Number.isFinite(pts) ? nearestPts(pts, lastAudioEnd ?? referencePts) : lastAudioEnd;
    lastAudioEnd = Number.isFinite(pts) ? pts + duration : undefined;
    if (!Number.isFinite(pts) || (targetPts !== undefined && lastAudioEnd <= targetPts)) return;

    const heap = decoder.HEAPF32;
    const pcm = new Float32Array(samples * channels);
    pcm.set(heap.subarray(left / 4, left / 4 + samples));
    if (channels === 2) pcm.set(heap.subarray(right / 4, right / 4 + samples), samples);
    frames.push({type: 'audio', pts, duration, samples, channels, rate, pcm});
    transfers.push(pcm.buffer);
}

function checked(result) {
    if (inputError) throw inputError;
    // A decoder failure comes from the recording's data; playback can skip past it.
    if (result < 0) throw Object.assign(new Error(decoderError || `FFmpeg エラー (${result})`), {recoverable: true});
    return result;
}

function pipelineState(includeStartup = false) {
    const state = decoder._player_state();
    const normalize = pts => nearestPts(pts, lastAudioEnd ?? referencePts);
    return {
        demux: Boolean(state & CAN_DEMUX),
        audio: Boolean(state & CAN_AUDIO),
        video: Boolean(state & CAN_VIDEO),
        audioEof: Boolean(state & AUDIO_EOF),
        videoEof: Boolean(state & VIDEO_EOF),
        demuxEof: Boolean(state & DEMUX_EOF),
        firstVideoPts: includeStartup ? normalize(decoder._player_first_video_pts()) : NaN,
        eof: (state & (AUDIO_EOF | VIDEO_EOF)) === (AUDIO_EOF | VIDEO_EOF),
        pressure: Boolean(state & VIDEO_PRESSURE),
        nextVideo: state & CAN_VIDEO ? normalize(decoder._player_next_video_time()) : NaN,
        videoLead: 0.17 + Math.min(0.13, videoDecodeMs * 0.003),
    };
}

async function pull({slots, bytes, recycled, wantAudio, audioUrgent, playbackPts, speed = 1, resetVideo}) {
    videoSlots = slots;
    videoBytes = bytes;
    for (const buffer of recycled) {
        if (buffer.byteLength !== videoBufferSize) continue;
        if (pool.length === RECYCLE_LIMIT) pool.shift();
        pool.push(buffer);
    }

    const start = performance.now();
    if (resetVideo) decoder._player_reset_video();
    for (let i = 0; i < MAX_STEPS && !stopped; i++) {
        const pipeline = pipelineState();
        const videoRoom = probeKind === 'decode' ||
            (probeKind !== 'audio' && videoSlots > 0 && videoBytes >= FRAME_RESERVATION);
        const videoDue = !Number.isFinite(pipeline.nextVideo) ||
            pipeline.nextVideo <= playbackPts + pipeline.videoLead * speed;
        decoderError = undefined;
        let result;
        if (wantAudio && pipeline.audio) {
            const before = probeKind ? performance.now() : 0;
            result = checked(decoder._player_audio());
            if (probeKind) probeStats.audioMs += performance.now() - before;
        } else if (wantAudio && pipeline.demux) {
            result = checked(await decoder.ccall('player_demux', 'number', [], [], {async: true}));
        } else if (videoRoom && pipeline.video && (videoDue || (audioUrgent && pipeline.pressure))) {
            const before = performance.now();
            result = checked(decoder._player_video(probeKind === 'decode' ? 0 : 1));
            videoDecodeMs += (performance.now() - before - videoDecodeMs) * 0.2;
            if (probeKind) {
                probeStats.videoMs += performance.now() - before;
                if (result === 3) probeStats.decoded++;
            }
        } else if (videoRoom && pipeline.demux && !pipeline.video) {
            result = checked(await decoder.ccall('player_demux', 'number', [], [], {async: true}));
        } else {
            break;
        }
        // Send PCM immediately, even if the next packet requires network input.
        if (result === 1 || performance.now() - start >= BURST_MS) break;
    }
    if (stopped) return;
    flush(pipelineState(true));
}

importScripts('./ts-range.js');

function requestRange() {
    rangeRequest ??= readRange().then(data => ({data}), error => {
        controller.abort();
        return {error};
    });
    return rangeRequest;
}

async function readRange() {
    if (chaseUrl) return readGrowingRange();
    if (rangeOffset === rangeTotal) return undefined;
    const start = rangeOffset;
    const end = Math.min(start + RANGE_BYTES - 1, (rangeTotal ?? Infinity) - 1);
    const {data, total} = await fetchRange(tsUrl, controller.signal, start, end, rangeTotal);
    rangeOffset += data.length;
    rangeTotal = total;
    return data;
}

// Read the next block of a recording that is still being written. At its end
// this waits for the file to grow, and returns nothing (end of file) only
// once the recording has finished and its size has settled.
async function readGrowingRange() {
    for (;;) {
        if (stopped) return undefined;
        const size = chase?.size ?? 0;
        if (chase && rangeOffset >= size && !chaseReadFailedAt && !chaseStatusFailedAt) {
            if (chase.complete && completeObservedAt &&
                performance.now() - completeObservedAt >= CHASE_SETTLE_MS) return undefined;
            setChasePhase('waiting');
        } else if (chase && rangeOffset < size && !chaseStatusFailedAt) {
            try {
                const start = rangeOffset;
                // The server bounds each response; asking past the known size
                // takes whatever has been written since the last status.
                const {data, total} = await fetchRange(tsUrl, controller.signal, start,
                    start + RANGE_BYTES - 1, size);
                rangeOffset += data.length;
                rangeTotal = total;
                if (total > chase.size) {
                    chase = {...chase, size: total};
                    completeObservedAt = 0;
                }
                chaseReadFailedAt = 0;
                setChasePhase('reading');
                return data;
            } catch (error) {
                if (stopped || controller.signal.aborted) throw error;
                chaseReadFailedAt ||= performance.now();
                if (performance.now() - chaseReadFailedAt >= CHASE_GIVE_UP_MS) {
                    throw new Error(`録画データに再接続できません: ${error.message || error}`);
                }
                setChasePhase('reconnecting');
            }
        }
        await nextStatus();
    }
}

function nextStatus() {
    return new Promise(resolve => statusWaiters.push(resolve));
}

function setChasePhase(phase) {
    if (chasePhase === phase) return;
    chasePhase = phase;
    postChase();
}

function postChase() {
    if (stopped) return;
    self.postMessage({type: 'chase', phase: chasePhase, size: chase?.size ?? 0,
        complete: Boolean(chase?.complete), sourceUrl: tsUrl.href, statusUrl: chaseUrl.href});
}

async function fetchChaseStatus() {
    const timeout = new AbortController();
    const abort = () => timeout.abort();
    controller.signal.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(abort, CHASE_STATUS_TIMEOUT_MS);
    try {
        const response = await fetch(chaseUrl, {signal: timeout.signal, mode: 'same-origin',
            redirect: 'error', cache: 'no-store'});
        if (!response.ok) throw new Error(`録画状態を取得できません (HTTP ${response.status})。`);
        const state = await response.json();
        if (!Number.isSafeInteger(state?.size) || state.size < 0 || typeof state.complete !== 'boolean' ||
            typeof state.identity !== 'string' || !state.identity ||
            !Number.isFinite(state.recordingStart) || state.recordingStart <= 0) {
            throw new Error('録画状態の応答が不正です。');
        }
        return state;
    } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', abort);
    }
}

// Ask for the recording status, pin the take it names, and widen the timeline.
async function refreshChase() {
    const next = await fetchChaseStatus();
    if (chase && (next.identity !== chase.identity || next.recordingStart !== chase.recordingStart ||
        next.size < chase.size)) {
        throw new Error('再生中に録画ファイルが変わりました。');
    }
    if (!chase || next.size !== chase.size || !next.complete) completeObservedAt = 0;
    if (next.complete && !completeObservedAt) completeObservedAt = performance.now();
    // A Range response may already have seen more than this status reports.
    chase = {...next, size: Math.max(next.size, chase?.size ?? 0)};
    rangeTotal = Math.max(rangeTotal ?? 0, chase.size);
    chaseStatusFailedAt = 0;
    // Later requests must reach the same take, never a new file under the name.
    for (const url of [tsUrl, chaseUrl]) {
        url.searchParams.set('identity', next.identity);
        url.searchParams.set('recordingStart', String(next.recordingStart));
    }
    if (chaseReadFailedAt) chasePhase = 'reconnecting';
    else chasePhase = rangeOffset >= chase.size ? 'waiting' : 'reading';
}

function wakeReaders() {
    const waiters = statusWaiters;
    statusWaiters = [];
    for (const resolve of waiters) resolve();
}

async function followChase() {
    while (!stopped) {
        try {
            await refreshChase();
            postChase();
            void extendTimeline();
        } catch (error) {
            if (stopped || controller.signal.aborted) return;
            chaseStatusFailedAt ||= performance.now();
            chasePhase = 'reconnecting';
            postChase();
            if (performance.now() - chaseStatusFailedAt >= CHASE_GIVE_UP_MS) {
                fatal(new Error(`録画状態を確認できません: ${error.message || error}`));
                return;
            }
        }
        wakeReaders();
        await new Promise(resolve => setTimeout(resolve, CHASE_POLL_MS));
    }
    wakeReaders();
}

// Measure the end of the file again once it has grown, so duration and the
// seekable range follow the recording. A failed measurement is tried later.
async function extendTimeline() {
    if (measuring || stopped || !decoder || probeKind || !chase) return;
    if (chaseTimeline && chase.size <= chaseTimeline.total) return;
    measuring = true;
    try {
        const total = chase.size;
        let next;
        if (chaseTimeline) {
            next = await measureTail(tsUrl, controller.signal, total, chaseTimeline.pid, chaseTimeline.origin);
            if (next && next.duration <= chaseTimeline.duration) {
                chaseTimeline = {...chaseTimeline, total};
                return;
            }
        } else {
            next = await measureTimeline(tsUrl, controller.signal, total, decoder._player_video_pid());
        }
        if (!next || stopped) return;
        chaseTimeline = next;
        self.postMessage({type: 'timeline', timeline: next});
    } catch {
        // Measured again at the next status.
    } finally {
        measuring = false;
    }
}

function postError(error) {
    self.postMessage({type: 'error', message: error.message || String(error), recoverable: Boolean(error.recoverable)});
}

function fatal(error) {
    if (stopped) return;
    postError(error);
    stopped = true;
    controller.abort();
    wakeReaders();
    if (!running) closeDecoder();
}

function outputCaption(pointer, size, pts) {
    if (!Number.isFinite(pts)) return;
    const data = decoder.HEAPU8.slice(pointer, pointer + size).buffer;
    frames.push({type: 'caption', pts: nearestPts(pts, lastAudioEnd ?? referencePts), data});
    transfers.push(data);
}

async function open({source, timeline, time, preroll, audioPid, live, chase: chaseStatus, probe: kind}) {
    probeKind = kind;
    if (source instanceof Blob) {
        // A file chosen by the user: read through slice(), nothing is uploaded.
        if (live) throw new Error('選択したファイルは LIVE として開けません。');
        if (chaseStatus) throw new Error('選択したファイルは追っかけ再生できません。');
        tsUrl = source;
    } else {
        tsUrl = new URL(source);
        if (tsUrl.origin !== self.location.origin || tsUrl.username || tsUrl.password ||
            !['http:', 'https:'].includes(tsUrl.protocol)) {
            throw new Error('このページと同じオリジンの TS URL を指定してください。');
        }
    }
    if (chaseStatus && !live) {
        chaseUrl = new URL(chaseStatus);
        if (chaseUrl.origin !== self.location.origin || chaseUrl.username || chaseUrl.password) {
            throw new Error('このページと同じオリジンの録画状態 URL を指定してください。');
        }
        growingRange = true;
        chaseTimeline = timeline;
        void followChase();
    }
    if (timeline) {
        rangeTotal = timeline.total;
        targetPts = time > 0 ? timeline.origin + time : undefined;
        referencePts = timeline.origin + time;
        rangeOffset = await locateSeek(tsUrl, controller.signal, timeline, time, preroll);
    }
    const response = await fetch('./decoder.wasm', {signal: controller.signal, mode: 'same-origin', redirect: 'error'});
    if (!response.ok) throw new Error(`decoder.wasm を取得できません (HTTP ${response.status})。`);
    // Passing bytes also works when the WUI serves WASM as text/plain.
    const wasmBinary = new Uint8Array(await response.arrayBuffer());
    importScripts('./decoder-module.js');
    decoder = await createMpeg2Decoder({
        wasmBinary, readTs, waitTs, outputVideo, outputAudio, outputCaption,
        announceAudio(pid, language, selected) { audioTracks.push({pid, language, selected}); },
        reportError(operation, message) { decoderError = `${operation}: ${message}`; },
        printErr() {},
    });
    if (live) {
        const stream = await fetch(tsUrl, {signal: controller.signal, mode: 'same-origin',
            redirect: 'error', cache: 'no-store'});
        if (!stream.ok || !stream.body) throw new Error(`LIVEのTSを取得できません (HTTP ${stream.status})。`);
        liveReader = stream.body.getReader();
    }
    checked(await decoder.ccall('player_open', 'number', Array(5).fill('number'),
        [probeKind === 'audio' ? 0 : 1, 0, 0, timeline?.pid ?? -1, audioPid ?? -1], {async: true}));
    if (stopped) return;
    self.postMessage({type: 'ready', pipeline: pipelineState(true), audioTracks, frameReservation: FRAME_RESERVATION});
    if (!live && !timeline && !probeKind) {
        const pid = decoder._player_video_pid();
        measuring = Boolean(chaseUrl);
        measureTimeline(tsUrl, controller.signal, rangeTotal, pid).catch(() => null).then(result => {
            measuring = false;
            if (result) chaseTimeline = result;
            if (!stopped) self.postMessage({type: 'timeline', timeline: result});
        });
    }
}

function closeDecoder() {
    try {
        decoder?._player_close();
    } finally {
        self.postMessage({type: 'closed'});
        self.close();
    }
}

self.onmessage = async ({data}) => {
    if (data.type === 'stop') {
        stopped = true;
        controller.abort();
        wakeReaders();
        if (!running) closeDecoder();
        return;
    }
    if (running || stopped) return;
    running = true;
    try {
        if (data.type === 'start') await open(data);
        if (data.type === 'pull') await pull(data);
    } catch (error) {
        if (!stopped) postError(error);
        stopped = true;
        controller.abort();
    } finally {
        running = false;
        if (stopped) closeDecoder();
    }
};
