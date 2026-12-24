import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveDouyinShare, fetchThumbnail } from "./douyin.js";
import { DownloadManager } from "./downloader.js";
import { HistoryStore } from "./history.js";
import { AppError } from "./utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIRECTORY = path.join(APP_ROOT, "public");
const DATA_DIRECTORY = path.join(APP_ROOT, "data");
const DOWNLOAD_DIRECTORY = process.env.DOUYIN_SAVER_DIR
  ? path.resolve(process.env.DOUYIN_SAVER_DIR)
  : path.join(os.homedir(), "Downloads", "DouyinSaver");
const PREFERRED_PORT = Number(process.env.PORT || 17321);
const APP_VERSION = "1.4.0";
const RESOLUTION_TTL_MS = 8 * 60 * 1000;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

const history = new HistoryStore(path.join(DATA_DIRECTORY, "history.json"));
const downloads = new DownloadManager({
  downloadDirectory: DOWNLOAD_DIRECTORY,
  onFinished: (record) => history.add(record)
});
const resolutions = new Map();

function securityHeaders(contentType = "") {
  const headers = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()"
  };
  if (contentType.startsWith("text/html")) {
    headers["content-security-policy"] =
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  }
  return headers;
}

function sendJson(response, status, data) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    ...securityHeaders("application/json"),
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) {
      throw new AppError("请求内容过大", "BODY_TOO_LARGE", 413);
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError("请求格式无效", "INVALID_JSON", 400);
  }
}

function cleanupResolutions() {
  const expiration = Date.now() - RESOLUTION_TTL_MS;
  for (const [token, entry] of resolutions) {
    if (entry.createdAtMs < expiration) resolutions.delete(token);
  }
}

function publicResolution(token, resolution) {
  return {
    token,
    kind: resolution.kind || "video",
    title: resolution.title,
    author: resolution.author,
    durationMs: resolution.durationMs,
    width: resolution.width,
    height: resolution.height,
    size: resolution.size,
    imageCount: resolution.kind === "images" ? resolution.imageCount || resolution.sources.length : 0,
    hasCover: Boolean(resolution.coverUrl),
    awemeId: resolution.awemeId,
    expiresAt: new Date(Date.parse(resolution.resolvedAt) + RESOLUTION_TTL_MS).toISOString()
  };
}

async function serveStatic(response, pathname) {
  const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
  const requestedPath = path.resolve(PUBLIC_DIRECTORY, relativePath);
  if (!requestedPath.startsWith(`${PUBLIC_DIRECTORY}${path.sep}`) && requestedPath !== PUBLIC_DIRECTORY) {
    sendJson(response, 404, { error: "页面不存在" });
    return;
  }

  try {
    const stat = await fsp.stat(requestedPath);
    if (!stat.isFile()) throw new Error("Not a file");
    const contentType = mimeTypes[path.extname(requestedPath).toLowerCase()] || "application/octet-stream";
    response.writeHead(200, {
      ...securityHeaders(contentType),
      "content-type": contentType,
      "content-length": stat.size,
      "cache-control": "no-cache"
    });
    fs.createReadStream(requestedPath).pipe(response);
  } catch {
    sendJson(response, 404, { error: "页面不存在" });
  }
}

function openDownloadFolder() {
  fs.mkdir(DOWNLOAD_DIRECTORY, { recursive: true }, () => {
    if (process.platform === "win32") {
      spawn("explorer.exe", [DOWNLOAD_DIRECTORY], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [DOWNLOAD_DIRECTORY], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [DOWNLOAD_DIRECTORY], { detached: true, stdio: "ignore" }).unref();
    }
  });
}

async function revealDownloadFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new AppError("没有指定要定位的原片文件", "FILE_PATH_REQUIRED", 400);
  }

  const downloadRoot = path.resolve(DOWNLOAD_DIRECTORY);
  const resolvedFile = path.resolve(filePath);
  const relativePath = path.relative(downloadRoot, resolvedFile);
  if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new AppError("只能定位下载目录中的原片文件", "INVALID_FILE_PATH", 403);
  }

  let isDirectory = false;
  try {
    const stat = await fsp.stat(resolvedFile);
    isDirectory = stat.isDirectory();
    if (!stat.isFile() && !isDirectory) throw new Error("Not a regular file");
  } catch {
    throw new AppError("原片文件已被移动或删除", "FILE_NOT_FOUND", 404);
  }

  if (process.platform === "win32") {
    const explorerArgs = isDirectory ? [resolvedFile] : ["/select,", resolvedFile];
    spawn("explorer.exe", explorerArgs, {
      detached: true,
      stdio: "ignore"
    }).unref();
  } else if (process.platform === "darwin") {
    const openArgs = isDirectory ? [resolvedFile] : ["-R", resolvedFile];
    spawn("open", openArgs, { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [path.dirname(resolvedFile)], { detached: true, stdio: "ignore" }).unref();
  }
}

async function handleApi(request, response, url) {
  const { pathname } = url;

  if (request.method === "GET" && pathname === "/api/health") {
    sendJson(response, 200, { ok: true, version: APP_VERSION });
    return;
  }

  if (request.method === "GET" && pathname === "/api/info") {
    sendJson(response, 200, { version: APP_VERSION, downloadDirectory: DOWNLOAD_DIRECTORY });
    return;
  }

  if (request.method === "GET" && pathname === "/api/history") {
    sendJson(response, 200, { items: history.list() });
    return;
  }

  if (request.method === "POST" && pathname === "/api/inspect") {
    const body = await readJson(request);
    cleanupResolutions();
    const resolution = await resolveDouyinShare(body.text);
    const token = randomUUID();
    resolutions.set(token, { resolution, createdAtMs: Date.now() });
    sendJson(response, 200, publicResolution(token, resolution));
    return;
  }

  if (request.method === "POST" && pathname === "/api/download") {
    const body = await readJson(request);
    cleanupResolutions();
    const entry = resolutions.get(body.token);
    if (!entry?.resolution) {
      throw new AppError("解析结果已过期，请重新解析视频", "RESOLUTION_EXPIRED", 410);
    }
    const resolution = entry.resolution;
    entry.resolution = null;
    const job = downloads.create(resolution);
    sendJson(response, 202, { job });
    return;
  }

  const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)$/i);
  if (request.method === "GET" && jobMatch) {
    const job = downloads.get(jobMatch[1]);
    if (!job) throw new AppError("下载任务不存在", "JOB_NOT_FOUND", 404);
    sendJson(response, 200, { job });
    return;
  }

  const fileMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/file$/i);
  if (request.method === "GET" && fileMatch) {
    const job = downloads.get(fileMatch[1]);
    if (!job?.filePath || job.kind === "images") throw new AppError("下载文件不存在", "FILE_NOT_FOUND", 404);
    const stat = await fsp.stat(job.filePath);
    response.writeHead(200, { ...securityHeaders("application/octet-stream"), "content-type": "application/octet-stream", "content-length": stat.size, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(job.filePath))}` });
    fs.createReadStream(job.filePath).pipe(response);
    return;
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/cancel$/i);
  if (request.method === "POST" && cancelMatch) {
    const job = downloads.cancel(cancelMatch[1]);
    if (!job) throw new AppError("下载任务不存在", "JOB_NOT_FOUND", 404);
    sendJson(response, 200, { job });
    return;
  }

  const coverMatch = pathname.match(/^\/api\/thumbnail\/([a-f0-9-]+)$/i);
  if (request.method === "GET" && coverMatch) {
    cleanupResolutions();
    const entry = resolutions.get(coverMatch[1]);
    if (!entry?.resolution?.coverUrl) {
      throw new AppError("封面不存在", "COVER_NOT_FOUND", 404);
    }
    const upstream = await fetchThumbnail(entry.resolution.coverUrl);
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    response.writeHead(200, {
      ...securityHeaders(contentType),
      "content-type": contentType,
      "cache-control": "private, max-age=300"
    });
    const imageStream = Readable.fromWeb(upstream.body);
    imageStream.on("error", () => response.destroy());
    response.on("close", () => imageStream.destroy());
    imageStream.pipe(response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/open-folder") {
    openDownloadFolder();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && pathname === "/api/reveal") {
    const body = await readJson(request);
    await revealDownloadFile(body.filePath);
    sendJson(response, 200, { ok: true });
    return;
  }

  throw new AppError("接口不存在", "NOT_FOUND", 404);
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url);
    } else if (request.method === "GET") {
      await serveStatic(response, decodeURIComponent(url.pathname));
    } else {
      sendJson(response, 405, { error: "请求方法不支持" });
    }
  } catch (error) {
    if (!(error instanceof AppError)) console.error(error);
    const status = error instanceof AppError ? error.statusCode : 500;
    const message = error instanceof AppError ? error.message : "服务暂时出错，请稍后重试";
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    if (!response.headersSent) sendJson(response, status, { error: message, code });
    else response.destroy();
  }
});

async function listenOnAvailablePort() {
  for (let offset = 0; offset < 20; offset += 1) {
    const port = PREFERRED_PORT + offset;
    const available = await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off("listening", onListening);
        if (error.code === "EADDRINUSE") resolve(false);
        else reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "0.0.0.0");
    });
    if (available) return port;
  }
  throw new Error("本地端口已被占用，无法启动服务");
}

function openBrowser(url) {
  const options = { detached: true, stdio: "ignore", windowsHide: true };
  if (process.platform === "win32") {
    spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], options).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], options).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

await history.load();
const port = await listenOnAvailablePort();
const appUrl = `http://127.0.0.1:${port}`;
console.log(`抖音原视频下载器已启动：${appUrl}`);
console.log(`保存目录：${DOWNLOAD_DIRECTORY}`);
if (process.argv.includes("--open")) openBrowser(appUrl);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
