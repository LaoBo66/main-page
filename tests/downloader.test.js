import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DownloadManager } from "../src/downloader.js";

async function waitForTerminal(manager, id) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = manager.get(id);
    if (["done", "error", "cancelled"].includes(job?.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("下载任务在测试时间内没有结束");
}

function videoResponse(bytes = 4096, options = {}) {
  const chunkSize = options.chunkSize || 512;
  let offset = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const chunk = bytes.subarray(offset, offset + chunkSize);
      offset += chunk.length;
      controller.enqueue(chunk);
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "video/mp4",
      "content-length": String(bytes.length)
    }
  });
}

test("流式下载视频、写入历史并避开同名文件", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-saver-test-"));
  const payload = Buffer.alloc(8192, 7);
  const history = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => videoResponse(payload);

  try {
    const manager = new DownloadManager({
      downloadDirectory: directory,
      onFinished: (record) => history.push(record)
    });
    const resolution = {
      title: "同一个标题",
      author: "作者",
      size: payload.length,
      sources: [
        {
          originalUrl: "https://aweme.snssdk.com/play",
          downloadUrl: "https://cdn.example.com/video.mp4"
        }
      ]
    };

    const first = manager.create(resolution);
    const firstDone = await waitForTerminal(manager, first.id);
    assert.equal(firstDone.status, "done");
    assert.equal(firstDone.bytes, payload.length);
    assert.equal(firstDone.filename, "同一个标题.mp4");

    const second = manager.create(resolution);
    const secondDone = await waitForTerminal(manager, second.id);
    assert.equal(secondDone.status, "done");
    assert.equal(secondDone.filename, "同一个标题 (2).mp4");
    assert.equal(history.length, 2);
    assert.equal((await fs.readFile(firstDone.filePath)).length, payload.length);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("首选下载地址失败后自动切换备用地址", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-saver-test-"));
  const payload = Buffer.alloc(3072, 3);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (String(url).includes("broken")) {
      return new Response(JSON.stringify({ error: "expired" }), {
        status: 403,
        headers: { "content-type": "application/json" }
      });
    }
    return videoResponse(payload);
  };

  try {
    const manager = new DownloadManager({ downloadDirectory: directory });
    const job = manager.create({
      title: "备用地址测试",
      size: payload.length,
      sources: [
        {
          originalUrl: "https://aweme.snssdk.com/broken",
          downloadUrl: "https://cdn.example.com/broken"
        },
        {
          originalUrl: "https://aweme.snssdk.com/working",
          downloadUrl: "https://cdn.example.com/working.mp4"
        }
      ]
    });
    const finished = await waitForTerminal(manager, job.id);
    assert.equal(finished.status, "done");
    assert.ok(calls >= 2);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("同时开始的同名下载会预留不同文件名", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-saver-test-"));
  const payload = Buffer.alloc(4096, 9);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => videoResponse(payload);

  try {
    const manager = new DownloadManager({ downloadDirectory: directory });
    const resolution = {
      title: "并发标题",
      size: payload.length,
      sources: [
        {
          originalUrl: "https://aweme.snssdk.com/play",
          downloadUrl: "https://cdn.example.com/video.mp4"
        }
      ]
    };
    const jobs = Array.from({ length: 4 }, () => manager.create(resolution));
    const finished = await Promise.all(jobs.map((job) => waitForTerminal(manager, job.id)));
    assert.ok(finished.every((job) => job.status === "done"));
    assert.equal(new Set(finished.map((job) => job.filename)).size, 4);
    assert.deepEqual(
      finished.map((job) => job.filename).sort(),
      ["并发标题 (2).mp4", "并发标题 (3).mp4", "并发标题 (4).mp4", "并发标题.mp4"].sort()
    );
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("取消下载后会清理临时文件", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-saver-test-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    let timer;
    let closed = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(2048, 1));
        timer = setInterval(() => {
          if (!closed) controller.enqueue(Buffer.alloc(2048, 1));
        }, 15);
        options.signal.addEventListener(
          "abort",
          () => {
            closed = true;
            clearInterval(timer);
            controller.error(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      },
      cancel() {
        closed = true;
        clearInterval(timer);
      }
    });
    return new Response(stream, {
      headers: { "content-type": "video/mp4", "content-length": "10000000" }
    });
  };

  try {
    const manager = new DownloadManager({ downloadDirectory: directory });
    const created = manager.create({
      title: "取消测试",
      size: 10000000,
      sources: [
        {
          originalUrl: "https://aweme.snssdk.com/play",
          downloadUrl: "https://cdn.example.com/video.mp4"
        }
      ]
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !manager.get(created.id).bytes) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    manager.cancel(created.id);
    const finished = await waitForTerminal(manager, created.id);
    assert.equal(finished.status, "cancelled");
    const cleanupDeadline = Date.now() + 1000;
    let remainingFiles = await fs.readdir(directory);
    while (remainingFiles.length && Date.now() < cleanupDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      remainingFiles = await fs.readdir(directory);
    }
    assert.deepEqual(remainingFiles, []);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("图文按顺序保存图片和文案，同名作品使用独立目录", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-album-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const images = [Buffer.from("first"), Buffer.from("second")];
  t.mock.method(globalThis, "fetch", async (url) => {
    const index = url.endsWith("1.png") ? 0 : 1;
    return new Response(images[index], { headers: { "content-type": "image/png" } });
  });
  const manager = new DownloadManager({ downloadDirectory: directory });
  const resolution = {
    kind: "images",
    title: "图文测试",
    author: "测试作者",
    sources: [1, 2].map((number) => ({ downloadUrl: `https://cdn.example.com/${number}.png` }))
  };
  const jobs = await Promise.all(
    [manager.create(resolution), manager.create(resolution)].map(({ id }) =>
      waitForTerminal(manager, id)
    )
  );
  assert.equal(new Set(jobs.map((job) => job.filePath)).size, 2);
  for (const job of jobs) {
    assert.equal(job.status, "done");
    for (const [index, image] of images.entries()) {
      assert.deepEqual(await fs.readFile(path.join(job.filePath, `${index + 1}.png`)), image);
    }
    assert.match(await fs.readFile(path.join(job.filePath, "文案.txt"), "utf8"), /图文测试[\s\S]*测试作者/);
  }
});

test("视频最终地址带有水印标记时拒绝保存", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "douyin-video-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => {
    const response = videoResponse(Buffer.alloc(4096));
    Object.defineProperty(response, "url", { value: "https://cdn.example.com/playwm/video.mp4" });
    return response;
  });
  const manager = new DownloadManager({ downloadDirectory: directory });
  const { id } = manager.create({
    title: "水印测试",
    sources: [{ downloadUrl: "https://cdn.example.com/video.mp4" }]
  });
  assert.equal((await waitForTerminal(manager, id)).status, "error");
  assert.deepEqual(await fs.readdir(directory), []);
});
