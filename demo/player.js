import { DirectPlayback } from '../index.js';
import { attachCaptions } from './captions.js';
import { PROBE_MODES, startProbe } from './probe.js';

const byId = id => document.getElementById(id);
const form = byId('source-form');
const source = byId('source');
const fileInput = byId('file');
const mode = byId('mode');
const player = byId('player');
const picture = byId('picture');
const seekControls = byId('seek-controls');
const timeline = byId('timeline');
const time = byId('time');
const back = byId('back');
const forward = byId('forward');
const play = byId('play');
const stop = byId('stop');
const mute = byId('mute');
const volume = byId('volume');
const track = byId('track');
const trackControl = byId('track-control');
const channel = byId('channel');
const channelControl = byId('channel-control');
const captionToggle = byId('captions');
const inverseTelecine = byId('inverse-telecine');
const deinterlace = byId('deinterlace');
const speed = byId('speed');
const renderingMode = byId('rendering-mode');
const fullscreen = byId('fullscreen');
const status = byId('status');
const stats = byId('stats');
const diagnostics = byId('telecine-diagnostics');
const copyDiagnostics = byId('copy-diagnostics');
const saveDiagnostics = byId('save-diagnostics');
const eventLog = byId('telecine-log');

// Query parameters for load measurement: ?mode=audio|decode|transfer|render
// runs the probe instead of the player, and stats=0 turns the display off.
// ?ivtc=1 starts with automatic inverse telecine enabled and shows why it
// stops (the readout is empty while the option is unchecked).
const params = new URLSearchParams(location.search);
const ivtcDiagnostics = params.get('ivtc') === '1';
if (ivtcDiagnostics) inverseTelecine.checked = true;
// ?deint=bob starts with bob instead of motion-adaptive deinterlacing.
if (params.get('deint') === 'bob') deinterlace.value = 'bob';
const probeMode = PROBE_MODES.includes(params.get('mode')) ? params.get('mode') : undefined;
const measure = params.get('stats') !== '0';

let session;
let probe;
let muted = false;
let previewing = false;
const renderingLabels = {progressive: '通常', bob: 'Bob', adaptive: '動き適応', 'inverse-telecine': '逆テレシネ'};

function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '--:--';
    const total = Math.floor(Math.max(0, seconds));
    const pad = value => String(value).padStart(2, '0');
    const minutes = Math.floor(total / 60);
    const remainder = pad(total % 60);
    return minutes < 60 ? `${minutes}:${remainder}` : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${remainder}`;
}

const chaseLabels = {reading: '読み込み中', waiting: '録画の伸びを待機中', reconnecting: '再接続中…'};
const chaseState = document.createElement('p');
chaseState.id = 'chase-state';
status.after(chaseState);

function chaseStatusFor(url) {
    const status = new URL(url);
    status.pathname = status.pathname.replace(/\.[^./]*$/, '') + '.json';
    return status.href;
}

function update() {
    const playback = session?.playback;
    const isLive = playback?.live ?? (mode.value === 'live');
    const canSeek = Boolean(playback && !isLive && !playback.failed && Number.isFinite(playback.duration));
    seekControls.hidden = back.hidden = forward.hidden = isLive;
    timeline.disabled = back.disabled = forward.disabled = !canSeek;
    play.disabled = !playback || playback.failed;
    stop.disabled = !playback && !probe;
    play.textContent = playback?.paused === false ? '一時停止' : '再生';
    trackControl.hidden = !canSeek || playback.audioTracks.length < 2;
    channelControl.hidden = playback?.audioChannels !== 2;
    if (!previewing) {
        timeline.max = String(canSeek ? playback.duration : 0);
        timeline.value = String(playback?.currentTime ?? 0);
    }
    const shown = formatTime(previewing ? timeline.valueAsNumber : playback?.currentTime ?? 0);
    timeline.setAttribute('aria-valuetext', shown);
    time.value = `${shown} / ${formatTime(playback?.duration)}`;
}

function closeProbe() {
    if (!probe) return;
    const {stop} = probe;
    probe = undefined;
    stop();
    picture.replaceChildren(createCanvas());
    update();
}

function openProbe(url) {
    stats.hidden = !measure;
    stats.textContent = '';
    status.textContent = `計測モード ${probeMode}${measure ? '' : '（表示なし）'}。音声は出力しません。`;
    const handle = startProbe({
        url: url.href, mode: probeMode, live: mode.value === 'live', measure,
        canvas: picture.querySelector('canvas'),
        onStats: text => { if (probe === handle) stats.textContent = text; },
        onEnd: message => {
            if (probe !== handle) return;
            probe = undefined;
            status.textContent = message;
            update();
        },
    });
    probe = handle;
    update();
}

const releaseReasons = ['comb', 'no-repeat', 'discontinuity', 'format'];
const playbackReasons = ['reject', 'queue-order', 'backpressure', 'audio-restart', 'open', 'reset'];
const stateLabels = {locked: '逆テレシネ中', holding: '保持中（繰り返しが欠測）', unlocked: '未ロック'};
let diagnosticsText = '';
let logText = '';
let loggedEvents = -1;
let diagnosticsTimer;

// Readout of the inverse telecine tracker: what it sees per picture, how it
// scores the phase, and why locks end.
function diagnosticsReport(playback, stats) {
    const origin = playback.timeline?.origin ?? 0;
    const at = pts => Number.isFinite(pts) ? (pts - origin).toFixed(1) + 's' : '--';
    const count = names => names.map(name => `${name} ${stats.counts[name] || 0}`).join(', ');
    const last = stats.last;
    const scores = stats.scores.map((score, phase) => `${phase}:${score}`).join(' ');
    const pattern = stats.pattern ? `top ${stats.pattern.top} / bottom ${stats.pattern.bottom}` : '—';
    return [
        `描画方式 ${renderingMode.value}  ${stateLabels[stats.state]}${stats.missesLeft === undefined ? '' : `（残り欠測 ${stats.missesLeft}）`}`,
        `位相 ${pattern}  点数 ${scores}  差 ${stats.margin}`,
        `cut から ${stats.sinceCut} 枚  cut 通過 ${stats.passes} 回  ロック ${stats.locks} 回  現在 ${stats.run} 枚  直前 ${stats.lastRun} 枚  検査 ${stats.frames} 枚 @${at(stats.last?.pts)}`,
        `判定 ${stats.classes}`,
        `状態 ${stats.states}`,
        '  T/B 上/下の繰り返し（小文字は局所の動きあり） . なし ? なし（低動き） X cut | 途切れ',
        '  L ロック H 保持（欠測中） - 未ロック',
        `最後の解除 ${last ? `${last.reason}${last.visible ? '' : '（Bob 中）'} @${at(last.pts)} ロック ${last.run} 枚 cut から ${last.sinceCut} 枚` : '—'}`,
        `検出器 ${count(releaseReasons)}`,
        `再生側 ${count(playbackReasons)}`
    ].join('\n');
}

// Every lock and release of the session, oldest first (the engine keeps up to
// 20,000 events). Lines: elapsed time, event, run length, pictures inspected.
function logReport(playback, stats) {
    const origin = playback.timeline?.origin ?? 0;
    const at = pts => Number.isFinite(pts) ? (pts - origin).toFixed(1) + 's' : '--';
    return stats.log.map(({reason, source, phase, visible, pts, run, sinceCut, at: inspected}) =>
        `${at(pts).padStart(9)}  ${reason === 'lock' ? `lock(${source}) 位相 ${phase}` : `解除 ${reason}${visible ? '' : ' (Bob 中)'}  ロック ${run} 枚`}  cut から ${sinceCut} 枚  検査 ${inspected} 枚`).join('\n');
}

function showDiagnostics() {
    const playback = session?.playback;
    const stats = ivtcDiagnostics ? playback?.telecineDiagnostics : undefined;
    diagnostics.hidden = copyDiagnostics.hidden = saveDiagnostics.hidden = !stats;
    eventLog.hidden = !stats;
    if (!stats) return;
    diagnosticsText = diagnosticsReport(playback, stats);
    diagnostics.textContent = diagnosticsText;
    // The long log is redrawn only when an event was added, and the view stays
    // where the reader scrolled unless it was at the end.
    if (stats.log.length !== loggedEvents) {
        loggedEvents = stats.log.length;
        logText = logReport(playback, stats);
        const atEnd = eventLog.scrollTop + eventLog.clientHeight >= eventLog.scrollHeight - 4;
        eventLog.textContent = logText || '（まだ記録がありません）';
        if (atEnd) eventLog.scrollTop = eventLog.scrollHeight;
    }
}

function close() {
    closeProbe();
    clearInterval(diagnosticsTimer);
    if (!session) return;
    const {playback, captions, listeners} = session;
    session = undefined;
    chaseState.textContent = '';
    listeners.abort();
    try {
        captions?.destroy();
    } finally {
        playback.destroy();
        picture.replaceChildren(createCanvas());
        picture.style.removeProperty('--picture-aspect');
        previewing = false;
        track.replaceChildren();
        renderingMode.value = '—';
        diagnostics.hidden = copyDiagnostics.hidden = saveDiagnostics.hidden = eventLog.hidden = true;
        loggedEvents = -1;
        logText = '';
        status.textContent = '';
        update();
    }
}

function createCanvas() {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', 'TS映像');
    return canvas;
}

function reportError(error) {
    status.textContent = error?.message || String(error);
    update();
}

// A local file is read in the browser with Blob.slice(); a URL must be
// same-origin and serve byte ranges.
function chosenFile() {
    return fileInput.files?.[0];
}

function start() {
    const file = chosenFile();
    let url;
    try {
        if (file) {
            if (mode.value !== 'recorded') throw new Error('選択したファイルは録画済みTSとして再生します。');
            if (probeMode) throw new Error('計測モードはファイルでは使えません。URLを指定してください。');
        } else {
            url = new URL(source.value.trim(), document.baseURI);
            if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password) {
                throw new Error('このページと同じオリジンのHTTP(S) TS URLを指定してください。TSファイルは上の欄から選べます。');
            }
        }
    } catch (error) {
        reportError(error);
        return;
    }
    close();

    if (probeMode) {
        try {
            openProbe(url);
        } catch (error) {
            closeProbe();
            reportError(error);
        }
        return;
    }

    try {
        const playback = new DirectPlayback(picture.querySelector('canvas'), {inverseTelecine: inverseTelecine.checked, telecineDiagnostics: ivtcDiagnostics, deinterlace: deinterlace.value});
        const listeners = new AbortController();
        session = {playback, listeners};
        if (ivtcDiagnostics) diagnosticsTimer = setInterval(showDiagnostics, 250);
        const listen = (name, handler) => playback.addEventListener(name, handler, {signal: listeners.signal});
        session.captions = attachCaptions(playback, picture);
        session.captions.setEnabled(captionToggle.checked);
        playback.setVolume(volume.valueAsNumber, muted);
        playback.channelMode = channel.value;
        playback.setPlaybackRate(Number(speed.value));
        for (const name of ['durationchange', 'timeupdate', 'play', 'pause', 'audiochannels']) listen(name, update);
        listen('resize', () => picture.style.setProperty('--picture-aspect', String(playback.aspect)));
        listen('audiotracks', () => {
            track.replaceChildren(...playback.audioTracks.map(({pid, language, selected}, i) =>
                new Option(`音声 ${i + 1}${language ? ' (' + language + ')' : ''}`, String(pid), selected, selected)));
            update();
        });
        listen('status', ({detail}) => { status.textContent = detail; });
        listen('renderingmodechange', ({detail}) => { renderingMode.value = renderingLabels[detail]; });
        listen('ended', () => { status.textContent = '再生が終了しました。'; });
        listen('deinterlacefallback', () => {
            deinterlace.value = 'bob';
            status.textContent = '描画が間に合わないため、インターレース解除を Bob に切り替えました。';
        });
        // Chase playback: the status URL is the TS URL with a .json extension
        // (tools/serve.mjs --chase serves both), as with Chinachu's chase API.
        listen('chase', ({detail}) => {
            chaseState.textContent = `追っかけ: ${chaseLabels[detail.phase] ?? detail.phase}` +
                ` / ${(detail.size / 1024 ** 2).toFixed(1)} MiB${detail.complete ? '（録画終了）' : ''}`;
        });
        listen('error', ({detail}) => reportError(detail.error));

        if (file) playback.load(file);
        else if (mode.value === 'live') playback.loadLive(url.href);
        else if (mode.value === 'chase') playback.load(url.href, 0, {chaseStatusUrl: chaseStatusFor(url)});
        else playback.load(url.href);
        playback.play().catch(error => {
            if (session?.playback === playback) reportError(error);
        });
        update();
    } catch (error) {
        close();
        reportError(error);
    }
}

form.addEventListener('submit', event => {
    event.preventDefault();
    start();
});
// Choosing or dropping a file starts playback at once (a user gesture).
fileInput.addEventListener('change', () => {
    if (chosenFile()) { mode.value = 'recorded'; start(); }
});
for (const name of ['dragover', 'drop']) {
    document.addEventListener(name, event => {
        if (!event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        if (name !== 'drop') return;
        const dropped = event.dataTransfer.files[0];
        if (!dropped) return;
        const transfer = new DataTransfer();
        transfer.items.add(dropped);
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event('change'));
    });
}

mode.addEventListener('change', update);
play.addEventListener('click', () => {
    const playback = session?.playback;
    if (!playback) return;
    if (!playback.paused) playback.pause();
    else playback.play().catch(error => {
        if (session?.playback === playback) reportError(error);
    });
});
stop.addEventListener('click', close);
copyDiagnostics.addEventListener('click', () => {
    navigator.clipboard?.writeText(`${diagnosticsText}\n\n${logText}`).then(() => { status.textContent = '診断をコピーしました。'; }, () => { status.textContent = 'コピーできませんでした。表示を選択してください。'; });
});
saveDiagnostics.addEventListener('click', () => {
    const blob = new Blob([`${diagnosticsText}\n\n${logText}\n`], {type: 'text/plain'});
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'lotsumi-ivtc-log.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
window.addEventListener('pagehide', close);

function seek(seconds, pid) {
    previewing = false;
    session?.playback.seek(seconds, pid);
    update();
}
timeline.addEventListener('input', () => { previewing = true; update(); });
timeline.addEventListener('change', () => seek(timeline.valueAsNumber));
for (const name of ['pointercancel', 'blur']) {
    timeline.addEventListener(name, () => { previewing = false; update(); });
}
back.addEventListener('click', () => seek(session.playback.currentTime - 15));
forward.addEventListener('click', () => seek(session.playback.currentTime + 15));
track.addEventListener('change', () => seek(session.playback.currentTime, Number(track.value)));
channel.addEventListener('change', () => {
    if (session) session.playback.channelMode = channel.value;
});
function updateVolume() {
    mute.setAttribute('aria-pressed', String(muted));
    mute.textContent = muted ? 'ミュート解除' : 'ミュート';
    session?.playback.setVolume(volume.valueAsNumber, muted);
}
mute.addEventListener('click', () => { muted = !muted; updateVolume(); });
volume.addEventListener('input', () => { muted = false; updateVolume(); });
captionToggle.addEventListener('change', () => session?.captions.setEnabled(captionToggle.checked));
inverseTelecine.addEventListener('change', () => session?.playback.setInverseTelecine(inverseTelecine.checked));
deinterlace.addEventListener('change', () => session?.playback.setDeinterlace(deinterlace.value));
speed.addEventListener('change', () => session?.playback.setPlaybackRate(Number(speed.value)));

// Fullscreen shows only the picture. The controls are an overlay that appears
// on pointer or key activity and fades after a few seconds; the diagnostics
// keep collecting while hidden, and the status line says what happened on the
// way back.
let idleTimer;
let eventsAtEnter = 0;
let wasExpanded = false;
const isExpanded = () => document.fullscreenElement === player || player.classList.contains('expanded');
function showControls() {
    player.classList.remove('idle');
    clearTimeout(idleTimer);
    if (isExpanded()) idleTimer = setTimeout(() => {
        if (!player.matches(':focus-within, .transport:hover')) player.classList.add('idle');
        else showControls();
    }, 3000);
}
function updateFullscreen() {
    const expanded = isExpanded();
    const log = session?.playback.telecineDiagnostics?.log;
    if (expanded && !wasExpanded) eventsAtEnter = log?.length ?? 0;
    if (!expanded && wasExpanded && log) {
        const added = log.length - eventsAtEnter;
        if (added > 0) status.textContent = `全画面中に、逆テレシネの記録が ${added} 件ありました（下のログを参照）。`;
    }
    wasExpanded = expanded;
    fullscreen.textContent = expanded ? '全画面解除' : '全画面';
    fullscreen.setAttribute('aria-pressed', String(expanded));
    if (expanded) showControls();
    else { clearTimeout(idleTimer); player.classList.remove('idle'); }
}
fullscreen.addEventListener('click', async () => {
    if (player.classList.contains('expanded')) player.classList.remove('expanded');
    else if (document.fullscreenElement === player) {
        try { await document.exitFullscreen(); } catch (error) { reportError(error); }
    } else if (player.requestFullscreen) {
        try { await player.requestFullscreen(); } catch { player.classList.add('expanded'); }
    } else player.classList.add('expanded');
    updateFullscreen();
});
document.addEventListener('fullscreenchange', updateFullscreen);
for (const type of ['pointermove', 'pointerdown', 'keydown', 'touchstart']) player.addEventListener(type, () => { if (isExpanded()) showControls(); });
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && player.classList.contains('expanded')) {
        player.classList.remove('expanded');
        updateFullscreen();
    }
});
update();
