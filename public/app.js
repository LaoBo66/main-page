const elements = {
  shareInput: document.querySelector("#shareInput"),
  inputWrap: document.querySelector("#inputWrap"),
  clearInput: document.querySelector("#clearInput"),
  charCount: document.querySelector("#charCount"),
  readClipboard: document.querySelector("#readClipboard"),
  inspectButton: document.querySelector("#inspectButton"),
  errorBox: document.querySelector("#errorBox"),
  errorMessage: document.querySelector("#errorMessage"),
  dismissError: document.querySelector("#dismissError"),
  previewPane: document.querySelector("#previewPane"),
  emptyPreview: document.querySelector("#emptyPreview"),
  loadingPreview: document.querySelector("#loadingPreview"),
  loadingTitle: document.querySelector("#loadingTitle"),
  resultPreview: document.querySelector("#resultPreview"),
  coverImage: document.querySelector("#coverImage"),
  coverFallback: document.querySelector("#coverFallback"),
  qualityBadge: document.querySelector("#qualityBadge"),
  videoTitle: document.querySelector("#videoTitle"),
  authorLine: document.querySelector("#authorLine"),
  resolutionFactLabel: document.querySelector("#resolutionFactLabel"),
  durationFactLabel: document.querySelector("#durationFactLabel"),
  resolutionFact: document.querySelector("#resolutionFact"),
  durationFact: document.querySelector("#durationFact"),
  sizeFact: document.querySelector("#sizeFact"),
  downloadControls: document.querySelector("#downloadControls"),
  downloadButton: document.querySelector("#downloadButton"),
  downloadButtonTitle: document.querySelector("#downloadButtonTitle"),
  downloadButtonSubtitle: document.querySelector("#downloadButtonSubtitle"),
  progressPanel: document.querySelector("#progressPanel"),
  progressTitle: document.querySelector("#progressTitle"),
  progressPercent: document.querySelector("#progressPercent"),
  progressTrack: document.querySelector("#progressTrack"),
  progressBar: document.querySelector("#progressBar"),
  progressBytes: document.querySelector("#progressBytes"),
  progressSpeed: document.querySelector("#progressSpeed"),
  savingPath: document.querySelector("#savingPath"),
  cancelDownload: document.querySelector("#cancelDownload"),
  successPanel: document.querySelector("#successPanel"),
  savedFilename: document.querySelector("#savedFilename"),
  savedMeta: document.querySelector("#savedMeta"),
  openFolderResult: document.querySelector("#openFolderResult"),
  downloadAnother: document.querySelector("#downloadAnother"),
  failedPanel: document.querySelector("#failedPanel"),
  failedTitle: document.querySelector("#failedTitle"),
  failedMessage: document.querySelector("#failedMessage"),
  retryInspect: document.querySelector("#retryInspect"),
  historyList: document.querySelector("#historyList"),
  historyCount: document.querySelector("#historyCount"),
  openFolderTop: document.querySelector("#openFolderTop"),
  toast: document.querySelector("#toast")
};

const state = {
  resolution: null,
  job: null,
  pollingTimer: null,
  inspecting: false,
  loadingTimers: [],
  info: null
};
const isMobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

function showToast(message, duration = 2300) {
  elements.toast.textContent = message;
  elements.toast.classList.add("show");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => elements.toast.classList.remove("show"), duration);
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "大小待确认";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const amount = value / 1024 ** index;
  return `${amount.toFixed(index === 0 || amount >= 100 ? 0 : 1)} ${units[index]}`;
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(Math.round(Number(milliseconds || 0) / 1000), 0);
  if (!totalSeconds) return "—";
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function formatSpeed(bytesPerSecond) {
  if (!bytesPerSecond) return "";
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...options.headers
      }
    });
  } catch {
    const error = new Error("无法连接本地服务，请重新双击“启动抖音原视频下载器.cmd”后再试");
    error.code = "LOCAL_SERVICE_UNAVAILABLE";
    throw error;
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    // A network intermediary can return a non-JSON error page.
  }
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

function syncInputState() {
  const value = elements.shareInput.value;
  elements.charCount.textContent = `${value.length} 字`;
  elements.clearInput.hidden = !value;
  elements.inputWrap.classList.toggle("has-value", Boolean(value.trim()));
}

function clearError() {
  elements.errorBox.hidden = true;
  elements.errorMessage.textContent = "";
}

function showError(message) {
  elements.errorMessage.textContent = message;
  elements.errorBox.hidden = false;
}

function stopLoadingSequence() {
  for (const timer of state.loadingTimers) window.clearTimeout(timer);
  state.loadingTimers = [];
}

function setPreviewState(name) {
  elements.previewPane.dataset.state = name;
  elements.emptyPreview.hidden = name !== "empty";
  elements.loadingPreview.hidden = name !== "loading";
  elements.resultPreview.hidden = !["result", "downloading", "done", "failed"].includes(name);
}

function setInspectBusy(isBusy) {
  state.inspecting = isBusy;
  elements.inspectButton.disabled = isBusy;
  elements.inspectButton.classList.toggle("is-loading", isBusy);
  elements.inspectButton.querySelector(".button-label").textContent = isBusy ? "正在解析" : "解析视频";
  elements.readClipboard.disabled = isBusy;
}

function startLoadingSequence() {
  stopLoadingSequence();
  const titles = ["正在读取分享链接", "正在定位作品信息", "正在探测原画地址"];
  elements.loadingTitle.textContent = titles[0];
  titles.slice(1).forEach((title, index) => {
    state.loadingTimers.push(
      window.setTimeout(() => {
        elements.loadingTitle.textContent = title;
      }, (index + 1) * 1900)
    );
  });
}

function renderResolution(data) {
  state.resolution = data;
  const isImages = data.kind === "images";
  elements.videoTitle.textContent = data.title || (isImages ? "抖音图文" : "抖音视频");
  elements.authorLine.textContent = data.author ? `@${data.author.replace(/^@/, "")}` : "作者信息未公开";
  elements.resolutionFactLabel.textContent = isImages ? "图片数量" : "画面";
  elements.resolutionFact.textContent = isImages
    ? `${data.imageCount} 张`
    : data.width && data.height
      ? `${data.width} × ${data.height}`
      : "原画画质";
  elements.durationFactLabel.textContent = isImages ? "图文类型" : "时长";
  elements.durationFact.textContent = isImages ? "原图图文" : formatDuration(data.durationMs);
  elements.sizeFact.textContent = formatBytes(data.size);
  elements.qualityBadge.textContent = isImages
    ? `图文 · ${data.imageCount} 张`
    : data.height >= 3840
      ? "4K 原画"
      : data.height >= 2160
        ? "2K 原画"
        : data.height >= 1080
          ? "1080P 原画"
          : "原画";
  elements.downloadButtonTitle.textContent = isImages ? "下载全部原图" : "下载原视频";
  elements.downloadButtonSubtitle.textContent = isImages
    ? `保存 ${data.imageCount} 张原图与文案`
    : "保存 MP4 文件";

  elements.coverImage.hidden = true;
  elements.coverFallback.hidden = false;
  elements.coverImage.onload = () => {
    elements.coverImage.hidden = false;
    elements.coverFallback.hidden = true;
  };
  elements.coverImage.onerror = () => {
    elements.coverImage.hidden = true;
    elements.coverFallback.hidden = false;
  };
  if (data.hasCover) {
    elements.coverImage.src = `/api/thumbnail/${encodeURIComponent(data.token)}`;
    elements.coverImage.alt = `${data.title} 的视频封面`;
  } else {
    elements.coverImage.removeAttribute("src");
    elements.coverImage.alt = "";
  }

  elements.downloadControls.hidden = false;
  elements.downloadButton.disabled = false;
  elements.progressPanel.hidden = true;
  elements.successPanel.hidden = true;
  elements.failedPanel.hidden = true;
  setPreviewState("result");
}

async function inspectShareLink() {
  const text = elements.shareInput.value.trim();
  if (!text) {
    showError("先粘贴一段抖音分享文案或作品链接");
    elements.shareInput.focus();
    return;
  }
  if (state.inspecting) return;
  if (state.pollingTimer) {
    window.clearTimeout(state.pollingTimer);
    state.pollingTimer = null;
  }

  clearError();
  setInspectBusy(true);
  setPreviewState("loading");
  startLoadingSequence();
  try {
    const data = await api("/api/inspect", {
      method: "POST",
      body: JSON.stringify({ text })
    });
    stopLoadingSequence();
    renderResolution(data);
  } catch (error) {
    stopLoadingSequence();
    state.resolution = null;
    setPreviewState("empty");
    showError(error.message || "解析失败，请稍后重试");
  } finally {
    setInspectBusy(false);
  }
}

function setProgressView(job) {
  elements.progressPanel.hidden = false;
  elements.successPanel.hidden = true;
  elements.failedPanel.hidden = true;
  elements.downloadControls.hidden = true;
  setPreviewState("downloading");
  elements.progressTitle.textContent = job.phase || "正在下载";
  elements.progressPercent.textContent = job.total ? `${Math.floor(job.percent)}%` : "…";
  elements.progressBar.style.width = job.total ? `${Math.max(job.percent, 1)}%` : "";
  elements.progressTrack.classList.toggle("indeterminate", !job.total);
  elements.progressBytes.textContent = job.total
    ? `${formatBytes(job.bytes)} / ${formatBytes(job.total)}`
    : job.bytes
      ? `已下载 ${formatBytes(job.bytes)}`
      : "正在获取文件信息";
  elements.progressSpeed.textContent = job.etaSeconds != null
    ? `${formatSpeed(job.speed)}${job.etaSeconds > 0 ? ` · 约 ${job.etaSeconds} 秒` : ""}`
    : formatSpeed(job.speed);
}

function setFinishedView(job) {
  elements.progressPanel.hidden = true;
  elements.downloadControls.hidden = true;
  elements.failedPanel.hidden = true;
  elements.successPanel.hidden = false;
  setPreviewState("done");
  elements.savedFilename.textContent = job.filename || "原片已保存";
  elements.savedMeta.textContent = isMobileDevice
    ? (job.kind === "images" ? `${job.totalCount} 张原图与文案 · 请在浏览器下载列表查看` : `${formatBytes(job.total)} · 已下载到手机`)
    : (job.kind === "images" ? `${job.totalCount} 张原图与文案 · ${formatBytes(job.total)} · 已保存到下载文件夹` : `${formatBytes(job.total)} · 已保存到下载文件夹`);
  if (job.kind !== "images" && job.id) {
    const link = document.createElement("a");
    link.href = `/api/jobs/${job.id}/file`;
    link.textContent = "在手机上保存文件";
    link.className = "primary-button";
    link.download = job.filename || "douyin-video.mp4";
    elements.successPanel.appendChild(link);
  }
}

function setFailedView(job) {
  elements.progressPanel.hidden = true;
  elements.downloadControls.hidden = true;
  elements.successPanel.hidden = true;
  elements.failedPanel.hidden = false;
  setPreviewState("failed");
  const cancelled = job.status === "cancelled";
  elements.failedTitle.textContent = cancelled ? "下载已取消" : "视频没有下载完成";
  elements.failedMessage.textContent = cancelled
    ? "临时文件已清理，可以重新解析并下载。"
    : job.error || "视频地址可能已过期，请重新解析。";
}

function renderJob(job) {
  state.job = job;
  if (job.status === "done") {
    setFinishedView(job);
    loadHistory();
  } else if (["error", "cancelled"].includes(job.status)) {
    setFailedView(job);
  } else {
    setProgressView(job);
  }
}

async function trackJob(jobId) {
  if (state.pollingTimer) window.clearTimeout(state.pollingTimer);
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    renderJob(data.job);
    if (["queued", "resolving", "downloading"].includes(data.job.status)) {
      state.pollingTimer = window.setTimeout(() => trackJob(jobId), 350);
    }
  } catch (error) {
    renderJob({
      status: "error",
      error: error.message || "无法读取下载进度",
      filename: state.job?.filename || "",
      total: state.job?.total || 0
    });
  }
}

async function startDownload() {
  if (!state.resolution?.token) return;
  elements.downloadButton.disabled = true;
  setProgressView({
    phase: "正在创建下载任务",
    bytes: 0,
    total: state.resolution.size || 0,
    percent: 0,
    speed: 0,
    etaSeconds: null
  });
  try {
    const data = await api("/api/download", {
      method: "POST",
      body: JSON.stringify({ token: state.resolution.token })
    });
    renderJob(data.job);
    if (["queued", "resolving", "downloading"].includes(data.job.status)) {
      trackJob(data.job.id);
    }
  } catch (error) {
    elements.downloadButton.disabled = false;
    renderResolution(state.resolution);
    showError(error.message || "无法开始下载");
  }
}

async function cancelDownload() {
  if (!state.job?.id) return;
  elements.cancelDownload.disabled = true;
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(state.job.id)}/cancel`, {
      method: "POST"
    });
    renderJob(data.job);
  } catch (error) {
    showToast(error.message || "取消下载失败");
  } finally {
    elements.cancelDownload.disabled = false;
  }
}

async function readClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    if (!text.trim()) {
      showToast("剪贴板里没有文字");
      return;
    }
    elements.shareInput.value = text;
    syncInputState();
    elements.shareInput.focus();
    await inspectShareLink();
  } catch {
    elements.shareInput.focus();
    showError("浏览器没有获得剪贴板权限，请直接在输入框中按 Ctrl+V 粘贴");
  }
}

async function openFolder() {
  try {
    await api("/api/open-folder", { method: "POST" });
  } catch (error) {
    showToast(error.message || "无法打开保存文件夹");
  }
}

async function openFileLocation(filePath) {
  if (!filePath) {
    await openFolder();
    return;
  }
  try {
    await api("/api/reveal", {
      method: "POST",
      body: JSON.stringify({ filePath })
    });
  } catch (error) {
    showToast(error.message || "无法定位视频文件");
  }
}

function renderHistory(items) {
  elements.historyCount.textContent = `${items.length} 条`;
  elements.historyList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    const line = document.createElement("span");
    line.className = "history-empty-line";
    const text = document.createElement("p");
    text.textContent = "下载完成的视频会保留在这里，最多显示最近 30 条。";
    empty.append(line, text);
    elements.historyList.append(empty);
    return;
  }

  for (const item of items) {
    const card = document.createElement("article");
    card.className = "history-card";
    const top = document.createElement("div");
    top.className = "history-card-top";
    const status = document.createElement("span");
    status.textContent = "已保存";
    const time = document.createElement("time");
    time.dateTime = item.completedAt;
    time.textContent = formatDate(item.completedAt);
    top.append(status, time);

    const title = document.createElement("h3");
    title.textContent = item.title || item.filename || "抖音作品";
    const detail = document.createElement("p");
    detail.textContent = `${item.author ? `@${item.author} · ` : ""}${
      item.kind === "images" ? `${item.count || 0} 张原图` : formatBytes(item.size)
    }`;
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "在文件夹中显示";
    open.addEventListener("click", () => openFileLocation(item.filePath));
    card.append(top, title, detail, open);
    elements.historyList.append(card);
  }
}

async function loadHistory() {
  try {
    const data = await api("/api/history");
    renderHistory(data.items || []);
  } catch {
    renderHistory([]);
  }
}

function resetForNextDownload() {
  if (state.pollingTimer) {
    window.clearTimeout(state.pollingTimer);
    state.pollingTimer = null;
  }
  state.resolution = null;
  state.job = null;
  elements.shareInput.value = "";
  syncInputState();
  clearError();
  setPreviewState("empty");
  elements.shareInput.focus();
}

elements.shareInput.addEventListener("input", () => {
  syncInputState();
  if (!elements.errorBox.hidden) clearError();
});
elements.shareInput.addEventListener("keydown", (event) => {
  if (event.ctrlKey && event.key === "Enter") {
    event.preventDefault();
    inspectShareLink();
  }
});
elements.shareInput.addEventListener("paste", () => {
  window.setTimeout(() => {
    syncInputState();
    const value = elements.shareInput.value;
    if (/https?:\/\//i.test(value)) inspectShareLink();
  }, 30);
});
elements.clearInput.addEventListener("click", resetForNextDownload);
elements.inspectButton.addEventListener("click", inspectShareLink);
elements.readClipboard.addEventListener("click", readClipboard);
elements.downloadButton.addEventListener("click", startDownload);
elements.cancelDownload.addEventListener("click", cancelDownload);
elements.retryInspect.addEventListener("click", inspectShareLink);
elements.downloadAnother.addEventListener("click", resetForNextDownload);
elements.dismissError.addEventListener("click", clearError);
elements.openFolderTop.addEventListener("click", openFolder);
elements.openFolderResult.addEventListener("click", () => openFileLocation(state.job?.filePath));

async function init() {
  syncInputState();
  if (isMobileDevice) {
    elements.openFolderTop.hidden = true;
    elements.openFolderResult.hidden = true;
  }
  try {
    state.info = await api("/api/info");
  } catch {
    state.info = null;
  }
  elements.shareInput.focus();
}

init();


