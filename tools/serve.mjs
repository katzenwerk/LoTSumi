#!/usr/bin/env node
// A small static server for trying the demo locally. No dependencies.
//
//   node tools/serve.mjs [--port 8080] [--host 127.0.0.1] [--dir .] [--proxy http://127.0.0.1:20772]
//
// It answers byte Range requests (the demo needs them to play a TS by URL;
// `python3 -m http.server` does not). With --proxy, a path that is not a file
// under --dir is forwarded to that origin, so the demo and the TS can share an
// origin. Playing a file chosen in the page needs no server beyond serving
// the page itself.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const options = {port: '8080', host: '127.0.0.1', dir: fileURLToPath(new URL('..', import.meta.url)), proxy: ''};
for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i].replace(/^--/, '');
    if (!(key in options) || process.argv[i + 1] === undefined) { console.error('usage: node tools/serve.mjs [--port N] [--host H] [--dir D] [--proxy URL]'); process.exit(2); }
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

http.createServer((request, response) => {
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
}).listen(Number(options.port), options.host, () => console.log(`http://${options.host}:${options.port}/demo/  (dir ${root}${proxy ? `, proxy ${options.proxy}` : ''})`));
