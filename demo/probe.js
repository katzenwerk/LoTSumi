// Load probe for the demo. It drives the decode Worker with the same pull
// protocol as DirectPlayback but replaces the audio output, picture
// presentation and WebGL drawing with a simulated clock, so that the cost of
// each stage can be compared on a device. It is not part of the library API.
//
//   audio    HTTP, demux, AAC decode
//   decode   audio + MPEG-2 decode (decoded pictures are dropped in WASM)
//   transfer decode + YUV copy and transfer to the main thread
//   render   transfer + WebGL upload and one field/picture draw per frame
import { VideoRenderer } from '../engine/video.js';

export const PROBE_MODES = ['audio', 'decode', 'transfer', 'render'];

const START_BUFFER = 0.27;
const TARGET_BUFFER = 0.46;
const LATE = 0.12;
const VIDEO_LIMIT = 15;
const VIDEO_BYTES = 46 * 1024 ** 2;
const STATS_INTERVAL_MS = 500;

export function startProbe({url, mode, live = false, canvas, measure = true, onStats, onEnd}) {
    if (!PROBE_MODES.includes(mode)) throw new Error(`未対応の計測モードです: ${mode}`);
    const exporting = mode === 'transfer' || mode === 'render';
    const renderer = mode === 'render' ? new VideoRenderer(canvas) : undefined;
    const worker = new Worker(new URL('../engine/decode-worker.js', import.meta.url));
    const startedAt = performance.now();
    const m = measure ? {
        pulls: 0, busyMs: 0, audioFrames: 0, received: 0, presented: 0, dropped: 0,
        intervals: 0, intervalSum: 0, intervalMax: 0, slow: 0, lastPts: undefined,
        underruns: 0, stalledMs: 0, minLead: Infinity, renderMs: 0,
        lastPresented: 0, lastAt: startedAt, rate: NaN, worker: {decoded: 0, videoMs: 0, audioMs: 0},
    } : undefined;

    let ready = false, waiting = false, finished = false, pulledAt = 0;
    let pipeline, frameReservation = 0, resetVideo = false;
    let produced = 0, consumed = 0, audioEnd, running = false, last = 0, stalledAt;
    let started, video = [], videoBytes = 0, recycled = [];
    let frameHandle, statsAt = 0, closing;

    function lead() { return produced - consumed; }

    function position() { return running && audioEnd !== undefined ? audioEnd - lead() : Infinity; }

    function request() {
        if (!ready || waiting || pipeline.eof) return;
        const available = lead();
        const wantAudio = !pipeline.audioEof && available < TARGET_BUFFER;
        const audioUrgent = available < START_BUFFER;
        const slots = exporting ? VIDEO_LIMIT - video.length : 0;
        const bytes = exporting ? VIDEO_BYTES - videoBytes : 0;
        const videoRoom = mode === 'decode' || (slots > 0 && bytes >= frameReservation);
        const {demux, audio, video: canVideo, pressure, nextVideo, videoLead} = pipeline;
        const playbackPts = position();
        const videoDue = !Number.isFinite(nextVideo) || nextVideo <= playbackPts + videoLead;
        if (!(wantAudio && (audio || demux)) &&
            !(videoRoom && ((canVideo && (videoDue || (audioUrgent && pressure))) || (!canVideo && demux)))) {
            if (wantAudio && pressure && !videoRoom && video.length) {
                // Same recovery as the player: free the picture queue so audio can advance.
                for (const frame of video) recycle(frame);
                video = [];
                videoBytes = 0;
                resetVideo = true;
                request();
            }
            return;
        }
        const buffers = recycled;
        recycled = [];
        waiting = true;
        pulledAt = performance.now();
        worker.postMessage({type: 'pull', slots, bytes, recycled: buffers, wantAudio, audioUrgent,
            playbackPts, resetVideo}, buffers);
        resetVideo = false;
    }

    function recycle(frame) {
        if (recycled.length < 3) recycled.push(frame.buffer);
    }

    function receive(frame) {
        let i = video.length;
        while (i && frame.pts < video[i - 1].pts) i--;
        video.splice(i, 0, frame);
        videoBytes += frame.buffer.byteLength;
        if (!m) return;
        m.received++;
        if (m.lastPts !== undefined) {
            const interval = (frame.pts - m.lastPts) * 1000;
            if (interval > 0) {
                m.intervals++;
                m.intervalSum += interval;
                m.intervalMax = Math.max(m.intervalMax, interval);
                if (interval > 50) m.slow++;
            }
        }
        m.lastPts = frame.pts;
    }

    function handle(data) {
        switch (data.type) {
        case 'error':
            throw new Error(data.message);
        case 'ready':
            ready = true;
            pipeline = data.pipeline;
            frameReservation = data.frameReservation;
            break;
        case 'batch': {
            pipeline = data.pipeline ?? pipeline;
            waiting = false;
            if (m) {
                m.pulls++;
                m.busyMs += performance.now() - pulledAt;
                if (data.probe) m.worker = data.probe;
            }
            for (const frame of data.frames) {
                if (frame.type === 'audio') {
                    produced += frame.duration;
                    audioEnd = frame.pts + frame.duration;
                    if (m) m.audioFrames++;
                } else if (frame.type === 'video') {
                    receive(frame);
                }
            }
            break;
        }
        default:
            return;
        }
        request();
    }

    function present() {
        if (!running) return;
        const deadline = position() + 0.008;
        let due = 0;
        while (due < video.length && video[due].pts <= deadline) due++;
        if (!due) return;
        const frames = video.splice(0, due);
        const shown = frames.pop();
        for (const frame of [...frames, shown]) videoBytes -= frame.buffer.byteLength;
        if (m) m.dropped += frames.length;
        for (const frame of frames) recycle(frame);
        if (m && shown.pts < position() - LATE) m.dropped++;
        else if (m) m.presented++;
        if (renderer) {
            const before = m ? performance.now() : 0;
            renderer.upload(shown);
            renderer.draw(shown.interlaced ? (shown.top ? 0 : 1) : -1);
            if (m) m.renderMs += performance.now() - before;
        }
        recycle(shown);
    }

    function tick(now) {
        frameHandle = requestAnimationFrame(tick);
        if (!running && audioEnd !== undefined && (lead() >= START_BUFFER || pipeline?.audioEof)) {
            running = true;
            last = now;
            if (started === undefined) started = now;
            if (stalledAt !== undefined) {
                if (m) m.stalledMs += now - stalledAt;
                stalledAt = undefined;
            }
        }
        if (running) {
            consumed += (now - last) / 1000;
            last = now;
            if (consumed >= produced) {
                consumed = produced;
                if (pipeline.audioEof) {
                    finish('再生位置の末尾まで計測しました。');
                    return;
                }
                running = false;
                stalledAt = now;
                if (m) m.underruns++;
            } else if (m && !pipeline.audioEof) {
                m.minLead = Math.min(m.minLead, lead());
            }
        }
        if (pipeline?.eof && audioEnd === undefined) {
            finish('音声を取得できませんでした。');
            return;
        }
        present();
        request();
        if (m && now - statsAt >= STATS_INTERVAL_MS) {
            statsAt = now;
            const seconds = (now - m.lastAt) / 1000;
            if (seconds > 0) m.rate = (m.presented - m.lastPresented) / seconds;
            m.lastAt = now;
            m.lastPresented = m.presented;
            onStats?.(describe(now));
        }
    }

    function describe(now) {
        const f = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : '—';
        const elapsed = (now - startedAt) / 1000;
        const decoded = m.worker.decoded;
        const lines = [
            `計測 ${mode}${live ? ' / LIVE' : ''}　経過 ${f(elapsed)} 秒　音声開始まで ${f(started - startedAt, 0)} ms　復号済み音声 ${f(produced)} 秒`,
            `音声枯渇 ${m.underruns} 回（合計 ${f(m.stalledMs + (stalledAt === undefined ? 0 : now - stalledAt), 0)} ms）　` +
                `音声先行量 現在 ${f(lead(), 2)} 秒 / 最小 ${f(m.minLead, 2)} 秒`,
            `Worker 処理中 ${f(100 * m.busyMs / Math.max(1, now - startedAt), 0)} %（要求 ${m.pulls} 回。TS 待ちを含む）`,
            `音声デコード ${m.audioFrames} フレーム（コーデック呼び出し ${f(m.worker.audioMs, 0)} ms）`,
        ];
        if (mode !== 'audio') {
            lines.push(`映像デコード ${decoded} 枚（コーデック呼び出し ${f(m.worker.videoMs, 0)} ms` +
                `${decoded && m.worker.videoMs ? ` / 平均 ${f(m.worker.videoMs / decoded, 2)} ms・${f(1000 * decoded / m.worker.videoMs, 1)} fps 相当` : ''}）`);
        }
        if (exporting) {
            lines.push(`受信映像 ${m.received} 枚　PTS 間隔 平均 ${f(m.intervalSum / Math.max(1, m.intervals))} ms / ` +
                `最大 ${f(m.intervalMax)} ms / 50 ms 超 ${m.slow} 回`);
            lines.push(`提示推定 ${f(m.rate)} 枚/秒（累計 ${m.presented} 枚）　省略 ${m.dropped} 枚　待機 ${video.length} 枚`);
        }
        if (renderer) {
            lines.push(`WebGL 描画（JS 側の呼び出し時間） 平均 ${f(m.renderMs / Math.max(1, m.presented), 2)} ms/枚`);
        }
        return lines.join('\n');
    }

    function finish(message) {
        if (finished) return;
        finished = true;
        if (m) onStats?.(describe(performance.now()));
        stop();
        onEnd?.(message);
    }

    function stop() {
        finished = true;
        cancelAnimationFrame(frameHandle);
        document.removeEventListener('visibilitychange', hidden);
        closing ??= new Promise(resolve => {
            const done = () => {
                clearTimeout(timeout);
                worker.onmessage = worker.onerror = worker.onmessageerror = null;
                worker.terminate();
                renderer?.close();
                resolve();
            };
            const timeout = setTimeout(done, 150);
            worker.onmessage = ({data}) => { if (data.type === 'closed') done(); };
            worker.onerror = worker.onmessageerror = done;
            worker.postMessage({type: 'stop'});
        });
        return closing;
    }

    function hidden() {
        if (document.hidden) finish('ページが非表示になったため計測を停止しました。');
    }

    worker.onmessage = ({data}) => {
        if (finished) return;
        try { handle(data); } catch (error) { finish(error.message || String(error)); }
    };
    worker.onerror = event => finish(event.message || 'デコード Worker を実行できませんでした。');
    worker.onmessageerror = () => finish('デコード Worker の応答を読み取れませんでした。');
    document.addEventListener('visibilitychange', hidden);
    worker.postMessage({type: 'start', source: url, live, probe: mode});
    frameHandle = requestAnimationFrame(tick);
    return {stop};
}
