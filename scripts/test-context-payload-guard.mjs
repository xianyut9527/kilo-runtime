#!/usr/bin/env node
// compaction-anchor 上下文载荷护栏离线回归（2026-12-30）：
//   1) config 钩子收敛过高的 compaction.threshold_percent（Desktop 桩 80 → 默认 65，只降不抬）；
//   2) tool.execute.after 对 read 大图附件原地白底缩略 JPEG、sha256 内存+磁盘缓存复用、原图不改、fail-open。
// 不联网、不起 Kilo；esbuild bundle 模式同 test-memory-bootstrap.mjs。
// 用法：node scripts/test-context-payload-guard.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-payload-guard-test-"));
process.env.XDG_DATA_HOME = path.join(tmpRoot, "xdg-data");
const cacheDir = path.join(tmpRoot, "img-cache");
process.env.KILO_IMAGE_CACHE_DIR = cacheDir;
delete process.env.KILO_COMPACTION_CAP_DISABLE;
delete process.env.KILO_IMAGE_COMPRESS_DISABLE;
delete process.env.KILO_COMPACTION_MAX_THRESHOLD;
delete process.env.KILO_IMAGE_COMPRESS_MIN_BYTES;
delete process.env.KILO_IMAGE_COMPRESS_MAX_EDGE;

const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuildBin)) {
  console.error("[test] esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  process.exit(2);
}
const bundle = path.join(tmpRoot, "compaction-anchor.bundle.mjs");
execFileSync(process.execPath, [
  esbuildBin,
  path.join(ROOT, "plugin", "compaction-anchor.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`,
], { stdio: "inherit" });

const results = [];
const assert = (name, cond) => {
  results.push(`${cond ? "PASS" : "FAIL"} ${name}`);
  if (!cond) process.exitCode = 1;
};

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32 ? zlib.crc32(td) : crc32(td), 0);
  return Buffer.concat([len, td, crcBuf]);
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function makePng(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  // 确定性伪随机（压缩后仍足够大，可稳定触发字节阈值）
  let seed = 1234567;
  for (let y = 0; y < h; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 1; x < stride; x += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[row + x] = (seed >>> 24) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeNoisyQuadrantPng(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const base = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]]; // TL=红 TR=绿 BL=蓝 BR=黄
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  let seed = 424242;
  const rndByte = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; };
  for (let y = 0; y < h; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    const qy = y < h / 2 ? 0 : 1;
    for (let x = 0; x < w; x += 1) {
      const qx = x < w / 2 ? 0 : 1;
      const c = base[qy * 2 + qx];
      const o = row + 1 + x * 3;
      raw[o] = Math.max(0, Math.min(255, c[0] + ((rndByte() % 81) - 40)));
      raw[o + 1] = Math.max(0, Math.min(255, c[1] + ((rndByte() % 81) - 40)));
      raw[o + 2] = Math.max(0, Math.min(255, c[2] + ((rndByte() % 81) - 40)));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeExifSegment(orientation, padBytes = 0) {
  const exif = Buffer.from("Exif\0\0", "ascii");
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  const payload = Buffer.concat([exif, tiff, Buffer.alloc(padBytes)]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(payload.length + 2, 0);
  return Buffer.concat([Buffer.from([0xff, 0xe1]), len, payload]);
}
function jpegWithExif(jpegBuf, orientation, padBytes = 0) {
  return Buffer.concat([jpegBuf.subarray(0, 2), makeExifSegment(orientation, padBytes), jpegBuf.subarray(2)]);
}

try {
  const mod = await import(pathToFileURL(bundle).href);
  const x = mod._export;
  assert("导出唯一函数工厂 CompactionAnchor", typeof mod.CompactionAnchor === "function" && Object.values(mod).filter((v) => typeof v === "function").length === 1);
  const hooks = await mod.CompactionAnchor({});
  assert("工厂注册 config / tool.execute.after / experimental.session.compacting 三钩子", typeof hooks.config === "function" && typeof hooks["tool.execute.after"] === "function" && typeof hooks["experimental.session.compacting"] === "function");

  // ── 1. 压缩阈值上限收敛 ──
  const c1 = { compaction: { threshold_percent: 80 } };
  assert("applyCompactionThresholdCap 80 → 65", x.applyCompactionThresholdCap(c1, {}) !== null && c1.compaction.threshold_percent === 65);
  const c2 = { compaction: { threshold_percent: 50, reserved: 32000 } };
  assert("低于上限的 50 保持不动（只降不抬）", x.applyCompactionThresholdCap(c2, {}) === null && c2.compaction.threshold_percent === 50 && c2.compaction.reserved === 32000);
  const c3 = {};
  x.applyCompactionThresholdCap(c3, {});
  assert("缺失 compaction 时补齐 threshold_percent=65", c3.compaction?.threshold_percent === 65);
  const cn1 = { compaction: { threshold_percent: null } };
  const cn2 = { compaction: { threshold_percent: "" } };
  const cn0 = { compaction: { threshold_percent: 0 } };
  x.applyCompactionThresholdCap(cn1, {});
  x.applyCompactionThresholdCap(cn2, {});
  x.applyCompactionThresholdCap(cn0, {});
  assert("threshold_percent 为 null/'' 按未设补 65，显式 0 不被抬高", cn1.compaction.threshold_percent === 65 && cn2.compaction.threshold_percent === 65 && cn0.compaction.threshold_percent === 0);
  const c4 = { compaction: { threshold_percent: 80 } };
  assert("KILO_COMPACTION_CAP_DISABLE=1 禁用收敛", x.applyCompactionThresholdCap(c4, { KILO_COMPACTION_CAP_DISABLE: "1" }) === null && c4.compaction.threshold_percent === 80);
  const c5 = { compaction: { threshold_percent: 80 } };
  x.applyCompactionThresholdCap(c5, { KILO_COMPACTION_MAX_THRESHOLD: "55" });
  assert("自定义 KILO_COMPACTION_MAX_THRESHOLD=55 生效", c5.compaction.threshold_percent === 55);
  const hookCfg = { compaction: { threshold_percent: 80 } };
  await hooks.config(hookCfg);
  assert("钩子 config(cfg) 原地生效为 65", hookCfg.compaction.threshold_percent === 65);
  await hooks.config(null);

  // ── 2. 图片头解析与纯逻辑判定 ──
  const bigPng = makePng(2400, 1800);
  assert("大图 PNG 尺寸解析为 2400×1800", x.readImageDimensions(bigPng)?.width === 2400 && x.readImageDimensions(bigPng)?.height === 1800);
  assert("大图触发 shouldCompressImage（字节超限且边长>1280）", x.shouldCompressImage(bigPng, 256 * 1024, 1280) === true);
  const smallPng = makePng(200, 200);
  assert("小图不触发压缩（200×200 且字节小）", x.shouldCompressImage(smallPng, 256 * 1024, 1280) === false);
  const bigB64Url = "data:image/png;base64," + bigPng.toString("base64");
  assert("parseDataImageUrl 解析合法 data URI", x.parseDataImageUrl(bigB64Url)?.buf.equals(bigPng) && x.parseDataImageUrl(bigB64Url)?.mime === "image/png");
  assert("parseDataImageUrl 拒绝非 base64/损坏串", x.parseDataImageUrl("https://example.com/a.png") === null && x.parseDataImageUrl("data:image/png;base64,") === null);

  // ── EXIF Orientation 解析（1-8 全覆盖 + 非 JPEG/损坏 fail-safe 回 1） ──
  {
    let allOk = true;
    for (let o = 1; o <= 8; o += 1) {
      const fake = Buffer.concat([Buffer.from([0xff, 0xd8]), makeExifSegment(o), Buffer.from([0xff, 0xd9])]);
      if (x.readJpegOrientation(fake) !== o) allOk = false;
    }
    assert("readJpegOrientation 正确解析 EXIF 方向 1-8", allOk);
    assert("readJpegOrientation 对 PNG/非 JPEG/损坏段安全回 1",
      x.readJpegOrientation(bigPng) === 1
      && x.readJpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00])) === 1
      && x.readJpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xd9])) === 1);
  }

  // fail-open：注入失败的 PS runner（bypassMemoryCache 强制走底层）
  const failRes = await x.compressImageToThumb(bigPng, 1280, { cacheDir: path.join(tmpRoot, "fail-cache"), runPs: async () => null, bypassMemoryCache: true });
  assert("底层缩略失败（超时/报错）返回 null 不抛错（fail-open）", failRes === null);

  // ── 3. tool.execute.after 端到端行为（原地引用不变 + 磁盘缓存 + 开关） ──
  const imgPath = path.join(tmpRoot, "big-test.png");
  fs.writeFileSync(imgPath, bigPng);
  const origFileHash = createHash("sha256").update(fs.readFileSync(imgPath)).digest("hex");

  if (process.platform === "win32") {
    const makeOut = () => {
      const att = { type: "file", mime: "image/png", url: bigB64Url, id: "part-att-1", sessionID: "s-1", messageID: "m-1" };
      const arr = [att];
      return { obj: { title: "big-test.png", output: "Image read successfully", metadata: { truncated: false }, attachments: arr }, arr, att };
    };

    const beforeCompressed = x.imageGuardStats.compressed;
    const beforeMemHits = x.imageGuardStats.memHits;
    const beforeDiskHits = x.imageGuardStats.diskHits;

    const r1 = makeOut();
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1", args: { filePath: imgPath } }, r1.obj);
    assert("压缩后数组引用未变（不替换 attachments 数组）", r1.obj.attachments === r1.arr);
    assert("压缩后元素对象引用未变（保留宿主关联字段）", r1.obj.attachments[0] === r1.att);
    assert("id/sessionID/messageID/type 完整保留", r1.att.id === "part-att-1" && r1.att.sessionID === "s-1" && r1.att.messageID === "m-1" && r1.att.type === "file");
    assert("附件变为合法 JPEG data URI 且魔数/EOI 正确", r1.att.mime === "image/jpeg" && x.looksLikeJpeg(Buffer.from(r1.att.url.slice("data:image/jpeg;base64,".length), "base64")));
    const newJpegBuf = Buffer.from(r1.att.url.slice("data:image/jpeg;base64,".length), "base64");
    const newDim = x.readImageDimensions(newJpegBuf);
    assert(`缩略后长边收敛为 1280（实测 ${newDim?.width}×${newDim?.height}）`, newDim?.width === 1280 && newDim?.height === 960);
    assert(`附件 base64 明显缩小（${bigB64Url.length} → ${r1.att.url.length}）`, r1.att.url.length < bigB64Url.length * 0.5);
    assert("原图文件字节完全未改动", createHash("sha256").update(fs.readFileSync(imgPath)).digest("hex") === origFileHash);
    assert("文本提示含原图未改与局部裁剪指引", r1.obj.output.includes("Image read successfully") && r1.obj.output.includes("原图文件未改动") && r1.obj.output.includes("裁剪局部"));
    assert("metadata.imagePayloadGuard 可观测计数写入", r1.obj.metadata?.imagePayloadGuard?.compressed === 1);
    assert("首次调用真实执行压缩 1 次", x.imageGuardStats.compressed === beforeCompressed + 1);
    const filesAfterOne = fs.readdirSync(cacheDir);
    assert("磁盘零孤儿临时文件：缓存目录只有最终 .jpg，无 src-/dst-/.tmp 残留", filesAfterOne.every((n) => n.endsWith(".jpg")));

    assert("metadata 可观测字段含 reused/failedOpen/elapsedMs",
    r1.obj.metadata?.imagePayloadGuard?.reused === 0
    && r1.obj.metadata?.imagePayloadGuard?.failedOpen === 0
    && Number.isFinite(r1.obj.metadata?.imagePayloadGuard?.elapsedMs)
    && r1.obj.metadata.imagePayloadGuard.elapsedMs >= 0);

  // 幂等铁律：同一 output 再次进入 hook（此时附件已是 1280px JPEG）既不二次有损重编码也不重复追加提示
    const afterFirstUrl = r1.att.url;
    await hooks["tool.execute.after"]({ tool: "read" }, r1.obj);
    assert("已是合规尺寸 JPEG 二次进入 hook 不重复有损压缩（url 完全不变）", r1.att.url === afterFirstUrl);
    assert("同一 output 重复进入 hook 不重复追加护栏提示", (r1.obj.output.match(/__KILO_IMG_SLIM__/g) || []).length === 1);

    // 多图并行 + 零 tmp 残留：3 张图（1 张已缓存 + 2 张新图）并行处理，缓存命中不重复执行
    const pB = makePng(2200, 1650);
    const pC = makePng(2000, 1500);
    const multiOut = {
      output: "ok",
      attachments: [bigPng, pB, pC].map((b) => ({ type: "file", mime: "image/png", url: "data:image/png;base64," + b.toString("base64") })),
    };
    const beforeMultiC = x.imageGuardStats.compressed;
    await hooks["tool.execute.after"]({ tool: "read" }, multiOut);
    assert("多图一次返回并行处理：全部原地转为 image/jpeg", multiOut.attachments.every((a) => a.mime === "image/jpeg" && a.url.startsWith("data:image/jpeg;base64,")));
    assert("多图精确去重：仅压缩 2 张新图（已缓存图 0 次重复执行）", x.imageGuardStats.compressed === beforeMultiC + 2);
    assert("多图压缩后缓存目录依旧零临时残留", fs.readdirSync(cacheDir).every((n) => n.endsWith(".jpg")));

    // 第二次读同一内容 → 内存缓存命中，不再执行 PS
    const beforeR2C = x.imageGuardStats.compressed;
    const beforeR2M = x.imageGuardStats.memHits;
    const r2 = makeOut();
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1", args: { filePath: imgPath } }, r2.obj);
    assert("重复 read 命中内存缓存复用缩略图（不重复压缩）", x.imageGuardStats.compressed === beforeR2C && x.imageGuardStats.memHits === beforeR2M + 1 && r2.att.url === r1.att.url);

    // 清空内存缓存 → 磁盘内容寻址缓存命中
    x.thumbMemCache.clear();
    const beforeR3C = x.imageGuardStats.compressed;
    const beforeR3D = x.imageGuardStats.diskHits;
    const r3 = makeOut();
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1", args: { filePath: imgPath } }, r3.obj);
    assert("跨内存周期命中磁盘缓存（不重新压缩）", x.imageGuardStats.compressed === beforeR3C && x.imageGuardStats.diskHits === beforeR3D + 1 && r3.att.url === r1.att.url);

    // ── 缓存键带 schema 版本 + 参数：旧格式缓存文件不得命中 ──
    const legacySha = createHash("sha256").update(bigPng).digest("hex").slice(0, 24);
    const newKey = x.thumbCacheKey(bigPng, 1280);
    assert("缓存键含 schema 版本且不等于旧格式键", newKey.includes("_v2_") && newKey !== `${legacySha}_e1280`);
    fs.rmSync(path.join(cacheDir, `${newKey}.jpg`), { force: true });
    x.thumbMemCache.clear();
    fs.writeFileSync(path.join(cacheDir, `${legacySha}_e1280.jpg`), newJpegBuf);
    const beforeLegacyC = x.imageGuardStats.compressed;
    const legacyOut = makeOut();
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1" }, legacyOut.obj);
    assert("旧格式缓存文件被忽略并重新生成带版本缓存", x.imageGuardStats.compressed === beforeLegacyC + 1 && fs.existsSync(path.join(cacheDir, `${newKey}.jpg`)));

    // ── 损坏/超边磁盘缓存校验：拒绝复用并重算 ──
    fs.writeFileSync(path.join(cacheDir, `${newKey}.jpg`), Buffer.from("not a jpeg at all"));
    x.thumbMemCache.clear();
    const beforeCorruptC = x.imageGuardStats.compressed;
    const corruptOut = makeOut();
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1" }, corruptOut.obj);
    assert("磁盘缓存损坏时按 miss 重算并产出合法 JPEG", x.imageGuardStats.compressed === beforeCorruptC + 1 && x.looksLikeJpeg(Buffer.from(corruptOut.att.url.slice("data:image/jpeg;base64,".length), "base64")));

    // ── EXIF 方向端到端：源图 2400×1800 + Orientation=6（顺时针 90°）→ 旋转后 1800×2400 → 缩略 960×1280 ──
    const baseRes = await x.compressImageToThumb(bigPng, 4096, { cacheDir, bypassMemoryCache: true, persistDisk: false });
    assert("生成无 EXIF 基准 JPEG 2400×1800", baseRes && x.readImageDimensions(baseRes.thumbBuf)?.width === 2400 && x.readImageDimensions(baseRes.thumbBuf)?.height === 1800);
    assert("isValidDiskThumb 拒绝超边 JPEG、接受合规缩略",
      baseRes && x.isValidDiskThumb(baseRes.thumbBuf, 1280, bigPng.length) === false
      && x.isValidDiskThumb(newJpegBuf, 1280, bigPng.length) === true);
    const exif6Jpeg = jpegWithExif(baseRes.thumbBuf, 6);
    assert("注入 EXIF Orientation=6 后可解析", x.readJpegOrientation(exif6Jpeg) === 6);
    x.thumbMemCache.clear();
    const exifOut = { output: "ok", attachments: [{ type: "file", mime: "image/jpeg", url: "data:image/jpeg;base64," + exif6Jpeg.toString("base64") }] };
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "s-1" }, exifOut);
    const exifThumbBuf = Buffer.from(exifOut.attachments[0].url.slice("data:image/jpeg;base64,".length), "base64");
    const exifDim = x.readImageDimensions(exifThumbBuf);
    assert(`EXIF 6 缩略前已旋转 90°（实测 ${exifDim?.width}×${exifDim?.height}，期望 960×1280）`, exifDim?.width === 960 && exifDim?.height === 1280);
    assert("EXIF 6 输出 JPEG 不含残留 Exif 段且二次进入 hook 幂等不再变", exifThumbBuf.indexOf(Buffer.from("Exif\0\0")) === -1 && await (async () => {
      const beforeUrl = exifOut.attachments[0].url;
      await hooks["tool.execute.after"]({ tool: "read" }, exifOut);
      return exifOut.attachments[0].url === beforeUrl;
    })());

    // ── 像素级验证 EXIF 方向 1-8 映射 + 旋转后尺寸交换 + 输出无 Orientation 残留（防二次旋转） ──
    const qPng = makeNoisyQuadrantPng(800, 600);
    const qBase = await x.compressImageToThumb(qPng, 800, { cacheDir, bypassMemoryCache: true, persistDisk: false });
    assert("生成四象限颜色基准 JPEG 800×600", !!qBase && x.readImageDimensions(qBase.thumbBuf)?.width === 800);
    const exifVariants = await x.mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (o) => {
      const vBuf = jpegWithExif(qBase.thumbBuf, o);
      const res = await x.compressImageToThumb(vBuf, 200, { cacheDir, bypassMemoryCache: true, persistDisk: false });
      const fp = path.join(tmpRoot, `exif-px-${o}.jpg`);
      if (res) fs.writeFileSync(fp, res.thumbBuf);
      return { o, res, fp };
    });
    const expectedCorners = { 1: "RGBY", 2: "GRYB", 3: "YBGR", 4: "BYRG", 5: "RBGY", 6: "BRYG", 7: "YGBR", 8: "GYRB" };
    const pxPs = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName System.Drawing",
      "foreach ($line in [Console]::In.ReadToEnd().Split([char]10)) {",
      "  $p = $line.Trim(); if ($p.Length -eq 0) { continue }",
      "  $bmp = New-Object System.Drawing.Bitmap($p)",
      "  try {",
      "    $x1=[int][Math]::Floor($bmp.Width/4); $x2=[int][Math]::Floor(3*$bmp.Width/4); $y1=[int][Math]::Floor($bmp.Height/4); $y2=[int][Math]::Floor(3*$bmp.Height/4)",
      "    $sb = New-Object Text.StringBuilder",
      "    foreach ($pt in @(@($x1,$y1), @($x2,$y1), @($x1,$y2), @($x2,$y2))) {",
      "      $c = $bmp.GetPixel($pt[0], $pt[1]); $r=[int]$c.R; $g=[int]$c.G; $b=[int]$c.B",
      "      if ($r -gt 160 -and $g -gt 160 -and $b -lt 140) { [void]$sb.Append('Y') }",
      "      elseif ($r -gt 150 -and $g -lt 120 -and $b -lt 120) { [void]$sb.Append('R') }",
      "      elseif ($g -gt 130 -and $r -lt 130 -and $b -lt 130) { [void]$sb.Append('G') }",
      "      elseif ($b -gt 140 -and $r -lt 120) { [void]$sb.Append('B') }",
      "      else { [void]$sb.Append('?') }",
      "    }",
      "    [Console]::Out.Write($p + [char]9 + $sb.ToString() + [char]10)",
      "  } finally { $bmp.Dispose() }",
      "}",
    ].join("\n");
    const pxOut = execFileSync(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(pxPs, "utf16le").toString("base64")],
      { input: exifVariants.map((v) => v.fp).join("\n"), encoding: "utf8", windowsHide: true, timeout: 30000, stdio: ["pipe", "pipe", "pipe"] },
    );
    const pxMap = {};
    for (const ln of pxOut.split(/\r?\n/)) {
      const t = ln.lastIndexOf("\t");
      if (t > 0) pxMap[ln.slice(0, t)] = ln.slice(t + 1);
    }
    const pxFail = [];
    for (const v of exifVariants) {
      const code = pxMap[v.fp];
      if (code !== expectedCorners[v.o]) pxFail.push(`o=${v.o}:${code ?? "无采样"}≠${expectedCorners[v.o]}`);
      const dim = v.res ? x.readImageDimensions(v.res.thumbBuf) : null;
      const wantSwap = [5, 6, 7, 8].includes(v.o);
      if (!dim || (wantSwap ? !(dim.width === 150 && dim.height === 200) : !(dim.width === 200 && dim.height === 150))) {
        pxFail.push(`o=${v.o} 尺寸异常 ${dim?.width}×${dim?.height}`);
      }
      if (!v.res || v.res.thumbBuf.indexOf(Buffer.from("Exif\0\0")) !== -1) pxFail.push(`o=${v.o} 残留 EXIF`);
    }
    assert(`EXIF 1-8 像素级四角色标全部正确且尺寸/无 EXIF 残留（异常：${pxFail.join(",") || "无"}）`, pxFail.length === 0);

    // ── MIME 不一致以 data URI 为准：data:image/jpeg + att.mime=image/png 仍按 JPEG 幂等跳过 ──
    {
      const jpeg1280Url = "data:image/jpeg;base64," + newJpegBuf.toString("base64");
      const misAtt = { mime: "image/png", url: jpeg1280Url }; // 若误用 att.mime=image/png 且 minBytes=1 会误判需压缩
      const misProbe = x.probeImageSkip(misAtt, 1, 2000);
      const misFullSkip = !x.shouldCompressImage(newJpegBuf, 1, 2000, "image/jpeg");
      assert("probeImageSkip 与完整回退均以 data URI MIME 为准（JPEG 幂等跳过不受 att.mime 干扰）",
        misProbe !== null && misProbe.skip === true && misProbe.skip === misFullSkip);
      const beforeMisC = x.imageGuardStats.compressed;
      const misOut = { output: "ok", attachments: [misAtt] };
      await hooks["tool.execute.after"]({ tool: "read" }, misOut);
      assert("钩子完整路径 MIME 不一致同样跳过压缩且不改附件", x.imageGuardStats.compressed === beforeMisC && misAtt.url === jpeg1280Url);
    }

    // ── single-flight：同键并发只执行一次 runPs；失败返回 null 后 inflight 清理可立即重试 ──
    {
      let sfCalls = 0;
      const slowRunPs = async () => { sfCalls += 1; await new Promise((r) => setTimeout(r, 60)); return `OK 1280 960\n${newJpegBuf.toString("base64")}`; };
      const sfOpts = { cacheDir: path.join(tmpRoot, "sf-cache"), runPs: slowRunPs, persistDisk: false, bypassMemoryCache: true };
      const sfAll = await Promise.all(Array.from({ length: 5 }, () => x.compressImageToThumb(bigPng, 1280, sfOpts)));
      assert("single-flight：5 路并发同图仅触发 1 次底层压缩且全部拿到同结果",
        sfCalls === 1 && sfAll.every((r) => r && r.thumbBuf.equals(newJpegBuf)));

      let retryCalls = 0;
      const flakyRunPs = async () => { retryCalls += 1; return retryCalls === 1 ? null : `OK 1280 960\n${newJpegBuf.toString("base64")}`; };
      const retryOpts = { cacheDir: path.join(tmpRoot, "sf-cache2"), runPs: flakyRunPs, persistDisk: false, bypassMemoryCache: true };
      const firstTry = await x.compressImageToThumb(bigPng, 1280, retryOpts);
      const secondTry = await x.compressImageToThumb(bigPng, 1280, retryOpts);
      assert("失败返回 null 后 inflight 正确清理，下一次同图重试成功",
        firstTry === null && secondTry !== null && retryCalls === 2 && x.thumbMemCache.size <= 64);
    }

    // ── 大 EXIF APP1 段（>旧 344 字符窗口）仍走免全量解码预检并正确跳过 ──
    const bigExifJpeg = jpegWithExif(newJpegBuf, 1, 20 * 1024);
    const bigExifUrl = "data:image/jpeg;base64," + bigExifJpeg.toString("base64");
    const probeBigExif = x.probeImageSkip({ mime: "image/jpeg", url: bigExifUrl }, 256 * 1024, 1280);
    assert("大 EXIF APP1 段 JPEG 仍能从头窗口读出尺寸并判定免压缩（非 null/不回落全量解码）",
      probeBigExif !== null && probeBigExif.skip === true && probeBigExif.dim?.width === 1280 && probeBigExif.dim?.height === 960);

    // ── WebP 直接免压跳过（GDI+ 不解码 WebP，杜绝每次 spawn PowerShell 必败重试） ──
    {
      const webpBuf = Buffer.alloc(300 * 1024);
      webpBuf.write("RIFF", 0, "ascii");
      webpBuf.writeUInt32LE(webpBuf.length - 8, 4);
      webpBuf.write("WEBP", 8, "ascii");
      webpBuf.write("VP8X", 12, "ascii");
      webpBuf.writeUInt32LE(10, 16);
      webpBuf.writeUIntLE(2399, 24, 3);
      webpBuf.writeUIntLE(1799, 27, 3);
      const webpUrl = "data:image/webp;base64," + webpBuf.toString("base64");
      const wAtt = { type: "file", mime: "image/webp", url: webpUrl, id: "keep-wp" };
      const wOut = { output: "orig-out", attachments: [wAtt] };
      const cBefore = x.imageGuardStats.compressed;
      await hooks["tool.execute.after"]({ tool: "read" }, wOut);
      assert("WebP 大图在预检阶段直接跳过不 spawn PowerShell（GDI+ 不支持），原附件原样保留",
        x.imageGuardStats.compressed === cBefore && wOut.attachments[0] === wAtt && wAtt.url === webpUrl && wOut.output === "orig-out"
        && x.probeImageSkip(wAtt, 256 * 1024, 1280)?.skip === true);
    }

    // ── >48MB 超大输入头窗口免解码跳过：已达 maxEdge 的 JPEG 头 + 填充至 >50MB 的合法 base64 字符串直接判定 skip ──
    {
      const jHead = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0x00, 0x00, 0x00]); // 24B → 32 base64 字符无 padding，600×800
      const needChars = Math.ceil((50 * 1024 * 1024) / 3) * 4 - jHead.toString("base64").length;
      const hugeJUrl = "data:image/jpeg;base64," + jHead.toString("base64") + "A".repeat(needChars);
      const pHugeJ = x.probeImageSkip({ url: hugeJUrl, mime: "image/jpeg" }, 256 * 1024, 1280);
      const pngHead24 = Buffer.from(bigPng.subarray(0, 24)); // 24B 含 PNG IHDR width/height
      const needPngChars = Math.ceil((50 * 1024 * 1024) / 3) * 4 - pngHead24.toString("base64").length;
      const hugePUrl = "data:image/png;base64," + pngHead24.toString("base64") + "A".repeat(needPngChars);
      const pHugeP = x.probeImageSkip({ url: hugePUrl, mime: "image/png" }, 256 * 1024, 1280);
      assert(">48MB 小尺寸 JPEG 预检直接免全量解码判定 skip，>48MB 超边 PNG 返回 null 回落完整解析（超上限由 parser 拒绝、保持原图）",
        pHugeJ !== null && pHugeJ.skip === true && pHugeJ.dim?.width === 800 && pHugeJ.dim?.height === 600 && pHugeP === null);
    }

    // ── 钩子层 fail-open + 总预算硬顶 A：短预算不做无意义 PowerShell spawn，探测后按 deadline 快速 fail-open ──
    {
      const freshP = makePng(900, 700);
      const budgetOut = {
        output: "orig-out",
        attachments: Array.from({ length: 6 }, (_, i) => {
          const b = Buffer.concat([freshP, Buffer.from([i, i, i])]); // 6 张内容不同避免 single-flight 合并
          return { type: "file", mime: "image/png", url: "data:image/png;base64," + b.toString("base64"), id: `b-${i}` };
        }),
      };
      const beforeUrls = budgetOut.attachments.map((a) => a.url);
      const beforeRefs = budgetOut.attachments.slice();
      const cBefore = x.imageGuardStats.compressed;
      const tB = Date.now();
      await x.slimReadImageAttachments(
        { tool: "read" },
        budgetOut,
        { KILO_IMAGE_GUARD_BUDGET_MS: "200", KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "budget-cache") },
      );
      const bElapsed = Date.now() - tB;
      assert(`短预算硬顶（含预检/解码）：200ms 预算 <500ms 快速收口（实测 ${bElapsed}ms），不做注定超时的 PowerShell 启动`,
        bElapsed < 500 && x.imageGuardStats.compressed === cBefore);
      assert("短预算 fail-open 原附件引用/id/url/mime 完全不变",
        budgetOut.attachments.every((a, i) => a === beforeRefs[i] && a.id === `b-${i}` && a.url === beforeUrls[i] && a.mime === "image/png"));
    }

    // ── 钩子层预算硬顶 B：长预算跨并发批次执行，外层 deadline race 兜底收口且不晚写后台结果 ──
    {
      const freshP2 = makePng(2100, 1580); // 更大尺寸保证压缩耗时显著
      const midOut = {
        output: "orig-out",
        attachments: Array.from({ length: 6 }, (_, i) => ({
          type: "file", mime: "image/png", id: `m-${i}`,
          url: "data:image/png;base64," + Buffer.concat([freshP2, Buffer.from([i + 11, i + 23, i + 37])]).toString("base64"),
        })),
      };
      const beforeUrls = midOut.attachments.map((a) => a.url);
      const beforeRefs = midOut.attachments.slice();
      const tM = Date.now();
      await x.slimReadImageAttachments(
        { tool: "read" },
        midOut,
        { KILO_IMAGE_GUARD_BUDGET_MS: "1000", KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "budget-cache2") },
      );
      const mElapsed = Date.now() - tM;
      // 若预算不封顶，6 张 2100×1580 PNG 跨 3 并发批次完整 PS 压缩通常 >3s；1000ms 预算下应立即放弃未完成项收口
      assert(`跨批次预算硬顶（外层 deadline race 兜底）：1000ms 预算下 6 张 2100×1580 新图在 <2.5s 收口（实测 ${mElapsed}ms）`, mElapsed < 2500);
      assert("预算收口后附件引用/id 保留，url 要么原样未改要么为合法缩略 JPEG",
        midOut.attachments.every((a, i) => a === beforeRefs[i] && a.id === `m-${i}` && (a.url === beforeUrls[i] || a.url.startsWith("data:image/jpeg;base64,"))));
      const afterUrls1 = midOut.attachments.map((a) => a.url);
      await new Promise((r) => setTimeout(r, 800));
      assert("hook 返回后后台迟到压缩任务绝不二次改写 output 附件", midOut.attachments.every((a, i) => a.url === afterUrls1[i]));
    }

    // fail-open 到钩子层：验证损坏 data URI 不抛错且不改
    const badAtt = { type: "file", mime: "image/png", url: "data:image/png;base64,@@@@" };
    const badOut = { output: "ok", attachments: [badAtt] };
    await hooks["tool.execute.after"]({ tool: "read" }, badOut);
    assert("损坏附件原样保留且钩子不抛错", badOut.attachments[0] === badAtt && badAtt.url === "data:image/png;base64,@@@@");

    // 非 read 工具 / 小图 / 一键禁用
    const bashOut = { output: "ok", attachments: [{ type: "file", mime: "image/png", url: bigB64Url }] };
    await hooks["tool.execute.after"]({ tool: "bash" }, bashOut);
    assert("非 read 工具不动附件", bashOut.attachments[0].url === bigB64Url);

    const smallUrl = "data:image/png;base64," + smallPng.toString("base64");
    const smallOut = { output: "ok", attachments: [{ type: "file", mime: "image/png", url: smallUrl }] };
    await hooks["tool.execute.after"]({ tool: "read" }, smallOut);
    assert("小图保持原样不转 JPEG", smallOut.attachments[0].url === smallUrl && smallOut.output === "ok");

    process.env.KILO_IMAGE_COMPRESS_DISABLE = "1";
    const disOut = makeOut();
    await hooks["tool.execute.after"]({ tool: "read" }, disOut.obj);
    assert("KILO_IMAGE_COMPRESS_DISABLE=1 一键禁用生效", disOut.obj.attachments[0].url === bigB64Url && disOut.obj.output === "Image read successfully");
    delete process.env.KILO_IMAGE_COMPRESS_DISABLE;
  } else {
    console.log("[test] 非 Windows 平台跳过 System.Drawing 集成断言（代码路径已 fail-open 跳过）");
  }

  // ── 3. 有界外部读取超时 / safeTrim 码点截断 / probeImageSkip 免解码预检 ──
  assert("safeTrim 在 emoji 码点边界不切碎代理对且折叠空白",
    x.safeTrim("  " + "a".repeat(239) + "😀 bcdef  ", 240) === "a".repeat(239) + "😀…"
    && x.safeTrim("  " + "a".repeat(238) + "\n\t😀 bcdef  ", 240) === "a".repeat(238) + " 😀…"
    && x.safeTrim("  a\n\tb  ", 10) === "a b" && x.safeTrim(null, 10) === "");
  assert("shouldCompressDims JPEG 长边已达标免二次有损重编码（即使超字节阈值），超边/超字节非 JPEG 触发",
    x.shouldCompressDims(500000, { width: 100, height: 100 }, 100, 1600, "image/jpeg") === false
    && x.shouldCompressDims(500000, { width: 100, height: 100 }, 100, 1600, "image/jpg") === false
    && x.shouldCompressDims(500000, { width: 100, height: 100 }, 100, 1600, "image/png") === true
    && x.shouldCompressDims(50, { width: 2000, height: 10 }, 100000, 1600, "image/png") === true
    && x.shouldCompressDims(50, { width: 100, height: 100 }, 100000, 1600, "image/png") === false);
  {
    const pngSmall = makePng(8, 8), pngWide = makePng(2000, 10);
    for (const [label, buf, minBytes, mimeOverride] of [
      ["小尺寸小字节 PNG 免解码跳过", pngSmall, 1024 * 1024, undefined],
      ["宽超边小字节 PNG 需压缩（按尺寸而非字节）", pngWide, 50 * 1024 * 1024, undefined],
      ["att.mime 误标为 image/jpeg 也不改变 PNG 小图判定（以 data URI 为准）", pngSmall, 1024, "image/jpeg"],
    ]) {
      const att = { mime: mimeOverride || "image/png", url: "data:image/png;base64," + buf.toString("base64") };
      const probe = x.probeImageSkip(att, minBytes, 1600);
      const full = x.parseDataImageUrl(att.url);
      const fullSkip = !x.shouldCompressImage(full.buf, minBytes, 1600, att.mime || "image/png");
      assert(`probeImageSkip 与完整解析决策一致：${label}`, probe !== null && probe.skip === fullSkip && (probe.dim !== null || fullSkip));
    }
    const nlUrl = ("data:image/png;base64," + pngSmall.toString("base64")).slice(0, 42) + "\n" + ("data:image/png;base64," + pngSmall.toString("base64")).slice(42);
    assert("含内嵌换行的非规范 base64 probeImageSkip 返回 null 回落完整解析，绝不错误跳过",
      x.probeImageSkip({ mime: "image/png", url: nlUrl }, 1024 * 1024, 1600) === null);
  }

  // ── 孤儿 .tmp 清扫：匹配真实写入名 <key>.jpg.<pid>.<rand>.tmp，仅删超龄 tmp、绝不动新 tmp/.jpg/其它文件 ──
  {
    const sweepDir = path.join(tmpRoot, "sweep-cache");
    fs.mkdirSync(sweepDir, { recursive: true });
    const oldMs = Date.now() - 20 * 60 * 1000;
    const mk = (name, mtimeMs) => {
      const p = path.join(sweepDir, name);
      fs.writeFileSync(p, "x");
      fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
      return p;
    };
    const staleCurrentTmp = mk(`${"a".repeat(24)}_v2_e1280_q80-68-286720.jpg.12345.abcde.tmp`, oldMs);
    const freshCurrentTmp = mk(`${"b".repeat(24)}_v2_e1280_q80-68-286720.jpg.12345.fghij.tmp`, Date.now());
    const legacySrcTmp = mk("src-legacy.tmp", oldMs);
    const nonPluginTmp = mk("other-tool-scratch.tmp", oldMs); // 同目录他工具 .tmp 即使超龄也不删
    const staleJpg = mk("old-keep.jpg", oldMs);
    const unrelated = mk("unrelated.txt", oldMs);
    // 另外放 85 个非本插件命名 .jpg：验证自定义 cacheDir 下 LRU 淘汰也绝不删非本插件文件
    for (let i = 0; i < 85; i += 1) mk(`user-photo-${i}.jpg`, oldMs - i);
    await x.sweepDiskCacheAsync(sweepDir, true);
    assert("孤儿清扫仅删本插件哈希所有权命名的超龄孤儿 tmp，保留新 tmp 且不误删未知前缀 src-*.tmp/他工具 tmp/用户 jpg/非缓存文件",
      !fs.existsSync(staleCurrentTmp) && fs.existsSync(legacySrcTmp)
      && fs.existsSync(freshCurrentTmp) && fs.existsSync(nonPluginTmp)
      && fs.existsSync(staleJpg) && fs.existsSync(unrelated)
      && Array.from({ length: 85 }, (_, i) => fs.existsSync(path.join(sweepDir, `user-photo-${i}.jpg`))).every(Boolean));
  }

  // ── 真 LRU（命中重排）+ 字节上限 + 有界并发 + PowerShell 参数整数消毒 ──
  {
    x.thumbMemCache.clear();
    for (let i = 0; i < 64; i += 1) x.memCachePut(`k${i}`, Buffer.from(`val-${i}`)); // 恰好填满 64 条（k0 最老）
    x.memCacheGet("k0"); // 命中 k0 重排到末尾 → 下次淘汰最老应为 k1 而非 k0
    x.memCachePut("tail", Buffer.from("tail"));
    const keys = Array.from(x.thumbMemCache.keys());
    assert("内存缓存真 LRU：命中项重排不被优先淘汰、最老未用项淘汰、容量条数有界（≤64）",
      keys[keys.length - 1] === "tail" && keys.includes("k0") && !keys.includes("k1") && keys.length === 64);

    x.thumbMemCache.clear();
    const chunk = Buffer.alloc(8 * 1024 * 1024, 1); // 8MB
    for (let i = 0; i < 9; i += 1) x.memCachePut(`big${i}`, chunk); // 理论 72MB > 64MB 字节上限
    const remainBytes = Array.from(x.thumbMemCache.values()).reduce((s, b) => s + b.length, 0);
    assert("内存缓存总字节硬顶生效（9×8MB 注入后总字节 ≤64MB 且淘汰最旧）",
      remainBytes <= 64 * 1024 * 1024 && !x.thumbMemCache.has("big0") && x.thumbMemCache.has("big8"));
    x.thumbMemCache.clear();

    let active = 0, maxActive = 0;
    const mapped = await x.mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 3, async (v) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return v * 2;
    });
    assert("mapWithConcurrency 并发峰值不超 limit 且结果顺序与输入一致",
      maxActive === 3 && JSON.stringify(mapped) === JSON.stringify(Array.from({ length: 12 }, (_, i) => i * 2)));

    const evil = x.buildThumbScript({ maxEdge: "1280; evil", q1: "80); evil", q2: 68, maxOutBytes: "10; evil", orientation: "6); evil" });
    assert("buildThumbScript 对非整数/注入参数回退安全整数常量，脚本无拼接注入",
      evil.includes("$maxEdge = 1280") && evil.includes("$orientation = 1") && !evil.includes("evil"));
  }
  {
    const prevTo = process.env.KILO_COMPACT_ANCHOR_TIMEOUT_MS;
    process.env.KILO_COMPACT_ANCHOR_TIMEOUT_MS = "60";
    try {
      const hangClient = { session: { messages: () => new Promise(() => {}) } };
      const hangDollar = () => ({ text: () => new Promise(() => {}) });
      const hHooks = await mod.CompactionAnchor({ client: hangClient, $: hangDollar, directory: ROOT });
      const hOut = { context: ["existing-anchor-line"] };
      const t0 = Date.now();
      await Promise.race([
        hHooks["experimental.session.compacting"]({ sessionID: "s-hang" }, hOut),
        new Promise((_, rej) => setTimeout(() => rej(new Error("compacting 超时收口自身未返回")), 2500)),
      ]);
      const dt = Date.now() - t0;
      assert("compacting 外部 messages/git 永久挂起时在 env 60ms 超时降级收口（<2s）且保留既有锚点行",
        dt < 2000 && hOut.context[0] === "existing-anchor-line" && hOut.context.some((l) => l.includes("__KILO_COMPACT_ANCHOR__")));
    } finally {
      if (prevTo === undefined) delete process.env.KILO_COMPACT_ANCHOR_TIMEOUT_MS;
      else process.env.KILO_COMPACT_ANCHOR_TIMEOUT_MS = prevTo;
    }
  }

  // ── 查漏补缺 r5（多模型 moa + 自审）：非字符串 output 保护 / 解码前预算预检 / fail-open 局部计数并发隔离 / 磁盘命中刷新 mtime LRU ──
  if (process.platform === "win32") {
    // 构造真实合法且内容各异的噪声 PNG（传入不同宽高使 sha256 互不相同，避免缓存/single-flight 合并干扰计数；尺寸控制在 1.5K–2K 宽防超大内存）
    const mkBigPng = (w, h) => makePng(w, h);
    const mkAttOf = (buf, id) => ({ type: "file", mime: "image/png", url: "data:image/png;base64," + buf.toString("base64"), id });

    // 1) output 为数组/对象/缺省字段：压缩成功也绝不覆盖或新增 output 字段，附件仍原地压缩、metadata 正常写入
    {
      const envOut = { KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "r5-out-cache") };
      const arrPayload = [{ type: "text", text: "original parts" }];
      const objPayload = { text: "obj-payload" };
      const aArr = mkAttOf(mkBigPng(1800, 1350), "out-arr");
      const aObj = mkAttOf(mkBigPng(1824, 1364), "out-obj");
      const aNone = mkAttOf(mkBigPng(1848, 1378), "out-none");
      const outArr = { output: arrPayload, metadata: { keep: 1 }, attachments: [aArr] };
      const outObj = { output: objPayload, attachments: [aObj] };
      const outNone = { attachments: [aNone] };
      await x.slimReadImageAttachments({ tool: "read" }, outArr, envOut);
      await x.slimReadImageAttachments({ tool: "read" }, outObj, envOut);
      await x.slimReadImageAttachments({ tool: "read" }, outNone, envOut);
      assert("非字符串 output（数组/对象）在图片压缩成功时原引用与原值完全不变，附件正常压缩且 metadata 写入",
        outArr.output === arrPayload && arrPayload.length === 1 && !JSON.stringify(outArr.output).includes("__KILO_IMG_SLIM__")
        && outObj.output === objPayload && objPayload.text === "obj-payload"
        && aArr.url.startsWith("data:image/jpeg;base64,") && aObj.url.startsWith("data:image/jpeg;base64,")
        && outArr.metadata.imagePayloadGuard?.compressed === 1 && outArr.metadata.keep === 1);
      assert("原本无 output 字段时不新增 output 字段（不破坏宿主 schema），附件仍正常压缩",
        !("output" in outNone) && aNone.url.startsWith("data:image/jpeg;base64,"));
    }

    // 2) 剩余预算 < MIN_PS_BUDGET_MS 时，probe 判需压缩也不做全量 base64 解码（静态顺序 + 行为双重断言）
    {
      const envB = { KILO_IMAGE_GUARD_BUDGET_MS: "120", KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "r5-budget-cache") };
      const atts = Array.from({ length: 6 }, (_, i) => mkAttOf(mkBigPng(1600 + i * 16, 1200 + i * 10), `pb-${i}`));
      const beforeUrls = atts.map((a) => a.url);
      const outB = { output: "orig", attachments: atts };
      const cBefore = x.imageGuardStats.compressed;
      const t0 = Date.now();
      await x.slimReadImageAttachments({ tool: "read" }, outB, envB);
      const dt = Date.now() - t0;
      const src = fs.readFileSync(path.join(ROOT, "plugin", "compaction-anchor.ts"), "utf8");
      const gateIdx = src.indexOf("if (deadline - Date.now() < MIN_PS_BUDGET_MS) return { c, res: null, touched: false };");
      const probeIdx = src.indexOf("const probe = probeImageSkip(c.att, opts.minBytes, opts.maxEdge)");
      const fallbackParseIdx = src.indexOf("const parsed = parseDataImageUrl(c.att.url)");
      assert("预算闸门前置于 probeImageSkip 与 probe=null 回落的 parseDataImageUrl（源码顺序可静态证）",
        gateIdx > 0 && probeIdx > gateIdx && fallbackParseIdx > probeIdx);
      // probe=null 输入（内嵌换行使预检字符集校验返回 null，但 parseDataImageUrl 允许 \r\n）短预算实测不触发全量压缩
      const rawB64 = mkBigPng(1740, 1280).toString("base64");
      const cutAt = 40000;
      const nlUrl = `data:image/png;base64,${rawB64.slice(0, cutAt)}\n${rawB64.slice(cutAt)}`;
      const nlAtt = { type: "file", mime: "image/png", url: nlUrl, id: "pb-null" };
      const outN = { output: "orig", attachments: [nlAtt] };
      const cBeforeN = x.imageGuardStats.compressed;
      const tN = Date.now();
      await x.slimReadImageAttachments({ tool: "read" }, outN, envB);
      const dtN = Date.now() - tN;
      assert(`probe=null 回落路径同样在解码前预算闸门内快速 fail-open（实测 ${dtN}ms），url 原样保留且 0 压缩`,
        x.probeImageSkip(nlAtt, 32 * 1024, 1280) === null
        && dtN < 500 && nlAtt.url === nlUrl && x.imageGuardStats.compressed === cBeforeN);
      assert(`120ms 短预算（<500ms）下 probe 判需压缩仍快速 fail-open（实测 ${dt}ms）：url/引用不变、0 压缩、不追加 output/metadata`,
        dt < 500 && atts.every((a, i) => a.url === beforeUrls[i] && a.id === `pb-${i}`) && x.imageGuardStats.compressed === cBefore
        && outB.output === "orig" && outB.metadata === undefined);
    }

    // 3) 真实 GDI+ 拒绝「无 IDAT 的截断 PNG IHDR 头」→ fail-open 写 metadata；并发 read 之间 failedOpen 局部计数互不串扰
    {
      const mkTruncPngUrl = (w, h) => {
        const b = Buffer.alloc(33);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
        b.writeUInt32BE(13, 8); b.write("IHDR", 12, "ascii");
        b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
        b[24] = 8; b[25] = 2; // bit depth 8, color type 2 (RGB)，故意不带 IDAT 让 GDI+ 立即报错
        return "data:image/png;base64," + b.toString("base64");
      };
      const envF = { KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "r5-fail-cache") };
      const truncUrl0 = mkTruncPngUrl(5000, 4000);
      const aF0 = { type: "file", mime: "image/png", url: truncUrl0, id: "f0" };
      const outF0 = { output: "keep-text", metadata: {}, attachments: [aF0] };
      await x.slimReadImageAttachments({ tool: "read" }, outF0, envF);
      assert("真实 PS 压缩失败全量 fail-open：原 url/output 完全不变且 metadata 明确记录 compressed=0/failedOpen=1",
        aF0.url === truncUrl0 && outF0.output === "keep-text"
        && outF0.metadata.imagePayloadGuard?.compressed === 0 && outF0.metadata.imagePayloadGuard?.failedOpen === 1);

      // 并发：A 含 1 张必败截断 PNG（约 0.4s 失败）；B 含 4 张全新大图（跨 3 并发两波，耗时 >0.8s，覆盖 A 失败时刻之后）
      // 旧「全局 failOpen 差值」口径会把 A 的失败串进 B；新局部计数保证 B.failedOpen===0、A.failedOpen===1。
      const truncUrlA = mkTruncPngUrl(5000, 4001);
      const aA = { type: "file", mime: "image/png", url: truncUrlA, id: "fa" };
      const outA = { output: "a-text", metadata: {}, attachments: [aA] };
      const bBufs = Array.from({ length: 4 }, (_, i) => mkBigPng(1900 + i * 24, 1420 + i * 12));
      const bAtts = bBufs.map((b, i) => mkAttOf(b, `fb-${i}`));
      const outB = { output: "b-text", metadata: {}, attachments: bAtts };
      const envB = { KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "r5-conc-cache") };
      await Promise.all([
        x.slimReadImageAttachments({ tool: "read" }, outA, envB),
        x.slimReadImageAttachments({ tool: "read" }, outB, envB),
      ]);
      assert("并发 read 下 failedOpen 局部计数互不串扰（失败方 1、成功方 0），成功方 4 张全部压缩且不晚写",
        outA.metadata.imagePayloadGuard?.failedOpen === 1 && outA.metadata.imagePayloadGuard?.compressed === 0 && aA.url === truncUrlA
        && outB.metadata.imagePayloadGuard?.failedOpen === 0 && outB.metadata.imagePayloadGuard?.compressed === 4
        && outB.attachments.every((a) => a.url.startsWith("data:image/jpeg;base64,")));

      // 4) 磁盘缓存命中尽力刷新 mtime：sweep 按 mtime 淘汰，磁盘 LRU 名实相符（而非仅创建时间 FIFO）
      {
        const diskFile = path.join(envB.KILO_IMAGE_CACHE_DIR, `${x.thumbCacheKey(bBufs[0], 1280)}.jpg`);
        x.thumbMemCache.clear(); // 强制走磁盘缓存分支
        const backMs = Date.now() - 3600 * 1000;
        fs.utimesSync(diskFile, new Date(backMs), new Date(backMs));
        const diskHitsBefore = x.imageGuardStats.diskHits;
        const compBefore = x.imageGuardStats.compressed;
        const hit = await x.compressImageToThumb(bBufs[0], 1280, { cacheDir: envB.KILO_IMAGE_CACHE_DIR });
        const mAfter = fs.statSync(diskFile).mtimeMs;
        assert("磁盘缓存命中刷新 mtime（保持 LRU 淘汰语义）且走 diskHits 不重新压缩",
          fs.existsSync(diskFile) && hit?.cache === "disk" && mAfter > backMs + 1800 * 1000
          && x.imageGuardStats.diskHits === diskHitsBefore + 1 && x.imageGuardStats.compressed === compBefore);
        x.thumbMemCache.clear();
      }
    }
  }

  // ── 查漏补缺 r5b（第 5 轮 dual_review 必修 2）：事务化回写回滚——任一附件/正文/metadata 冻结或只读时整笔恢复原状且不抛错 ──
  if (process.platform === "win32") {
    const envTx = { KILO_IMAGE_COMPRESS_MIN_BYTES: String(32 * 1024), KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "r5-tx-cache") };

    // a) 第 2 个附件 Object.freeze：第 1 个附件已改也须回滚到原 url/mime，output 与 metadata 不被部分写入
    {
      const a1 = { type: "file", mime: "image/png", url: "data:image/png;base64," + makePng(1760, 1320).toString("base64"), id: "tx-a1" };
      const a2 = Object.freeze({ type: "file", mime: "image/png", url: "data:image/png;base64," + makePng(1780, 1330).toString("base64"), id: "tx-a2" });
      const origUrl1 = a1.url, origUrl2 = a2.url;
      const out = { output: "orig-body", metadata: {}, attachments: [a1, a2] };
      const origAttsRef = out.attachments;
      let threw = false;
      await x.slimReadImageAttachments({ tool: "read" }, out, envTx).catch(() => { threw = true; });
      assert("第 2 附件冻结抛错触发整笔回滚：第 1 附件恢复原 url/mime、冻结附件与 output/metadata 完全未变且不抛错",
        !threw && out.attachments === origAttsRef && a1.url === origUrl1 && a1.mime === "image/png"
        && a2.url === origUrl2 && out.output === "orig-body" && !("imagePayloadGuard" in out.metadata));
    }

    // b) metadata 冻结：附件提交成功后写 metadata 抛错 → 连已追加的 output.output 备注也一并回滚
    {
      const a1 = { type: "file", mime: "image/png", url: "data:image/png;base64," + makePng(1800, 1340).toString("base64"), id: "tx-m1" };
      const origUrl = a1.url;
      const frozenMeta = Object.freeze({ keep: true });
      const out = { output: "orig-body-m", metadata: frozenMeta, attachments: [a1] };
      let threw = false;
      await x.slimReadImageAttachments({ tool: "read" }, out, envTx).catch(() => { threw = true; });
      assert("metadata 冻结导致提交失败时回滚附件与已追加的 output.output 备注（无 SLIM_MARK 残留）",
        !threw && a1.url === origUrl && a1.mime === "image/png" && out.output === "orig-body-m"
        && out.metadata === frozenMeta && !("imagePayloadGuard" in out.metadata));
    }

    // c) output 对象整体 Object.freeze：output.output 写入抛错 → 已提交附件同样回滚
    {
      const a1 = { type: "file", mime: "image/png", url: "data:image/png;base64," + makePng(1820, 1350).toString("base64"), id: "tx-o1" };
      const origUrl = a1.url;
      const out = Object.freeze({ output: "orig-body-o", metadata: {}, attachments: [a1] });
      let threw = false;
      await x.slimReadImageAttachments({ tool: "read" }, out, envTx).catch(() => { threw = true; });
      assert("output 对象冻结导致备注写入抛错时回滚已压缩附件且 output 原样保留、不向外抛错",
        !threw && a1.url === origUrl && a1.mime === "image/png" && out.output === "orig-body-o" && out.attachments[0] === a1);
    }
  }

  // ── 第 6 轮红队静态项与边界加固回归：>48MB 解码前拦截（精确边界不误杀）、PNG 8 字节魔数、磁盘缓存 EOI 校验 ──
  {
    const b64ExactMaxLen = (48 * 1024 * 1024 * 4) / 3; // 67,108,864（4 的整数倍，无 padding）
    const exactMaxUrl = "data:image/png;base64," + "A".repeat(b64ExactMaxLen);
    const overMaxUrl = "data:image/png;base64," + "A".repeat(b64ExactMaxLen + 4); // 解码将达 48MB+3 字节
    const parsedExact = x.parseDataImageUrl(exactMaxUrl);
    const parsedOver = x.parseDataImageUrl(overMaxUrl);
    const pSrc = fs.readFileSync(path.join(ROOT, "plugin", "compaction-anchor.ts"), "utf8");
    const fnSlice = pSrc.slice(pSrc.indexOf("function parseDataImageUrl("), pSrc.indexOf("function shouldCompressDims("));
    const preIdx = fnSlice.indexOf("if (((url.length - b64Start) * 3) / 4 > MAX_IMAGE_INPUT_BYTES) return null;");
    const bufIdx = fnSlice.indexOf('Buffer.from(m[2], "base64")');
    assert("parseDataImageUrl 字节上界闸门前置于全量正则捕获与 Buffer.from：恰 48MB 接受、超 48MB(+4 字符) 免解码直接拒绝",
      preIdx > 0 && bufIdx > preIdx && parsedExact?.buf.length === 48 * 1024 * 1024 && parsedOver === null);
  }
  {
    const fakePng = Buffer.alloc(24);
    fakePng[0] = 0x89; fakePng[1] = 0x50; fakePng[2] = 0x4e; fakePng[3] = 0x47; // 仅前 4 字节像 PNG，第 4..7 字节非 0D0A1A0A
    fakePng.writeUInt32BE(2000, 16); fakePng.writeUInt32BE(1500, 20);
    assert("readImageDimensions 要求完整 8 字节 PNG 魔数：伪造前 4 字节头返回 null", x.readImageDimensions(fakePng) === null);
  }
  {
    const sofOnlyNoEoi = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0x00]);
    const withEoi = Buffer.concat([sofOnlyNoEoi, Buffer.from([0xff, 0xd9])]);
    assert("isValidDiskThumb 要求 EOI(FF D9) 收尾：有 SOI/SOF 但无 EOI 判无效，补 EOI 后判有效",
      x.looksLikeJpeg(sofOnlyNoEoi) === true
      && x.isValidDiskThumb(sofOnlyNoEoi, 1280, 1000000) === false
      && x.isValidDiskThumb(withEoi, 1280, 1000000) === true);
  }
  // ── 第 7 轮查漏补缺（多模型 moa 审查）：VP8L 大 WebP 预检免全量解码短路、历史 v1 缓存/临时文件纳入清扫与 LRU、schema 正则动态化 ──
  {
    const vp8lHead = Buffer.alloc(32);
    vp8lHead.write("RIFF", 0, "ascii");
    vp8lHead.writeUInt32LE(120000, 4);
    vp8lHead.write("WEBP", 8, "ascii");
    vp8lHead.write("VP8L", 12, "ascii");
    const bigVp8l = Buffer.concat([vp8lHead, Buffer.alloc(120 * 1024, 7)]); // 解码 >48KB 头窗口 → 无短路即回落全量解析
    const vp8lUrl = "data:image/webp;base64," + bigVp8l.toString("base64");
    const pWebp = x.probeImageSkip({ mime: "image/webp", url: vp8lUrl }, 256 * 1024, 1280);
    const pWebpNl = x.probeImageSkip({ mime: "image/webp", url: vp8lUrl.slice(0, 40) + "\n" + vp8lUrl.slice(40) }, 256 * 1024, 1280);
    const pSrc = fs.readFileSync(path.join(ROOT, "plugin", "compaction-anchor.ts"), "utf8");
    const probeSlice = pSrc.slice(pSrc.indexOf("function probeImageSkip("), pSrc.indexOf("// ── PowerShell"));
    const webpIdx = probeSlice.indexOf('if (mime === "image/webp") return { skip: true, dim: null };');
    const headDecodeIdx = probeSlice.indexOf('Buffer.from(url.slice(b64Start, b64Start + headChars), "base64")');
    assert("VP8L 大 WebP（读不出尺寸、超头窗口；含非规范换行 base64）预检直接判 skip 不回落全量解码，且短路位于头解码之前",
      pWebp !== null && pWebp.skip === true && pWebp.dim === null && pWebpNl !== null && pWebpNl.skip === true
      && webpIdx > 0 && headDecodeIdx > webpIdx);
    const schemaIdx = pSrc.indexOf("${THUMB_CACHE_SCHEMA}_[A-Za-z0-9_-]+");
    assert("缓存名正则由 THUMB_CACHE_SCHEMA 动态构造（升级 schema 不漏扫新命名）", schemaIdx > 0);
  }
  {
    const legacyDir = path.join(tmpRoot, "legacy-sweep-cache");
    fs.mkdirSync(legacyDir, { recursive: true });
    const oldMs = Date.now() - 20 * 60 * 1000;
    const mkL = (name, mtimeMs) => { const p = path.join(legacyDir, name); fs.writeFileSync(p, "x"); fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs)); return p; };
    const h24 = (c) => c.repeat(24);
    const staleLegacyTmp = mkL(`${h24("a")}_e1280.jpg.12345.abcde.tmp`, oldMs);
    const freshLegacyTmp = mkL(`${h24("b")}_e1280.jpg.12345.fghij.tmp`, Date.now());
    const keptDstTmp = mkL("dst-legacy.tmp", oldMs); // 无所有权前缀的未知 .tmp：宁可不扫也绝不误删
    for (let i = 0; i < 85; i += 1) mkL(`${i.toString(16).padStart(2, "0").padEnd(24, "0")}_e1280.jpg`, oldMs - i * 1000);
    await x.sweepDiskCacheAsync(legacyDir, true);
    const leftV1 = fs.readdirSync(legacyDir).filter((n) => /^[0-9a-f]{24}_e1280\.jpg$/.test(n));
    assert(`历史 v1 缓存纳入 LRU 淘汰（85 → 50，实测剩 ${leftV1.length}）且历史 v1 超龄 .tmp 被清理、新 tmp 与未知前缀 dst-*.tmp 保留`,
      leftV1.length === 50 && !fs.existsSync(staleLegacyTmp) && fs.existsSync(freshLegacyTmp) && fs.existsSync(keptDstTmp));
  }
  // ── 第 8 轮查漏补缺（多模型 moa 审查）：像素积炸弹闸门（解压炸弹保护）──
  {
    const bombHdr = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bombHdr, 0);
    bombHdr.writeUInt32BE(13, 8); bombHdr.write("IHDR", 12, "ascii");
    bombHdr.writeUInt32BE(20000, 16); bombHdr.writeUInt32BE(20000, 20);
    bombHdr[24] = 8; bombHdr[25] = 2;
    const bombUrl = "data:image/png;base64," + bombHdr.toString("base64");
    const pBomb = x.probeImageSkip({ mime: "image/png", url: bombUrl }, 1024, 1280);
    let bombPsCalls = 0;
    const cBomb = await x.compressImageToThumb(bombHdr, 1280, { cacheDir, bypassMemoryCache: true, persistDisk: false, runPs: async () => { bombPsCalls += 1; return null; } });
    assert("像素积炸弹（400MP > 128MP 上限）免压跳过：probe 直接 skip、shouldCompressDims 拒绝、底层不 spawn PowerShell；108MP/48MP 内正常触发",
      pBomb !== null && pBomb.skip === true && pBomb.dim?.width === 20000 && pBomb.dim?.height === 20000
      && x.shouldCompressDims(500000, { width: 20000, height: 20000 }, 1024, 1280, "image/png") === false
      && x.shouldCompressDims(500000, { width: 12000, height: 9000 }, 1024, 1280, "image/png") === true
      && x.shouldCompressDims(500000, { width: 8000, height: 6000 }, 1024, 1280, "image/png") === true
      && cBomb === null && bombPsCalls === 0);
  }
  if (process.platform === "win32") {
    // 透明 PNG 填白像素级回归（建议②）：左半全透明（RGB 噪声、alpha=0）→ 白底；右半不透明红仍为红
    const mkRgbaPng = (w, h) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = 6;
      const stride = w * 4 + 1;
      const raw = Buffer.alloc(stride * h);
      let seed = 987654;
      for (let y = 0; y < h; y += 1) {
        const row = y * stride;
        for (let xi = 0; xi < w; xi += 1) {
          const o = row + 1 + xi * 4;
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const n = (seed >>> 24) & 0x3f;
          if (xi < w / 2) { raw[o] = n; raw[o + 1] = n; raw[o + 2] = n; raw[o + 3] = 0; }
          else { raw[o] = 220 + (n % 30); raw[o + 1] = 15 + (n % 20); raw[o + 2] = 15 + (n % 20); raw[o + 3] = 255; }
        }
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", zlib.deflateSync(raw)),
        pngChunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const tPng = mkRgbaPng(400, 200);
    const tRes = await x.compressImageToThumb(tPng, 400, { cacheDir, bypassMemoryCache: true, persistDisk: false });
    const tPath = path.join(tmpRoot, "alpha-white.jpg");
    if (tRes) fs.writeFileSync(tPath, tRes.thumbBuf);
    const alphaPs = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName System.Drawing",
      "$p = [Console]::In.ReadToEnd().Trim()",
      "$bmp = New-Object System.Drawing.Bitmap($p)",
      "try {",
      "  $c1 = $bmp.GetPixel([int]($bmp.Width*0.25), [int]($bmp.Height*0.5))",
      "  $c2 = $bmp.GetPixel([int]($bmp.Width*0.75), [int]($bmp.Height*0.5))",
      "  [Console]::Out.Write(\"$($c1.R),$($c1.G),$($c1.B);$($c2.R),$($c2.G),$($c2.B)\")",
      "} finally { $bmp.Dispose() }",
    ].join("\n");
    const alphaOut = tRes ? execFileSync(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(alphaPs, "utf16le").toString("base64")],
      { input: tPath, encoding: "utf8", windowsHide: true, timeout: 30000, stdio: ["pipe", "pipe", "pipe"] },
    ).trim() : "";
    const [lPix, rPix] = alphaOut.split(";").map((s) => s.split(",").map(Number));
    assert("透明 PNG 输出 JPEG 像素级填白：透明区(25%,50%)≈白(≥240)，不透明红区(75%,50%)保持红色",
      !!tRes && Array.isArray(lPix) && lPix.length === 3 && lPix.every((v) => v >= 240)
      && Array.isArray(rPix) && rPix[0] >= 180 && rPix[1] <= 90 && rPix[2] <= 90);

    // 原图变化自动重建（建议④）：同尺寸不同内容 → 键不同、两次都真实压缩、产物不同；改回原内容命中缓存复用
    {
      const envInv = { KILO_IMAGE_COMPRESS_MIN_BYTES: "32768", KILO_IMAGE_CACHE_DIR: path.join(tmpRoot, "inv-cache") };
      const aBuf = makePng(520, 400), bBuf = makeNoisyQuadrantPng(520, 400);
      const keyA = x.thumbCacheKey(aBuf, 1280), keyB = x.thumbCacheKey(bBuf, 1280);
      const attA = { type: "file", mime: "image/png", url: "data:image/png;base64," + aBuf.toString("base64"), id: "inv-a" };
      const attB = { type: "file", mime: "image/png", url: "data:image/png;base64," + bBuf.toString("base64"), id: "inv-b" };
      const c0 = x.imageGuardStats.compressed, m0 = x.imageGuardStats.memHits;
      await x.slimReadImageAttachments({ tool: "read" }, { output: "a", attachments: [attA] }, envInv);
      await x.slimReadImageAttachments({ tool: "read" }, { output: "b", attachments: [attB] }, envInv);
      assert("原图内容变化自动重建缓存：同尺寸不同内容缓存键不同、两次都真实压缩且产物不同",
        keyA !== keyB && x.imageGuardStats.compressed === c0 + 2
        && attA.url.startsWith("data:image/jpeg;base64,") && attB.url.startsWith("data:image/jpeg;base64,") && attA.url !== attB.url);
      const cachedUrlA = attA.url;
      const attA2 = { type: "file", mime: "image/png", url: "data:image/png;base64," + aBuf.toString("base64"), id: "inv-a2" };
      await x.slimReadImageAttachments({ tool: "read" }, { output: "a2", attachments: [attA2] }, envInv);
      assert("内容改回原图后再次 read 命中既有缓存直接复用（不重压，url 与首次一致）",
        x.imageGuardStats.compressed === c0 + 2 && x.imageGuardStats.memHits === m0 + 1 && attA2.url === cachedUrlA);
    }
  }
} catch (e) {
  assert(`测试执行抛异常：${e?.stack ?? e}`, false);
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed ? `，${failed} 失败` : ""}`);
process.exit(process.exitCode ?? 0);
