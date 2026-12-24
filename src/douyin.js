import {
  AppError,
  extractAwemeId,
  extractEmbeddedPages,
  extractShareUrl,
  findPostCandidate,
  isPublicHttpUrl
} from "./utils.js";

export const MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";

const MOBILE_HEADERS = {
  "user-agent": MOBILE_USER_AGENT,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "zh-CN,zh;q=0.9",
  "accept-encoding": "identity",
  referer: "https://www.douyin.com/"
};

export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  absorb(headers) {
    const values =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")]
          : [];

    for (const header of values) {
      const firstPart = header.split(";", 1)[0];
      const separator = firstPart.indexOf("=");
      if (separator <= 0) continue;
      const name = firstPart.slice(0, separator).trim();
      const value = firstPart.slice(separator + 1).trim();
      if (name) this.cookies.set(name, value);
    }
  }

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

export async function fetchFollowingRedirects(startUrl, options = {}) {
  const {
    cookieJar = new CookieJar(),
    maxRedirects = 10,
    timeoutMs = 15000,
    headers = MOBILE_HEADERS
  } = options;
  let currentUrl = startUrl;
  const chain = [];
  const signal = AbortSignal.timeout(timeoutMs);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    if (!isPublicHttpUrl(currentUrl)) {
      throw new AppError("链接跳转到了不支持的地址", "UNSAFE_REDIRECT", 400);
    }

    const requestHeaders = { ...headers };
    const cookieHeader = cookieJar.header();
    if (cookieHeader) requestHeaders.cookie = cookieHeader;

    let response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        headers: requestHeaders,
        redirect: "manual",
        signal
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new AppError("连接抖音超时，请检查网络后重试", "UPSTREAM_TIMEOUT", 504);
      }
      throw new AppError(`无法连接抖音：${error?.message || "网络请求失败"}`, "UPSTREAM_ERROR", 502);
    }

    cookieJar.absorb(response.headers);
    chain.push({ url: currentUrl, status: response.status });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { response, url: currentUrl, chain, cookieJar };
  }

  throw new AppError("抖音链接跳转次数过多", "TOO_MANY_REDIRECTS", 502);
}

function candidateToResolution(candidate, awemeId, pageUrl) {
  if (candidate?.kind === "images" && candidate.images?.length) {
    return {
      kind: "images",
      awemeId: candidate.awemeId || awemeId || "",
      videoId: "",
      title: candidate.title || "抖音图文",
      author: candidate.author || "",
      coverUrl: candidate.cover || "",
      durationMs: 0,
      width: candidate.width || 0,
      height: candidate.height || 0,
      pageUrl,
      mediaUrls: [],
      imageGroups: candidate.images
        .map((image) => ({
          urls: image.urls.filter(isPublicHttpUrl),
          width: image.width || 0,
          height: image.height || 0
        }))
        .filter((image) => image.urls.length)
    };
  }

  const videoId = candidate?.videoId || "";
  const title = candidate?.title || "抖音视频";
  const encodedVideoId = videoId ? encodeURIComponent(videoId) : "";
  const constructedUrls = [];

  if (encodedVideoId) {
    constructedUrls.push(
      `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodedVideoId}&ratio=1080p&line=0`,
      `https://www.iesdouyin.com/aweme/v1/play/?video_id=${encodedVideoId}&ratio=1080p&line=0`,
      `https://aweme-hl.snssdk.com/aweme/v1/play/?video_id=${encodedVideoId}&ratio=1080p&line=0`
    );
  }

  const candidateUrls = (candidate?.rawUrls || []).filter(isPublicHttpUrl);
  const rawUrls = candidateUrls.filter((url) => !isWatermarkedVideoUrl(url));
  return {
    kind: "video",
    awemeId: candidate?.awemeId || awemeId || "",
    videoId,
    title,
    author: candidate?.author || "",
    coverUrl: candidate?.cover || "",
    durationMs: candidate?.durationMs || 0,
    width: candidate?.width || 0,
    height: candidate?.height || 0,
    pageUrl,
    mediaUrls: [...new Set([...constructedUrls, ...rawUrls])],
    imageGroups: [],
    rejectedWatermarkedSource: candidateUrls.some(isWatermarkedVideoUrl)
  };
}

export function isWatermarkedVideoUrl(value) {
  try {
    const url = new URL(value);
    const decoded = decodeURIComponent(`${url.pathname}${url.search}`).toLowerCase();
    return (
      decoded.includes("/playwm/") ||
      /[?&](?:logo_name|watermark|is_watermark|wm)=/.test(decoded)
    );
  } catch {
    return true;
  }
}

async function probeMediaUrl(url, cookieJar) {
  const headers = {
    "user-agent": MOBILE_USER_AGENT,
    accept: "*/*",
    "accept-language": "zh-CN,zh;q=0.9",
    "accept-encoding": "identity",
    referer: "https://www.douyin.com/",
    range: "bytes=0-0"
  };
  const { response, url: finalUrl } = await fetchFollowingRedirects(url, {
    cookieJar,
    maxRedirects: 10,
    timeoutMs: 15000,
    headers
  });

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const contentRange = response.headers.get("content-range") || "";
  const contentLength = Number(response.headers.get("content-length") || 0);
  const totalFromRange = Number(contentRange.match(/\/(\d+)$/)?.[1] || 0);
  const looksLikeVideo =
    contentType.startsWith("video/") ||
    /\.mp4(?:$|\?)/i.test(finalUrl) ||
    response.status === 206 ||
    (contentType === "application/octet-stream" && contentLength > 1024);

  await response.body?.cancel().catch(() => {});
  if (isWatermarkedVideoUrl(finalUrl)) {
    throw new AppError("视频源带有水印标记", "ORIGINAL_SOURCE_UNAVAILABLE", 422);
  }
  if (!looksLikeVideo || !response.ok) return null;

  return {
    originalUrl: url,
    downloadUrl: finalUrl,
    size: totalFromRange || (response.status === 200 ? contentLength : 0) || 0,
    contentType
  };
}

async function probeImageUrl(url, cookieJar) {
  const headers = {
    "user-agent": MOBILE_USER_AGENT,
    accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9",
    "accept-encoding": "identity",
    referer: "https://www.douyin.com/",
    range: "bytes=0-0"
  };
  const { response, url: finalUrl } = await fetchFollowingRedirects(url, {
    cookieJar,
    maxRedirects: 10,
    timeoutMs: 15000,
    headers
  });
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const contentRange = response.headers.get("content-range") || "";
  const contentLength = Number(response.headers.get("content-length") || 0);
  const totalFromRange = Number(contentRange.match(/\/(\d+)$/)?.[1] || 0);
  const looksLikeImage =
    contentType.startsWith("image/") ||
    /\.(?:jpe?g|png|webp|avif|gif)(?:$|\?)/i.test(finalUrl);
  await response.body?.cancel().catch(() => {});
  if (!response.ok || !looksLikeImage) return null;
  return {
    originalUrl: url,
    downloadUrl: finalUrl,
    size: totalFromRange || (response.status === 200 ? contentLength : 0) || 0,
    contentType
  };
}

async function inspectPage(pageUrl, awemeId, cookieJar) {
  const { response, url } = await fetchFollowingRedirects(pageUrl, {
    cookieJar,
    timeoutMs: 15000
  });
  if (!response.ok) return null;
  const html = await response.text();
  const embeddedPages = extractEmbeddedPages(html);
  let candidate = null;

  for (const data of embeddedPages) {
    candidate = findPostCandidate(data);
    if (candidate) break;
  }

  if (!candidate) {
    // Some share responses expose the same fields as HTML-escaped JSON.
    const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})<\/script>/);
    if (routerMatch?.[1]) {
      try {
        candidate = findPostCandidate(JSON.parse(routerMatch[1]));
      } catch {
        // Fall through to the final error.
      }
    }
  }

  return candidate ? candidateToResolution(candidate, awemeId, url) : null;
}

export async function resolveDouyinShare(input) {
  const shareUrl = extractShareUrl(input);
  const cookieJar = new CookieJar();
  let awemeId = extractAwemeId(shareUrl);
  let firstPageHtml = "";
  let firstPageUrl = shareUrl;

  const firstResponse = await fetchFollowingRedirects(shareUrl, { cookieJar });
  firstPageUrl = firstResponse.url;
  awemeId ||= extractAwemeId(firstPageUrl);
  for (const step of firstResponse.chain) {
    awemeId ||= extractAwemeId(step.url);
  }

  if (firstResponse.response.ok) {
    firstPageHtml = await firstResponse.response.text();
    awemeId ||= extractAwemeId(firstPageHtml);
  } else {
    await firstResponse.response.body?.cancel().catch(() => {});
  }

  const directCandidate = firstPageHtml
    ? extractEmbeddedPages(firstPageHtml).map(findPostCandidate).find(Boolean)
    : null;

  if (!awemeId && directCandidate?.awemeId) {
    awemeId = directCandidate.awemeId;
  }

  if (!awemeId) {
    throw new AppError(
      "没有从分享链接识别到作品，可能是链接已失效或作品已删除",
      "AWEME_ID_NOT_FOUND",
      422
    );
  }

  const pageUrls = [
    `https://www.iesdouyin.com/share/video/${awemeId}/`,
    `https://m.douyin.com/share/video/${awemeId}`,
    `https://www.douyin.com/share/video/${awemeId}/`
  ];
  let resolution = null;

  for (const pageUrl of pageUrls) {
    try {
      resolution = await inspectPage(pageUrl, awemeId, cookieJar);
      if (resolution) break;
    } catch (error) {
      if (error instanceof AppError && error.code === "UPSTREAM_TIMEOUT") throw error;
    }
  }

  if (!resolution && directCandidate) {
    resolution = candidateToResolution(directCandidate, awemeId, firstPageUrl);
  }

  const hasMedia =
    resolution?.kind === "images" ? resolution.imageGroups?.length : resolution?.mediaUrls?.length;
  if (!resolution || !hasMedia) {
    throw new AppError(
      "已找到作品，但页面没有返回可下载的原片地址，请稍后重试",
      "MEDIA_NOT_FOUND",
      422
    );
  }

  if (resolution.kind === "images") {
    const sources = [];
    let probeError = null;
    for (const group of resolution.imageGroups) {
      let source = null;
      for (const imageUrl of group.urls.slice(0, 4)) {
        try {
          source = await probeImageUrl(imageUrl, cookieJar);
          if (source) break;
        } catch (error) {
          probeError = error;
        }
      }
      if (!source) {
        throw new AppError(
          `图文中有原图暂时无法访问${probeError ? "，请稍后重试" : ""}`,
          "IMAGE_UNAVAILABLE",
          502
        );
      }
      sources.push({ ...source, width: group.width, height: group.height });
    }
    return {
      ...resolution,
      sources,
      imageCount: sources.length,
      size: sources.reduce((total, source) => total + (source.size || 0), 0),
      resolvedAt: new Date().toISOString()
    };
  }

  const sources = [];
  let lastProbeError = null;
  let rejectedRedirect = false;
  for (const mediaUrl of resolution.mediaUrls.slice(0, 10)) {
    try {
      const source = await probeMediaUrl(mediaUrl, cookieJar);
      if (source) sources.push(source);
    } catch (error) {
      lastProbeError = error;
      rejectedRedirect ||= error.code === "ORIGINAL_SOURCE_UNAVAILABLE";
    }
  }

  if (!sources.length) {
    if (resolution.rejectedWatermarkedSource || rejectedRedirect) {
      throw new AppError(
        "只找到了带抖音或账号水印的版本，已停止下载以保留原片要求",
        "ORIGINAL_SOURCE_UNAVAILABLE",
        422
      );
    }
    throw new AppError(
      `视频地址暂时无法访问${lastProbeError ? "，请稍后重试" : ""}`,
      "MEDIA_UNAVAILABLE",
      502
    );
  }

  sources.sort((left, right) => (right.size || 0) - (left.size || 0));
  return {
    ...resolution,
    sources,
    size: sources[0].size || 0,
    resolvedAt: new Date().toISOString()
  };
}

export async function fetchThumbnail(url) {
  if (!url || !isPublicHttpUrl(url)) {
    throw new AppError("封面地址无效", "INVALID_COVER", 404);
  }
  const response = await fetch(url, {
    headers: {
      "user-agent": MOBILE_USER_AGENT,
      accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      referer: "https://www.douyin.com/",
      "accept-encoding": "identity"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(12000)
  });
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!response.ok || !contentType.startsWith("image/")) {
    await response.body?.cancel().catch(() => {});
    throw new AppError("封面加载失败", "COVER_UNAVAILABLE", 502);
  }
  return response;
}
