import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AppError, isPublicHttpUrl, sanitizeFilename } from "./utils.js";
import { isWatermarkedVideoUrl, MOBILE_USER_AGENT } from "./douyin.js";

const DOWNLOAD_HEADERS = {
  "user-agent": MOBILE_USER_AGENT,
  accept: "*/*",
  "accept-language": "zh-CN,zh;q=0.9",
  "accept-encoding": "identity",
  referer: "https://www.douyin.com/"
};

const IMAGE_EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif"
};

async function pathIsAvailable(filePath) {
  try {
    await fsp.access(filePath);
    return false;
  } catch (error) {
    return error.code === "ENOENT";
  }
}

function publicJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    phase: job.phase,
    percent: Number(job.percent.toFixed(1)),
    bytes: job.bytes,
    total: job.total,
    completedCount: job.completedCount,
    totalCount: job.totalCount,
    speed: Math.round(job.speed),
    etaSeconds: Number.isFinite(job.etaSeconds) ? Math.round(job.etaSeconds) : null,
    filename: job.filePath ? path.basename(job.filePath) : "",
    filePath: job.status === "done" ? job.filePath : "",
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function contentTypeIsVideo(response, url) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.startsWith("text/") || contentType.includes("json") || contentType.includes("html")) {
    return false;
  }
  return (
    contentType.startsWith("video/") ||
    contentType === "application/octet-stream" ||
    contentType === "binary/octet-stream" ||
    /\.mp4(?:$|\?)/i.test(url) ||
    response.status === 206
  );
}

function imageExtension(response, url) {
  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (IMAGE_EXTENSIONS[contentType]) return IMAGE_EXTENSIONS[contentType];
  const pathname = new URL(url).pathname.toLowerCase();
  const extension = pathname.match(/\.(jpe?g|png|webp|gif|avif)$/)?.[1];
  if (extension === "jpeg") return "jpg";
  return extension || "jpg";
}

function contentTypeIsImage(response, url) {
  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType.startsWith("image/")) return true;
  return (
    ["application/octet-stream", "binary/octet-stream"].includes(contentType) &&
    /\.(?:jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(url)
  );
}

function friendlyDownloadError(error, kind) {
  if (error instanceof AppError) return error.message;
  if (error?.name === "TimeoutError") return "下载连接超时，请稍后重试";
  return kind === "images"
    ? "原图下载失败，图片地址可能已过期，请重新解析"
    : "下载失败，视频地址可能已过期，请重新解析";
}

export class DownloadManager {
  constructor({ downloadDirectory, onFinished }) {
    this.downloadDirectory = downloadDirectory;
    this.onFinished = onFinished;
    this.jobs = new Map();
    this.reservedPaths = new Set();
  }

  async reservePath(candidate) {
    if (this.reservedPaths.has(candidate)) return false;
    // Reserve before awaiting the filesystem so concurrent jobs cannot choose
    // the same output name while they are both starting.
    this.reservedPaths.add(candidate);
    if (await pathIsAvailable(candidate)) return true;
    this.reservedPaths.delete(candidate);
    return false;
  }

  async reserveOutputPath(directory, baseName) {
    for (let counter = 1; counter < 10000; counter += 1) {
      const suffix = counter === 1 ? "" : ` (${counter})`;
      const candidate = path.join(directory, `${baseName}${suffix}.mp4`);
      if (await this.reservePath(candidate)) return candidate;
    }
    throw new AppError("保存目录中同名文件过多，请先整理下载文件", "TOO_MANY_FILES", 409);
  }

  async reserveImageDirectory(directory, baseName) {
    for (let counter = 1; counter < 10000; counter += 1) {
      const suffix = counter === 1 ? "" : ` (${counter})`;
      const candidate = path.join(directory, `${baseName}${suffix}`);
      try {
        await fsp.mkdir(candidate);
        return candidate;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    throw new AppError("保存目录中同名图文过多，请先整理下载文件", "TOO_MANY_FILES", 409);
  }

  create(resolution) {
    this.pruneOldJobs();
    const id = randomUUID();
    const kind = resolution.kind === "images" ? "images" : "video";
    const job = {
      id,
      kind,
      status: "queued",
      phase: "准备下载",
      percent: 0,
      bytes: 0,
      total: resolution.size || 0,
      completedCount: 0,
      totalCount: kind === "images" ? resolution.sources.length : 1,
      speed: 0,
      etaSeconds: null,
      filePath: "",
      error: "",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: 0,
      controller: new AbortController(),
      resolution
    };
    this.jobs.set(id, job);
    void this.run(job);
    return publicJob(job);
  }

  get(id) {
    const job = this.jobs.get(id);
    return job ? publicJob(job) : null;
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (["done", "error", "cancelled"].includes(job.status)) return publicJob(job);
    job.controller.abort();
    job.status = "cancelled";
    job.phase = "已取消";
    job.updatedAt = new Date().toISOString();
    return publicJob(job);
  }

  pruneOldJobs() {
    if (this.jobs.size < 80) return;
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, job] of this.jobs) {
      if (["done", "error", "cancelled"].includes(job.status) && Date.parse(job.updatedAt) < cutoff) {
        this.jobs.delete(id);
      }
    }
  }

  update(job, values) {
    Object.assign(job, values, { updatedAt: new Date().toISOString() });
  }

  async run(job) {
    if (job.kind === "images") await this.runImages(job);
    else await this.runVideo(job);
  }

  async writeResponseBody(job, response, partPath, onChunk) {
    const output = fs.createWriteStream(partPath, { flags: "w" });
    const onOutputError = () => {};
    output.on("error", onOutputError);
    output.once("close", () => output.off("error", onOutputError));
    const abortHandler = () => output.destroy();
    job.controller.signal.addEventListener("abort", abortHandler, { once: true });

    try {
      for await (const chunk of response.body) {
        if (job.controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const buffer = Buffer.from(chunk);
        await new Promise((resolve, reject) => {
          output.write(buffer, (error) => (error ? reject(error) : resolve()));
        });
        job.bytes += buffer.length;
        onChunk(buffer.length);
      }
      await new Promise((resolve, reject) => {
        output.end((error) => (error ? reject(error) : resolve()));
      });
    } finally {
      job.controller.signal.removeEventListener("abort", abortHandler);
      if (!output.closed) output.destroy();
    }
  }

  updateTransferStats(job, minimumPercent = 0) {
    const elapsedSeconds = Math.max((Date.now() - job.startedAt) / 1000, 0.05);
    job.speed = job.bytes / elapsedSeconds;
    job.percent = job.total
      ? Math.min(Math.max((job.bytes / job.total) * 100, minimumPercent), 99.9)
      : minimumPercent;
    job.etaSeconds =
      job.total && job.speed ? Math.max((job.total - job.bytes) / job.speed, 0) : null;
  }

  async runVideo(job) {
    const { resolution } = job;
    let partPath = "";
    try {
      await fsp.mkdir(this.downloadDirectory, { recursive: true });
      const baseName = sanitizeFilename(resolution.title, "抖音视频");
      job.filePath = await this.reserveOutputPath(this.downloadDirectory, baseName);
      partPath = `${job.filePath}.${job.id.slice(0, 8)}.part`;
      this.update(job, { status: "resolving", phase: "正在连接原视频服务器" });

      let lastError = null;
      for (const source of resolution.sources) {
        if (job.controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        for (const candidateUrl of [source.downloadUrl, source.originalUrl].filter(Boolean)) {
          if (!isPublicHttpUrl(candidateUrl)) continue;
          try {
            await this.downloadVideoSource(job, candidateUrl, partPath);
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            job.bytes = 0;
            job.percent = 0;
            job.speed = 0;
            await fsp.rm(partPath, { force: true }).catch(() => {});
            if (job.controller.signal.aborted) throw error;
          }
        }
        if (!lastError) break;
      }

      if (lastError) throw lastError;
      const stats = await fsp.stat(partPath);
      if (stats.size < 1024) throw new AppError("下载到的文件无效，请重试", "INVALID_FILE", 502);
      await fsp.rename(partPath, job.filePath);
      job.total = stats.size;
      job.bytes = stats.size;
      job.percent = 100;
      job.completedCount = 1;
      this.update(job, { status: "done", phase: "下载完成", etaSeconds: 0 });
      await this.onFinished?.({
        id: job.id,
        kind: "video",
        title: resolution.title,
        author: resolution.author,
        filename: path.basename(job.filePath),
        filePath: job.filePath,
        size: stats.size,
        count: 1,
        completedAt: new Date().toISOString()
      });
    } catch (error) {
      await fsp.rm(partPath, { force: true }).catch(() => {});
      this.finishWithError(job, error);
    } finally {
      if (job.filePath) this.reservedPaths.delete(job.filePath);
    }
  }

  async downloadVideoSource(job, url, partPath) {
    this.update(job, { status: "downloading", phase: "正在下载原视频", error: "" });
    const response = await fetch(url, {
      headers: DOWNLOAD_HEADERS,
      redirect: "follow",
      signal: job.controller.signal
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new AppError("视频服务器拒绝下载请求", "DOWNLOAD_REJECTED", 502);
    }
    if (isWatermarkedVideoUrl(response.url || url)) {
      await response.body.cancel().catch(() => {});
      throw new AppError("视频源带有水印标记", "ORIGINAL_SOURCE_UNAVAILABLE", 422);
    }
    if (!contentTypeIsVideo(response, response.url)) {
      await response.body?.cancel().catch(() => {});
      throw new AppError("视频服务器返回了无效内容", "INVALID_MEDIA_RESPONSE", 502);
    }
    const responseLength = Number(response.headers.get("content-length") || 0);
    if (responseLength > 1) job.total = responseLength;
    job.startedAt = Date.now();
    await this.writeResponseBody(job, response, partPath, () => this.updateTransferStats(job));
  }

  async runImages(job) {
    const { resolution } = job;
    let albumDirectory = "";
    try {
      await fsp.mkdir(this.downloadDirectory, { recursive: true });
      const baseName = sanitizeFilename(resolution.title, "抖音图文");
      albumDirectory = await this.reserveImageDirectory(this.downloadDirectory, baseName);
      job.filePath = albumDirectory;
      job.totalCount = resolution.sources.length;
      job.startedAt = Date.now();
      this.update(job, { status: "downloading", phase: `准备下载 ${job.totalCount} 张原图` });

      for (let index = 0; index < resolution.sources.length; index += 1) {
        if (job.controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        const source = resolution.sources[index];
        const number = String(index + 1).padStart(String(job.totalCount).length, "0");
        const partPath = path.join(albumDirectory, `.${number}.${job.id.slice(0, 8)}.part`);
        let extension = "";
        let lastError = null;

        this.update(job, {
          phase: `正在下载第 ${index + 1} / ${job.totalCount} 张原图`,
          error: ""
        });
        for (const candidateUrl of [source.downloadUrl, source.originalUrl].filter(Boolean)) {
          if (!isPublicHttpUrl(candidateUrl)) continue;
          const bytesBeforeCandidate = job.bytes;
          try {
            extension = await this.downloadImageSource(job, candidateUrl, partPath);
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            job.bytes = bytesBeforeCandidate;
            await fsp.rm(partPath, { force: true }).catch(() => {});
            if (job.controller.signal.aborted) throw error;
          }
        }
        if (lastError || !extension) throw lastError || new Error("图片下载失败");

        const finalPath = path.join(albumDirectory, `${number}.${extension}`);
        await fsp.rename(partPath, finalPath);
        job.completedCount = index + 1;
        job.percent = Math.min((job.completedCount / job.totalCount) * 100, 99.9);
      }

      const captionText = [
        resolution.title || "",
        resolution.author ? `作者：@${resolution.author.replace(/^@/, "")}` : "",
        resolution.awemeId ? `作品 ID：${resolution.awemeId}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");
      await fsp.writeFile(path.join(albumDirectory, "文案.txt"), `${captionText}\n`, "utf8");
      job.percent = 100;
      job.etaSeconds = 0;
      this.update(job, { status: "done", phase: `已保存 ${job.totalCount} 张原图`, speed: 0 });
      await this.onFinished?.({
        id: job.id,
        kind: "images",
        title: resolution.title,
        author: resolution.author,
        filename: path.basename(albumDirectory),
        filePath: albumDirectory,
        size: job.bytes,
        count: job.totalCount,
        completedAt: new Date().toISOString()
      });
    } catch (error) {
      if (albumDirectory) await fsp.rm(albumDirectory, { recursive: true, force: true }).catch(() => {});
      this.finishWithError(job, error);
    }
  }

  async downloadImageSource(job, url, partPath) {
    const response = await fetch(url, {
      headers: DOWNLOAD_HEADERS,
      redirect: "follow",
      signal: job.controller.signal
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new AppError("图片服务器拒绝下载请求", "DOWNLOAD_REJECTED", 502);
    }
    if (!contentTypeIsImage(response, response.url)) {
      await response.body?.cancel().catch(() => {});
      throw new AppError("图片服务器返回了无效内容", "INVALID_IMAGE_RESPONSE", 502);
    }
    await this.writeResponseBody(job, response, partPath, () =>
      this.updateTransferStats(job, (job.completedCount / job.totalCount) * 100)
    );
    return imageExtension(response, response.url);
  }

  finishWithError(job, error) {
    if (job.controller.signal.aborted || error?.name === "AbortError") {
      this.update(job, { status: "cancelled", phase: "已取消", error: "", speed: 0 });
      return;
    }
    this.update(job, {
      status: "error",
      phase: job.kind === "images" ? "原图下载失败" : "下载失败",
      error: friendlyDownloadError(error, job.kind),
      speed: 0
    });
  }
}
