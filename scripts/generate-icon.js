'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const raw = Buffer.alloc(SIZE * (1 + SIZE * 4));

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
	let c = n;
	for (let k = 0; k < 8; k++) {
		c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	crcTable[n] = c >>> 0;
}

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const typeBuf = Buffer.from(type, 'ascii');
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function clamp(v, lo, hi) {
	return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
	return a + (b - a) * clamp(t, 0, 1);
}

function distToSegment(px, py, ax, ay, bx, by) {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	const t = lenSq === 0 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function roundedBoxSdf(px, py, cx, cy, halfSize, radius) {
	const qx = Math.abs(px - cx) - halfSize + radius;
	const qy = Math.abs(py - cy) - halfSize + radius;
	return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

const nodes = [[66, 66], [190, 66], [66, 190], [190, 190]];

for (let y = 0; y < SIZE; y++) {
	const rowStart = y * (1 + SIZE * 4);
	raw[rowStart] = 0;
	for (let x = 0; x < SIZE; x++) {
		const idx = rowStart + 1 + x * 4;
		const boxDist = roundedBoxSdf(x, y, 128, 128, 120, 44);
		if (boxDist > 1.5) {
			raw[idx] = raw[idx + 1] = raw[idx + 2] = raw[idx + 3] = 0;
			continue;
		}
		const bgAlpha = clamp(1.2 - boxDist, 0, 1);
		const gradT = (x + y) / (2 * SIZE);
		let r = lerp(11, 22, gradT);
		let g = lerp(16, 33, gradT);
		let b = lerp(32, 62, gradT);

		const rimFactor = clamp(1 - Math.abs(boxDist + 2) / 2.2, 0, 1);
		r = lerp(r, 56, rimFactor * 0.25);
		g = lerp(g, 189, rimFactor * 0.25);
		b = lerp(b, 248, rimFactor * 0.25);

		const d1 = distToSegment(x, y, 66, 66, 190, 190);
		const d2 = distToSegment(x, y, 190, 66, 66, 190);
		const armDist = Math.min(d1, d2);
		const nodeDist = Math.min(...nodes.map(([nx, ny]) => Math.hypot(x - nx, y - ny)));

		const strokeCov = clamp((13.5 - armDist) / 2.0, 0, 1);
		const nodeCov = clamp((16.5 - nodeDist) / 2.0, 0, 1);
		const centerCov = clamp((20.0 - Math.hypot(x - 128, y - 128)) / 2.0, 0, 1);
		const fg = Math.max(strokeCov, nodeCov, centerCov);

		const emT = (x * 0.6 + y * 0.4) / SIZE;
		const fgR = lerp(56, 52, emT);
		const fgG = lerp(189, 211, emT);
		const fgB = lerp(248, 153, emT);

		raw[idx] = Math.round(lerp(r, fgR, fg));
		raw[idx + 1] = Math.round(lerp(g, fgG, fg));
		raw[idx + 2] = Math.round(lerp(b, fgB, fg));
		raw[idx + 3] = Math.round(bgAlpha * 255);
	}
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const idat = zlib.deflateSync(raw, { level: 9 });
const png = Buffer.concat([
	Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
	makeChunk('IHDR', ihdr),
	makeChunk('IDAT', idat),
	makeChunk('IEND', Buffer.alloc(0)),
]);

const outPath = path.resolve(__dirname, '..', 'resources', 'icon.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);
