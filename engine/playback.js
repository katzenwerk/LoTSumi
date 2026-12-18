import { VideoRenderer } from './video.js';
import { TelecineDetector } from './telecine.js';
import { TimeStretch } from './time-stretch.js';

const START_BUFFER = 0.27;
const TARGET_BUFFER = 0.46;
const AUDIO_RESERVE = START_BUFFER;
const START_LEAD = 0.08;
const AUDIO_TICK_MS = 20;
const AUDIO_GROUP = 4;
const LATE = 0.12;
const VIDEO_LIMIT = 15;
const VIDEO_BYTES = 46 * 1024 ** 2;
const RECYCLE_LIMIT = 3;
// Refreshes observed per load check, and the share of missed ones that counts as overload.
const OVERLOAD_WINDOW = 180;
const OVERLOAD_RATIO = 0.15;
const LIVE_MAX_LAG_SECONDS = 3;
const LIVE_RECONNECT_INTERVAL_MS = 30000;
// Skipping past damaged data: the first skip, and the most one fault may grow to.
const RECOVERY_STEP = 0.5;
const RECOVERY_LIMIT = 32;
// Playback speeds accepted by setPlaybackRate().
const MIN_RATE = 0.5;
const MAX_RATE = 2;

// A fault in the recording's data. Playback that has started skips past it (see #recover).
function dataError(message) {
    return Object.assign(new Error(message), {recoverable: true});
}

// Whether `frame` is the picture right after the one presented at `pts`.
function isNextPicture(pts, frame) {
    const delta = frame.pts - pts;
    return delta >= frame.duration * 0.5 && delta <= frame.duration * 1.5;
}

function secondFieldPts(frame, next) {
    const delta = next ? next.pts - frame.pts : 0;
    // Use adjacent PTS for ordinary cadence variation, not for a gap left
    // by dropped input or a discontinuity.
    const duration = delta >= frame.duration * 0.5 && delta <= frame.duration * 1.5
        ? delta : frame.duration;
    return frame.pts + duration / 2;
}

export class DirectPlayback extends EventTarget {
    #cadence;
    #repeatPts;
    #renderingMode = null;
    #telecineDiagnostics = false;
    #telecineHint = null;
    #overload;
    #recovery;
    #nextPreroll;
    #speed = 1;
    #stretch;
    // Scheduled audio as {t0, t1, p0, p1}: output times and the media PTS they play.
    #segments = [];
    // PTS of the next PCM sample to schedule.
    #fedEnd;

    constructor(canvas, {inverseTelecine = false, telecineDiagnostics = false, telecineHint = null, deinterlace = 'bob'} = {}) {
        super();
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio || typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
            throw new Error('FFmpeg 直接再生を利用できません。');
        }
        this.renderer = new VideoRenderer(canvas);
        this.renderer.setDeinterlace(deinterlace);
        try {
            this.context = new Audio();
            this.gain = this.context.createGain();
            this.gain.connect(this.context.destination);
        } catch (error) {
            this.context?.close().catch(() => {});
            this.renderer.close();
            throw error;
        }
        this.canvas = canvas;
        this.paused = true;
        this.volume = 1;
        this.muted = false;
        this.channelMode = 'both';
        this.nodes = new Set();
        this.audioTracks = [];
        this.generation = this.playAttempt = 0;
        this.lastTimeUpdate = -Infinity;
        this.#telecineDiagnostics = telecineDiagnostics;
        this.#telecineHint = telecineHint === 'film' ? 'film' : null;
        if (inverseTelecine) this.#cadence = this.#createCadence();
        canvas.addEventListener('webglcontextlost', this.#contextLost);
        this.context.addEventListener('statechange', this.#audioStateChanged);
        document.addEventListener('visibilitychange', this.#visibilityChanged);
    }

    get duration() { return this.timeline?.duration ?? NaN; }
    get inverseTelecine() { return Boolean(this.#cadence); }
    get telecineHint() { return this.#telecineHint; }
    get renderingMode() { return this.#renderingMode; }
    // Why inverse telecine locks end; undefined unless telecineDiagnostics was set.
    get telecineDiagnostics() { return this.#cadence?.diagnostics; }
    get chasing() { return Boolean(this.chaseStatusUrl); }
    get deinterlace() { return this.renderer.deinterlace; }
    get hasPosition() { return Boolean(this.anchor) || this.lastPts !== undefined; }
    get playbackRate() { return this.#speed; }
    get captionTime() { return this.positioning ? this.captionStart : this.clockPts; }

    get clockPts() {
        if (this.anchor && !this.paused) return this.#videoPosition(this.outputTime);
        return this.lastPts ?? 0;
    }

    get currentTime() {
        if (this.positioning) return this.targetTime;
        const origin = this.timeline?.origin ?? this.firstPts;
        if (!Number.isFinite(origin) || !this.hasPosition) return 0;
        const pts = this.clockPts;
        // The initial demuxer can report wrapped or already corrected PTS.
        const period = 2 ** 33 / 90000;
        const time = pts - origin - Math.round((pts - origin) / period) * period;
        return Math.max(0, Math.min(time, this.timeline?.duration ?? Infinity));
    }

    // `source` is a URL string or a File/Blob chosen by the user.
    // `chaseStatusUrl` plays a recording that is still being written (chase
    // playback): the URL answers {size, complete, identity, recordingStart},
    // and the source then serves finite byte ranges of the growing file.
    load(source, startSeconds, {chaseStatusUrl} = {}) {
        if (chaseStatusUrl && source instanceof Blob) throw new Error('選択したファイルは追っかけ再生できません。');
        this.url = source instanceof Blob ? source : new URL(source, document.baseURI).href;
        this.chaseStatusUrl = chaseStatusUrl ? new URL(chaseStatusUrl, document.baseURI).href : undefined;
        this.chase = this.chaseStatusUrl ? {phase: 'reading', size: 0, complete: false} : undefined;
        this.live = false;
        this.played = false;
        this.#recovery = undefined;
        this.pendingStart = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
        this.#startSegment(0);
    }

    loadLive(url) {
        this.#speed = 1;
        this.url = new URL(url, document.baseURI).href;
        this.chaseStatusUrl = this.chase = undefined;
        this.live = true;
    }

    async play() {
        if (this.destroyed || this.failed || !this.paused) return;
        const attempt = ++this.playAttempt;
        await this.context.resume();
        if (attempt !== this.playAttempt || this.destroyed || this.failed) return;
        if (this.ended) this.seek(0);
        this.paused = false;
        this.dispatchEvent(new Event('play'));
        this.audioTimer = setInterval(this.#audioTick, AUDIO_TICK_MS);
        this.animation = requestAnimationFrame(this.#videoTick);
        if (this.live) {
            this.liveReconnectedAt = -Infinity;
            this.#startSegment(0);
        } else if (!this.anchor) {
            this.#setStatus('読み込み中…');
        }
        this.#audioTick();
    }

    pause() {
        this.playAttempt++;
        if (this.paused) {
            if (this.context.state === 'running') this.context.suspend().catch(() => {});
            return;
        }
        this.lastPts = this.anchor ? this.#videoPosition(this.#outputPosition()) : this.lastPts;
        this.paused = true;
        clearInterval(this.audioTimer);
        cancelAnimationFrame(this.animation);
        this.context.suspend().catch(() => {});
        if (this.live) {
            // Resuming opens a fresh LIVE connection, without playing queued data.
            this.generation++;
            this.#releaseWorker();
            this.#stopNodes();
            this.audio = this.video = this.recycled = [];
            this.#setStatus('');
        }
        this.dispatchEvent(new Event('pause'));
        this.#notifyTime();
    }

    seek(seconds, audioPid = this.audioPid) {
        if (this.live || !Number.isFinite(seconds) || this.destroyed || this.failed ||
            (seconds > 0 && !this.timeline)) return false;
        this.#finishRecovery(null);
        this.targetTime = Math.max(0, Math.min(seconds, this.timeline ? Math.max(0, this.duration - 0.25) : 0));
        this.captionStart = (this.timeline?.origin ?? 0) + Math.max(0, this.targetTime - 30) - 0.25;
        this.positioning = true;
        this.ended = false;
        this.audioPid = audioPid;
        this.dispatchEvent(new Event('seeking'));
        this.#notifyTime();
        this.#startSegment(this.targetTime);
        return true;
    }

    // Plays faster or slower without changing pitch, from MIN_RATE to MAX_RATE;
    // not for LIVE. Audio already scheduled, under half a second, keeps its speed.
    setPlaybackRate(rate) {
        if (this.live || !Number.isFinite(rate) || this.destroyed) return false;
        const speed = Math.max(MIN_RATE, Math.min(MAX_RATE, rate));
        if (speed !== this.#speed) {
            this.#speed = speed;
            this.dispatchEvent(new Event('ratechange'));
        }
        return true;
    }

    setVolume(volume, muted) {
        this.volume = volume;
        this.muted = muted;
        this.gain.gain.setTargetAtTime(muted ? 0 : volume, this.context.currentTime, 0.01);
    }

    setInverseTelecine(enabled) {
        if (this.destroyed || Boolean(enabled) === this.inverseTelecine) return;
        this.#repeatPts = undefined;
        this.#cadence = enabled ? this.#createCadence() : undefined;
        if (!enabled) this.renderer.releaseWeave();
    }

    /**
     * 'film' when the programme is likely 24-frame material (anime, cinema):
     * inverse telecine then locks on less evidence. null restores the standard
     * rules. Kept across setInverseTelecine().
     */
    setTelecineHint(hint) {
        if (this.destroyed) return;
        this.#telecineHint = hint === 'film' ? 'film' : null;
        this.#cadence?.setHint(this.#telecineHint);
    }

    /** 'adaptive' (motion-adaptive) or 'bob'. Applies from the next picture. */
    setDeinterlace(mode) {
        if (this.destroyed) return;
        this.#overload = undefined;
        this.renderer.setDeinterlace(mode === 'adaptive' ? 'adaptive' : 'bob');
    }

    #createCadence() {
        const detector = new TelecineDetector({hint: this.#telecineHint});
        if (this.#telecineDiagnostics) detector.enableDiagnostics();
        return detector;
    }

    #resetTelecine(reason) {
        this.#repeatPts = undefined;
        this.#cadence?.reset(reason);
    }

    #stopNodes() {
        for (const node of this.nodes) {
            node.onended = null;
            try { node.stop(); } catch { /* node.start() can fail. */ }
            node.disconnect();
        }
        this.nodes.clear();
    }

    #releaseWorker() {
        if (this.worker) this.workerClosing = stopWorker(this.worker);
        this.worker = undefined;
        clearTimeout(this.startTimer);
        return this.workerClosing;
    }

    async #startSegment(time) {
        const generation = ++this.generation;
        const preroll = this.#nextPreroll;
        this.#nextPreroll = undefined;
        const closing = this.#releaseWorker();
        this.#stopNodes();
        this.ready = this.waiting = this.startedAudio = this.resumeQuickly = false;
        this.resetVideo = this.recoveredBackpressure = false;
        this.anchor = this.drain = this.nextEpoch = this.pipeline = this.lastPts = this.display = undefined;
        this.#resetTelecine('open');
        this.video = [];
        this.audio = [];
        this.recycled = [];
        this.videoBytes = this.audioSeconds = this.outputTime = 0;
        this.seekPts = time > 0 ? this.timeline.origin + time : undefined;
        if (this.live) {
            this.liveClock = undefined;
            this.dispatchEvent(new Event('seeking'));
        }
        this.#setStatus(this.positioning ? '指定位置を読み込み中…' : '読み込み中…');
        if (closing) await closing;
        if (generation !== this.generation || this.destroyed) return;
        try {
            const worker = new Worker(new URL('./decode-worker.js', import.meta.url));
            this.worker = worker;
            this.startTimer = setTimeout(() => this.#fail(new Error('TS の読み込みがタイムアウトしました。')), 30000);
            worker.onmessage = ({data}) => {
                if (this.worker !== worker) return;
                try { this.#handleWorker(data); } catch (error) { this.#fail(error); }
            };
            worker.onerror = event => this.#fail(new Error(event.message || 'デコード Worker を実行できませんでした。'));
            worker.onmessageerror = () => this.#fail(new Error('デコード Worker の応答を読み取れませんでした。'));
            worker.postMessage({type: 'start', source: this.url, timeline: this.timeline, time, preroll,
                audioPid: this.live ? undefined : this.audioPid, live: this.live, chase: this.chaseStatusUrl});
        } catch (error) {
            this.#fail(error);
        }
    }

    #handleWorker(data) {
        switch (data.type) {
        case 'error':
            throw data.recoverable ? dataError(data.message) : new Error(data.message);
        case 'timeline': {
            if (this.timelineKnown && this.chasing) {
                // A growing recording: only a longer timeline replaces the known one.
                if (data.timeline && !(data.timeline.duration <= this.timeline?.duration)) {
                    this.timeline = data.timeline;
                    this.dispatchEvent(new Event('durationchange'));
                }
                break;
            }
            this.timelineKnown = true;
            this.timeline = data.timeline;
            const start = this.pendingStart;
            this.pendingStart = 0;
            this.dispatchEvent(new Event('durationchange'));
            if (start > 0 && this.timeline && start < this.duration) {
                this.seek(start);
                return;
            }
            if (start > 0 && !this.timeline) throw new Error('録画の再生位置を取得できませんでした。');
            break;
        }
        case 'chase': {
            // Later requests, including those of the next worker after a seek,
            // stay pinned to the recording take the worker found.
            if (data.sourceUrl) this.url = data.sourceUrl;
            if (data.statusUrl) this.chaseStatusUrl = data.statusUrl;
            const {phase, size, complete} = data;
            this.chase = {phase, size, complete};
            this.dispatchEvent(new CustomEvent('chase', {detail: {phase, size, complete}}));
            return;
        }
        case 'ready':
            if (!this.live && !this.positioning && !this.pendingStart) clearTimeout(this.startTimer);
            this.ready = true;
            this.pipeline = data.pipeline;
            this.frameReservation = data.frameReservation;
            this.audioTracks = data.audioTracks;
            this.audioPid = this.audioTracks.find(track => track.selected)?.pid;
            this.dispatchEvent(new Event('audiotracks'));
            if (this.paused && !this.positioning && !this.pendingStart) this.#setStatus('');
            break;
        case 'batch':
            if (data.pipeline) {
                this.pipeline = data.pipeline;
                this.waiting = false;
            }
            if (this.anchor && !this.paused) this.#checkDeadline(this.context.currentTime);
            for (const frame of data.frames) {
                if (frame.type === 'audio') {
                    if (this.audioChannels !== frame.channels) {
                        this.audioChannels = frame.channels;
                        this.dispatchEvent(new Event('audiochannels'));
                    }
                    this.audio.push(frame);
                    this.audioSeconds += frame.duration;
                    this.recoveredBackpressure = false;
                } else if (frame.type === 'video') {
                    this.#queueVideo(frame);
                } else {
                    this.dispatchEvent(new CustomEvent('private_stream_1', {detail: frame}));
                }
            }
            break;
        default:
            return;
        }
        if (!this.paused || this.positioning) this.#serviceAudio();
    }

    #notifyTime() {
        this.lastTimeUpdate = performance.now();
        this.dispatchEvent(new Event('timeupdate'));
    }

    #setStatus(text) {
        if (this.status === text) return;
        this.status = text;
        this.dispatchEvent(new CustomEvent('status', {detail: text}));
    }

    #end() {
        this.ended = true;
        this.pause();
        this.#releaseWorker();
        this.dispatchEvent(new Event('ended'));
    }

    #fail(error) {
        if (this.failed || this.destroyed) return;
        if (error?.recoverable && this.#recover(error)) return;
        this.#finishRecovery(null);
        this.failed = true;
        this.pause();
        this.#releaseWorker();
        this.dispatchEvent(new CustomEvent('error', {detail: {error}}));
    }

    // Damaged data in a recording that has started playing: instead of stopping,
    // open again just after the point decoding reached, reading nothing before
    // it, so the damage is not read again. A fault that recurs before playback
    // got past the last skip skips twice as far, up to RECOVERY_LIMIT seconds.
    // When playback resumes, a 'warning' event reports {message, from, to}:
    // the skipped range in seconds (`to` is null when the viewer seeks first).
    #recover(error) {
        if (this.live || !this.played || !this.timeline) return false;
        const from = this.currentTime;
        const reached = Math.max(from, this.#decodedTime());
        const previous = this.#recovery;
        const recurring = previous && (this.positioning || reached < previous.resumeAt + 2);
        const step = recurring ? previous.step * 2 : RECOVERY_STEP;
        if (step > RECOVERY_LIMIT) return false;
        const recovery = {
            message: error.message,
            from: recurring ? previous.from : from,
            resumeAt: (recurring ? previous.resumeAt : reached) + step,
            step,
        };
        if (recovery.resumeAt >= this.duration - 0.25) {
            // Past the end of a finished recording: it ends there.
            if (this.chasing) return false;
            this.#recovery = recovery;
            this.#finishRecovery(this.duration);
            this.#end();
            return true;
        }
        // Set after seek(), which clears a recovery when the viewer seeks.
        this.#recovery = undefined;
        this.#nextPreroll = 0;
        this.seek(recovery.resumeAt);
        this.#recovery = recovery;
        this.#setStatus('破損箇所を飛ばしています…');
        return true;
    }

    #finishRecovery(to) {
        const recovery = this.#recovery;
        if (!recovery || recovery.reported) {
            if (to === null) this.#recovery = undefined;
            return;
        }
        recovery.reported = true;
        if (to === null) this.#recovery = undefined;
        this.dispatchEvent(new CustomEvent('warning', {detail: {message: recovery.message, from: recovery.from, to}}));
    }

    // The furthest timeline position decoded or queued for decoding.
    #decodedTime() {
        let pts = -Infinity;
        for (const frame of this.video) pts = Math.max(pts, frame.pts);
        const audio = this.audio.at(-1);
        if (audio) pts = Math.max(pts, audio.pts + audio.duration);
        if (Number.isFinite(this.pipeline?.nextVideo)) pts = Math.max(pts, this.pipeline.nextVideo);
        if (!Number.isFinite(pts)) return 0;
        const origin = this.timeline.origin;
        const period = 2 ** 33 / 90000;
        const time = pts - origin - Math.round((pts - origin) / period) * period;
        return Math.max(0, Math.min(time, this.duration));
    }

    #visibilityChanged = () => { if (document.hidden) this.pause(); };
    #audioStateChanged = () => { if (this.context.state === 'interrupted') this.pause(); };
    #contextLost = event => {
        event.preventDefault();
        this.#fail(new Error('WebGL2 コンテキストが失われました。'));
    };

    destroy() {
        if (this.destroyed) return this.workerClosing;
        this.destroyed = true;
        this.generation++;
        this.pause();
        this.#releaseWorker();
        this.#stopNodes();
        this.audio = this.video = this.recycled = [];
        this.context.removeEventListener('statechange', this.#audioStateChanged);
        this.canvas.removeEventListener('webglcontextlost', this.#contextLost);
        document.removeEventListener('visibilitychange', this.#visibilityChanged);
        this.gain.disconnect();
        this.context.close().catch(() => {});
        this.renderer.close();
        return this.workerClosing;
    }

    #queueVideo(frame) {
        const queue = this.video;
        let i = queue.length;
        while (i && frame.pts < queue[i - 1].pts) i--;
        if (frame.pts === this.display?.pts || frame.pts === queue[i - 1]?.pts) {
            this.#recycle(frame);
            return;
        }
        if (this.#cadence && i < queue.length) this.#resetTelecine('queue-order');
        queue.splice(i, 0, frame);
        this.videoBytes += frame.buffer.byteLength;
    }

    #recycle(frame) {
        if (this.recycled.length < RECYCLE_LIMIT) this.recycled.push(frame.buffer);
    }

    #releaseVideo(frame) {
        this.videoBytes -= frame.buffer.byteLength;
        this.#recycle(frame);
    }

    #request() {
        if (!this.ready || this.pipeline.eof || this.waiting) return;
        const scheduled = this.#scheduledLead(this.context.currentTime);
        const wantAudio = !this.pipeline.audioEof && scheduled + this.audioSeconds / this.#speed < TARGET_BUFFER;

        const slots = VIDEO_LIMIT - this.video.length;
        const bytes = VIDEO_BYTES - this.videoBytes;
        const audioUrgent = scheduled < AUDIO_RESERVE;
        const videoRoom = slots > 0 && bytes >= this.frameReservation;
        const {demux, audio, video, pressure, nextVideo, videoLead} = this.pipeline;
        const playbackPts = this.anchor
            ? this.#videoPosition(this.outputTime)
            : Infinity;
        const videoDue = !Number.isFinite(nextVideo) || nextVideo <= playbackPts + videoLead * this.#speed;
        if (!(wantAudio && (audio || demux)) &&
            !(videoRoom && ((video && (videoDue || (audioUrgent && pressure))) || (!video && demux)))) {
            if (wantAudio && pressure && !videoRoom && !this.audio.length && this.video.length) {
                const audibleEnd = this.anchor ? this.#segments.at(-1)?.p1 ?? this.anchor.pts : -Infinity;
                if (this.video[0].pts > audibleEnd + LATE) {
                    if (this.recoveredBackpressure) {
                        throw dataError('映像の待機 PTS に音声時計が届かず、TS の読み取りも再開できませんでした。');
                    }
                    // No path can advance: this queue cannot present until
                    // audio advances, but the packet cap prevents more audio.
                    this.recoveredBackpressure = this.resetVideo = true;
                    for (const frame of this.video) this.#releaseVideo(frame);
                    this.video = [];
                    this.display = undefined;
                    this.#resetTelecine('backpressure');
                    this.#request();
                }
            }
            return;
        }
        const recycled = this.recycled;
        this.recycled = [];
        this.waiting = true;
        this.worker.postMessage({type: 'pull', slots, bytes, recycled, wantAudio, audioUrgent, playbackPts,
            speed: this.#speed, resetVideo: this.resetVideo}, recycled);
        this.resetVideo = false;
    }

    // The media PTS that output time `output` plays, from the scheduled audio.
    #videoPosition(output) {
        const segments = this.#segments;
        const last = segments.at(-1);
        if (!last || output <= segments[0].t0) return segments[0]?.p0 ?? this.anchor.pts;
        if (output >= last.t1) return last.p1 + (this.drain === 'end' ? (output - last.t1) * this.#speed : 0);
        let i = segments.length - 1;
        while (segments[i].t0 > output) i--;
        const {t0, t1, p0, p1} = segments[i];
        return p0 + (output - t0) * (p1 - p0) / (t1 - t0);
    }

    #scheduledLead(now) {
        if (!this.anchor) return 0;
        return Math.max(0, this.scheduledEnd - Math.max(now, this.anchor.time));
    }

    #outputPosition() {
        const {context} = this;
        const timestamp = context.getOutputTimestamp?.();
        const latency = context.outputLatency ?? context.baseLatency ?? 0;
        const estimated = timestamp?.performanceTime > 0
            ? timestamp.contextTime + (performance.now() - timestamp.performanceTime) / 1000
            : context.currentTime - latency;
        this.outputTime = Math.max(this.outputTime, Math.min(estimated, context.currentTime));
        return this.outputTime;
    }

    #startAudio(now) {
        this.startedAudio = true;
        this.firstPts ??= this.audio[0].pts;
        const lead = this.resumeQuickly ? 0.02 : START_LEAD;
        const time = now + lead;
        this.anchor = {pts: this.audio[0].pts, time};
        this.#fedEnd = this.anchor.pts;
        this.#segments = [];
        this.#stretch = undefined;
        if (this.live) {
            clearTimeout(this.startTimer);
            this.liveClock ??= {pts: this.anchor.pts, at: performance.now()};
        }
        this.resumeQuickly = false;
        this.scheduledEnd = time;
        this.audioRun = undefined;
        this.#setStatus('');
        this.played = true;
        this.dispatchEvent(new Event('playing'));
    }

    #checkDeadline(now) {
        if (this.drain || now < this.scheduledEnd) return;
        if (this.nextEpoch !== undefined) {
            this.drain = 'pts';
        } else if (this.pipeline.audioEof && !this.audio.length) {
            this.drain = 'end';
        } else {
            this.drain = this.audio.length ? 'late' : 'starved';
        }
    }

    #scheduleAudio() {
        const {context} = this;
        while (this.audio.length && this.nextEpoch === undefined) {
            const lead = this.scheduledEnd - context.currentTime;
            if (lead <= 0 || lead >= TARGET_BUFFER) return;
            // Collect small AAC frames into one node while there is time.
            if (!this.pipeline.audioEof && lead >= 0.09 && this.audio.length < AUDIO_GROUP) return;

            const {rate, channels} = this.audio[0];
            const blocks = [];
            let length = 0;
            let consumedSeconds = 0;
            let epoch;
            for (const block of this.audio) {
                if (blocks.length === AUDIO_GROUP || block.rate !== rate || block.channels !== channels) break;
                const expected = this.#fedEnd + length / rate;
                let difference = block.pts - expected;
                if (Math.abs(difference) > 0.16) {
                    const following = this.audio[blocks.length + 1];
                    if (!following && !this.pipeline.audioEof && lead > 0.045) break;
                    if (following && Math.abs(following.pts - (expected + block.duration)) < 0.045) {
                        difference = 0; // One outlying timestamp followed by the old timeline.
                    } else {
                        epoch = block.pts;
                        break;
                    }
                }
                const correction = Math.abs(difference) > 0.024 ? Math.round(difference * rate) : 0;
                const skip = Math.min(block.samples, Math.max(0, -correction));
                const silence = Math.max(0, correction);
                const added = silence + block.samples - skip;
                if (blocks.length && added && lead + (length + added) / rate / this.#speed > TARGET_BUFFER) break;
                blocks.push({block, skip, offset: length + silence});
                consumedSeconds += block.duration;
                length += added;
            }
            if (!blocks.length) {
                this.nextEpoch = epoch;
                return;
            }

            if (length) {
                // Preserve delivered PCM if this task missed the render deadline.
                if (this.scheduledEnd - context.currentTime <= 0) return;
                const channelMode = channels === 2 ? this.channelMode : 'both';
                const outputChannels = channelMode === 'both' ? channels : 1;
                let pcm = [];
                for (let channel = 0; channel < outputChannels; channel++) {
                    const target = new Float32Array(length);
                    for (const {block, skip, offset} of blocks) {
                        const at = (channelMode === 'right' ? 1 : channel) * block.samples;
                        target.set(block.pcm.subarray(at + skip, at + block.samples), offset);
                    }
                    pcm.push(target);
                }
                let output = length;
                let from = this.#fedEnd;
                let to = this.#fedEnd + length / rate;
                if (this.#speed !== 1 || this.#stretch) {
                    // Once used, the stretcher stays until audio restarts: it holds input not yet played.
                    let stretch = this.#stretch;
                    if (stretch?.channels !== outputChannels || stretch.sampleRate !== rate) {
                        stretch = this.#stretch = new TimeStretch(outputChannels, rate);
                        stretch.origin = this.#fedEnd;
                    }
                    stretch.rate = this.#speed;
                    const stretched = stretch.push(pcm, length);
                    pcm = stretched.pcm;
                    output = stretched.samples;
                    from = stretch.origin + stretched.from / rate;
                    to = stretch.origin + stretched.to / rate;
                }
                this.#fedEnd += length / rate;
                if (output) {
                    const buffer = context.createBuffer(outputChannels, output, rate);
                    for (let channel = 0; channel < outputChannels; channel++) buffer.getChannelData(channel).set(pcm[channel]);
                    const node = context.createBufferSource();
                    node.buffer = buffer;
                    node.connect(this.gain);
                    this.nodes.add(node);
                    node.onended = () => {
                        node.disconnect();
                        this.nodes.delete(node);
                    };
                    node.start(this.scheduledEnd);
                    if (this.audioRun?.rate !== rate) {
                        this.audioRun = {base: this.scheduledEnd, rate, samples: 0};
                    }
                    const start = this.scheduledEnd;
                    this.audioRun.samples += output;
                    this.scheduledEnd = this.audioRun.base + this.audioRun.samples / rate;
                    const segments = this.#segments;
                    while (segments.length > 1 && segments[0].t1 < context.currentTime - 1) segments.shift();
                    segments.push({t0: start, t1: this.scheduledEnd, p0: from, p1: to});
                }
            }
            this.audio.splice(0, blocks.length);
            this.audioSeconds = Math.max(0, this.audioSeconds - consumedSeconds);
            this.nextEpoch = epoch;
        }
    }

    #serviceAudio() {
        if (this.pendingStart > 0 && !this.timelineKnown) return;
        if (!this.anchor && !this.startedAudio && this.pipeline && !this.#alignInitialAudio()) return;
        if (this.positioning) {
            if (!this.video.length || !this.audio.length) {
                if ((this.pipeline?.videoEof && !this.video.length) || (this.pipeline?.audioEof && !this.audio.length)) {
                    throw dataError('指定した位置の映像と音声を読み込めませんでした。');
                }
                this.#request();
                return;
            }
            this.lastPts = this.audio[0].pts;
            if (!this.#present(Math.max(this.lastPts, this.video[0].pts))) {
                this.#request();
                return;
            }
            clearTimeout(this.startTimer);
            this.positioning = false;
            this.dispatchEvent(new Event('seeked'));
            this.#finishRecovery(this.currentTime);
            this.#notifyTime();
            if (this.paused) this.#setStatus('');
        }
        if (this.paused) return;
        const now = this.context.currentTime;
        if (this.anchor) {
            this.#checkDeadline(now);
            if (this.drain && this.#outputPosition() >= this.scheduledEnd) {
                if (this.pipeline.audioEof && !this.audio.length) {
                    this.drain = 'end';
                }
                if (this.drain === 'end' && this.pipeline.eof &&
                    !this.video.length && this.display?.second === undefined) {
                    this.#end();
                    return;
                }
                if (this.drain !== 'end') this.#resumeAudio();
            }
        }

        if (!this.anchor && this.audio.length &&
            (this.pipeline?.audioEof || this.pipeline?.pressure ||
             this.resumeQuickly || this.audioSeconds >= START_BUFFER)) {
            this.#startAudio(now);
        }
        if (this.anchor && !this.drain) this.#scheduleAudio();
        if (!this.anchor && this.pipeline?.audioEof && !this.audio.length) {
            throw dataError('同期に使える AAC 音声 PTS がありません。');
        }
        this.#request();
    }

    #alignInitialAudio() {
        const {firstVideoPts, videoEof, video} = this.pipeline;
        if (!Number.isFinite(firstVideoPts)) {
            if (videoEof) {
                throw dataError('時刻のある正常な MPEG-2 キーフレームが見つかりませんでした。');
            }
            // Let demux continue if the initial PCM is full but more video
            // is needed to find a usable keyframe.
            if (!video && this.audioSeconds >= TARGET_BUFFER && this.audio.length) {
                this.audioSeconds = Math.max(0, this.audioSeconds - this.audio.shift().duration);
            }
            this.#request();
            return false;
        }

        const start = Math.max(firstVideoPts, this.seekPts ?? -Infinity);
        while (this.audio.length) {
            const block = this.audio[0];
            const skip = Math.min(block.samples, Math.max(0, Math.ceil((start - block.pts) * block.rate)));
            if (!skip) break;
            this.audioSeconds = Math.max(0, this.audioSeconds - skip / block.rate);
            if (skip === block.samples) {
                this.audio.shift();
                continue;
            }
            const samples = block.samples - skip;
            const pcm = new Float32Array(samples * block.channels);
            for (let ch = 0; ch < block.channels; ch++) {
                const start = ch * block.samples;
                pcm.set(block.pcm.subarray(start + skip, start + block.samples), ch * samples);
            }
            this.audio[0] = {...block, pcm, samples, pts: block.pts + skip / block.rate, duration: samples / block.rate};
            break;
        }
        return true;
    }

    #resumeAudio() {
        this.resumeQuickly = this.drain !== 'starved';
        if (this.drain === 'pts') {
            if (this.live) this.liveClock = undefined;
            this.display = undefined;
            this.#resetTelecine('audio-restart');
            const next = this.nextEpoch;
            this.video = this.video.filter((frame) => {
                if (frame.pts >= next - LATE && frame.pts <= next + 1.3) return true;
                this.#releaseVideo(frame);
                return false;
            });
        }
        this.lastPts = this.#videoPosition(this.outputTime);
        this.drain = this.nextEpoch = this.anchor = undefined;
        this.#setStatus('再蓄積中…');
    }

    #audioTick = () => {
        if (this.paused || this.destroyed) return;
        try {
            this.#serviceAudio();
            if (this.liveClock && !this.paused) {
                const now = performance.now();
                const lag = (now - this.liveClock.at) / 1000 - (this.clockPts - this.liveClock.pts);
                if (lag > LIVE_MAX_LAG_SECONDS) {
                    if (now - this.liveReconnectedAt < LIVE_RECONNECT_INTERVAL_MS) {
                        throw new Error('LIVEの再生遅延が継続しています。');
                    }
                    this.liveReconnectedAt = now;
                    this.#startSegment(0);
                    return;
                }
            }
            if (performance.now() - this.lastTimeUpdate >= 250) this.#notifyTime();
        } catch (error) {
            this.#fail(error);
        }
    };

    #videoTick = (now) => {
        if (this.paused || this.destroyed) return;
        try {
            const interval = this.previousRaf === undefined ? undefined : now - this.previousRaf;
            if (interval !== undefined) {
                if (interval >= 4 && interval <= 35) {
                    const previous = this.refreshMs ?? interval;
                    // Limit the influence of a single missed refresh.
                    const sample = Math.min(interval, previous * 1.25);
                    this.refreshMs = previous + (sample - previous) * 0.2;
                }
            }
            this.previousRaf = now;
            this.#watchLoad(interval);
            if (this.anchor) {
                const output = this.#outputPosition();
                if (output >= this.anchor.time) {
                    this.#present(this.#videoPosition(output));
                }
            }
            this.animation = requestAnimationFrame(this.#videoTick);
        } catch (error) {
            this.#fail(error);
        }
    };

    // Motion-adaptive drawing costs more GPU time than bob. If refreshes are
    // missed noticeably more often while it is used, return to bob for this
    // instance ('deinterlacefallback'); setDeinterlace() can enable it again.
    #watchLoad(interval) {
        if (this.#renderingMode !== 'adaptive' || !(interval >= 4 && interval <= 100)) return;
        const load = this.#overload ??= {ticks: 0, late: 0};
        load.ticks++;
        if (interval > (this.refreshMs ?? interval) * 1.6) load.late++;
        if (load.ticks < OVERLOAD_WINDOW) return;
        const overloaded = load.late > load.ticks * OVERLOAD_RATIO;
        this.#overload = undefined;
        if (!overloaded) return;
        this.renderer.setDeinterlace('bob');
        this.dispatchEvent(new CustomEvent('deinterlacefallback', {detail: {late: load.late, ticks: load.ticks}}));
    }

    #filmPicture(queue, index) {
        if (!this.#cadence || this.renderer.weaveUnavailable) return null;
        const frame = queue[index];
        const film = this.#cadence.inspect(frame);
        if (film?.kind === 'repeat') {
            const next = queue[index + 1];
            // Keep the duplicate in the existing queue until its opposite
            // field is needed. Suppress it only if that pair is already safe.
            const pair = next && this.#cadence.inspect(next);
            if (pair?.kind === 'join' && pair.previous === frame.pts && this.renderer.prepareWeave()) {
                this.#repeatPts = frame.pts;
                return film;
            }
            this.#repeatPts = undefined;
            this.#cadence.reject(frame, 'reject');
            return null;
        }
        if (film?.kind === 'join' &&
            (this.#repeatPts !== film.previous || queue[index - 1]?.pts !== film.previous)) return null;
        return film;
    }

    #present(pts) {
        const queue = this.video;
        const display = this.display;
        const deadline = pts + (this.refreshMs ?? 1000 / 60) / 2000;
        const oldest = pts - LATE;
        const previous = display?.presented ?? -Infinity;

        // Expired pictures and pictures older than the current presentation
        // cannot re-enter the display sequence.
        let removed = false;
        while (queue.length) {
            const frame = queue[0];
            const last = frame.interlaced ? secondFieldPts(frame, queue[1]) : frame.pts;
            if (last >= oldest && last > previous && (display === undefined || frame.pts > display.pts)) break;
            this.#releaseVideo(queue.shift());
            removed = true;
        }

        // Evaluate the active second field and new pictures on the same
        // timeline before changing the uploaded textures.
        let index = -1;
        let presentation = display?.second;
        let distance = presentation >= oldest && presentation <= deadline
            ? Math.abs(presentation - pts) : Infinity;
        let second = distance < Infinity;
        let film;
        for (let i = 0; i < queue.length; i++) {
            const frame = queue[i];
            if (frame.pts > deadline) break;
            const candidate = this.#cadence ? this.#filmPicture(queue, i) : null;
            if (candidate?.kind === 'repeat') continue;
            const firstPts = candidate?.pts ?? frame.pts;
            const next = !candidate && frame.interlaced ? secondFieldPts(frame, queue[i + 1]) : undefined;
            if (firstPts >= oldest && firstPts > previous && firstPts <= deadline && Math.abs(firstPts - pts) < distance) {
                index = i;
                presentation = firstPts;
                distance = Math.abs(firstPts - pts);
                second = false;
                film = candidate;
            }
            if (next >= oldest && next > previous && next <= deadline && Math.abs(next - pts) < distance) {
                index = i;
                presentation = next;
                distance = Math.abs(next - pts);
                second = true;
                film = undefined;
            }
        }

        if (display?.second !== undefined && (index >= 0 || display.second < oldest)) {
            display.second = undefined;
        }
        if (distance === Infinity) {
            if (removed) this.#request();
            return false;
        }

        let joined;
        if (index >= 0) {
            const frame = queue[index];
            const next = !film && frame.interlaced ? secondFieldPts(frame, queue[index + 1]) : undefined;
            if (film?.kind === 'join') joined = queue[index - 1];
            for (let i = 0; i < index; i++) this.#releaseVideo(queue.shift());
            queue.shift();
            const aspect = frame.width * frame.sar / frame.height;
            const resize = this.videoWidth !== frame.width || this.videoHeight !== frame.height || this.aspect !== aspect;
            const continuous = this.display !== undefined && isNextPicture(this.display.pts, frame);
            this.renderer.upload(frame, continuous);
            this.videoWidth = frame.width;
            this.videoHeight = frame.height;
            this.aspect = aspect;
            if (resize) this.dispatchEvent(new Event('resize'));
            this.#releaseVideo(frame);
            this.display = {
                pts: frame.pts, presented: presentation,
                first: frame.interlaced ? (frame.top ? 0 : 1) : -1,
                second: second ? undefined : next,
            };
        } else {
            display.second = undefined;
            display.presented = presentation;
        }

        const {first} = this.display;
        // A callback submits at most one field or progressive picture.
        let mode = 'inverse-telecine';
        if (joined) this.renderer.drawJoined(joined, first);
        else if (film) this.renderer.draw(-1);
        else mode = this.renderer.draw(second ? 1 - first : first, second);
        if (mode !== this.#renderingMode) {
            this.#renderingMode = mode;
            this.dispatchEvent(new CustomEvent('renderingmodechange', {detail: mode}));
        }
        this.#request();
        return true;
    }

}

function stopWorker(worker) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timeout);
            worker.onmessage = worker.onerror = worker.onmessageerror = null;
            worker.terminate();
            resolve();
        };
        const timeout = setTimeout(done, 150);
        worker.onmessage = ({data}) => {
            if (data.type === 'closed') done();
        };
        worker.onerror = worker.onmessageerror = () => done();
        try {
            worker.postMessage({type: 'stop'});
        } catch {
            done();
        }
    });
}
