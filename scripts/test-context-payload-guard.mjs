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

    // fail-open 到钩子层：构造 let runPs 抛错无效（无法从外部注入），但验证损坏 data URI 不抛错且不改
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
} catch (e) {
  assert(`测试执行抛异常：${e?.stack ?? e}`, false);
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed ? `，${failed} 失败` : ""}`);
process.exit(process.exitCode ?? 0);
