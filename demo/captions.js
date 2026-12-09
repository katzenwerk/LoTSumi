import { Controller, MPEGTSFeeder, SVGDOMRenderer } from './vendor/aribb24.js';

export function attachCaptions(playback, picture) {
    const clock = new EventTarget();
    Object.defineProperties(clock, {
        currentTime: { get: () => playback.captionTime },
        videoWidth: { get: () => playback.videoWidth },
        videoHeight: { get: () => playback.videoHeight }
    });
    const entries = [];
    const listeners = new AbortController();
    const listen = (name, handler) => playback.addEventListener(name, handler, {signal: listeners.signal});

    function destroy() {
        listeners.abort();
        for (const {controller, feeder, renderer} of entries.splice(0)) {
            controller.hide();
            controller.detachMedia();
            controller.detachFeeder();
            controller.detachRenderer(renderer);
            feeder.destroy();
            renderer.destroy();
        }
    }

    try {
        for (const type of ['Caption', 'Superimpose']) {
            const feeder = new MPEGTSFeeder({recieve: {type}, tokenizer: {}, offset: {}});
            const renderer = new SVGDOMRenderer();
            const controller = new Controller();
            const entry = {type, feeder, renderer, controller};
            entries.push(entry);
            controller.attachFeeder(feeder);
            controller.attachRenderer(renderer);
            controller.attachMedia(clock, picture);
            entry.overlay = picture.lastElementChild;
            entry.overlay.setAttribute('preserveAspectRatio', 'none');
        }
    } catch (error) {
        destroy();
        throw error;
    }

    listen('private_stream_1', ({detail: {pts, data}}) => {
        if (pts !== null) for (const {feeder} of entries) feeder.feedB24(data, pts);
    });
    for (const name of ['play', 'pause', 'resize', 'seeking']) {
        listen(name, () => {
            clock.dispatchEvent(new Event(name));
            if (name === 'seeking') {
                for (const {feeder} of entries) {
                    feeder.clear();
                    feeder.prepare(clock.currentTime);
                }
            }
        });
    }
    listen('seeked', () => {
        for (const {controller} of entries) controller.paint(true);
    });

    return {
        setEnabled(enabled) {
            const {controller, overlay} = entries[0];
            if (enabled) {
                overlay.style.removeProperty('display');
                controller.show();
            } else {
                controller.hide();
                overlay.style.display = 'none';
            }
        },
        destroy
    };
}
