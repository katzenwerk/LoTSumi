#!/usr/bin/env node
// A small static server for trying the demo locally. No dependencies.
//
//   node tools/serve.mjs [--port 8080] [--host 127.0.0.1] [--dir .] [--proxy http://127.0.0.1:20772]
//                        [--chase recording.ts [--chase-rate 2000000] [--chase-start 16777216]]
//
// It answers byte Range requests (the demo needs them to play a TS by URL;
// `python3 -m http.server` does not). With --proxy, a path that is not a file
// under --dir is forwarded to that origin, so the demo and the TS can share an
// origin. Playing a file chosen in the page needs no server beyond serving
// the page itself.
//
// With --chase, the given file is served as a recording that is still being
// written, for trying chase playback (DirectPlayback.load(url, 0, {chaseStatusUrl})):
//   /chase.m2ts   byte ranges of the part "written" so far, at most 4 MiB each
//   /chase.json   {size, complete, identity, recordingStart}
// The visible size starts at --chase-start bytes and grows by --chase-rate
// bytes per second until it reaches the file size; the recording is reported
// complete two seconds later. These shapes follow Chinachu's chase API.
//   /chase/restart           start growing again from --chase-start
//   /chase/fail?seconds=10   answer 503 on both URLs for a while (reconnection)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const options = {port: '8080', host: '127.0.0.1', dir: fileURLToPath(new URL('..', import.meta.url)), proxy: '',
    chase: '', 'chase-rate': '2000000', 'chase-start': String(16 * 1024 ** 2)};
for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i].replace(/^--/, '');
    if (!(key in options) || process.argv[i + 1] === undefined) { console.error('usage: node tools/serve.mjs [--port N] [--host H] [--dir D] [--proxy URL] [--chase FILE [--chase-rate BYTES_PER_SECOND] [--chase-start BYTES]]'); process.exit(2); }
    options[key] = process.argv[i + 1];
}
const root = path.resolve(options.dir);
const proxy = options.proxy ? new URL(options.proxy) : undefined;
const types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8'};

function forward(request, response) {
    const upstream = http.request({host: proxy.hostname, port: proxy.port, path: request.url, method: request.method, headers: {...request.headers, host: proxy.host}}, answer => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
    });
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
}

const chase = options.chase ? {
    file: path.resolve(options.chase),
    size: fs.statSync(options.chase).size,
    rate: Number(options['chase-rate']),
    start: Number(options['chase-start']),
    begunAt: Date.now(),
    failUntil: 0,
} : undefined;

function chaseSize() {
    return Math.min(chase.size, Math.floor(chase.start + (Date.now() - chase.begunAt) / 1000 * chase.rate));
}

function serveChase(request, response, url) {
    const send = (status, headers = {}, body = '') => {
        response.writeHead(status, {'Cache-Control': 'no-store', ...headers});
        response.end(body);
    };
    if (url.pathname === '/chase/restart') {
        chase.begunAt = Date.now();
        return send(200, {'Content-Type': 'text/plain'}, 'restarted\n');
    }
    if (url.pathname === '/chase/fail') {
        chase.failUntil = Date.now() + 1000 * (Number(url.searchParams.get('seconds')) || 10);
        return send(200, {'Content-Type': 'text/plain'}, 'failing\n');
    }
    if (Date.now() < chase.failUntil) return send(503);
    const size = chaseSize();
    const recordingStart = chase.begunAt;
    const identity = `sim:${chase.begunAt}`;
    const pinned = url.searchParams.get('identity');
    if ((pinned && pinned !== identity) ||
        (url.searchParams.get('recordingStart') && url.searchParams.get('recordingStart') !== String(recordingStart))) {
        return send(409);
    }
    if (url.pathname === '/chase.json') {
        const finishedAt = chase.begunAt + (chase.size - chase.start) / chase.rate * 1000;
        const complete = size === chase.size && Date.now() - finishedAt >= 2000;
        return send(200, {'Content-Type': 'application/json'}, JSON.stringify({size, complete, identity, recordingStart}));
    }
    const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? '');
    if (!range || (!range[1] && !range[2])) return send(400);
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) return send(416, {'Content-Range': `bytes */${size}`, 'Content-Length': 0});
    end = Math.min(end, start + 4 * 1024 ** 2 - 1);
    response.writeHead(206, {'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1});
    if (request.method === 'HEAD') return response.end();
    fs.createReadStream(chase.file, {start, end}).on('error', () => response.destroy()).pipe(response);
}

http.createServer((request, response) => {
    if (chase) {
        const url = new URL(request.url, 'http://x');
        if (['/chase.m2ts', '/chase.json', '/chase/restart', '/chase/fail'].includes(url.pathname)) {
            return serveChase(request, response, url);
        }
    }
    let file;
    try { file = path.join(root, decodeURIComponent(new URL(request.url, 'http://x').pathname)); } catch { response.writeHead(400); return response.end(); }
    if (file !== root && !file.startsWith(root + path.sep)) { response.writeHead(403); return response.end(); }
    if (file.endsWith(path.sep)) file = path.join(file, 'index.html');
    fs.stat(file, (error, stat) => {
        if (error || !stat.isFile()) {
            if (proxy) return forward(request, response);
            response.writeHead(404); return response.end('not found');
        }
        const headers = {'Content-Type': types[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store'};
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
        let start = 0, end = stat.size - 1, status = 200;
        if (range && (range[1] || range[2])) {
            start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
            end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
            if (start > end || start >= stat.size) { response.writeHead(416, {'Content-Range': `bytes */${stat.size}`}); return response.end(); }
            status = 206;
            headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        }
        headers['Content-Length'] = end - start + 1;
        response.writeHead(status, headers);
        if (request.method === 'HEAD') return response.end();
        fs.createReadStream(file, {start, end}).on('error', () => response.destroy()).pipe(response);
    });
}).listen(Number(options.port), options.host, () => console.log(`http://${options.host}:${options.port}/demo/  (dir ${root}${proxy ? `, proxy ${options.proxy}` : ''}${chase ? `, chase /chase.m2ts from ${chase.file}` : ''})`));
