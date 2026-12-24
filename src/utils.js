const ALLOWED_SHARE_HOSTS = new Set([
  "v.douyin.com",
  "www.douyin.com",
  "douyin.com",
  "m.douyin.com",
  "www.iesdouyin.com",
  "iesdouyin.com",
  "m.iesdouyin.com"
]);

export class AppError extends Error {
  constructor(message, code = "APP_ERROR", statusCode = 400) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function extractShareUrl(input) {
  if (typeof input !== "string") {
    throw new AppError("请粘贴抖音分享文案或作品链接");
  }

  const normalized = input
    .replace(/\\(?=[:/])/g, "")
    .replace(/\\u002[fF]/g, "/")
    .replace(/&amp;/g, "&")
    .trim();
  const matches = normalized.match(/https?:\/\/[^\s<>"'，。！？、；）】]+/gi) || [];

  for (const rawMatch of matches) {
    const cleaned = rawMatch.replace(/[),.;:!?]+$/g, "");
    try {
      const url = new URL(cleaned);
      if (ALLOWED_SHARE_HOSTS.has(url.hostname.toLowerCase())) {
        return url.toString();
      }
    } catch {
      // Keep looking when the copied text contains a malformed URL fragment.
    }
  }

  throw new AppError("没有找到抖音链接，请确认已复制完整的分享文案");
}

export function extractAwemeId(value) {
  if (!value) return null;

  let decoded = String(value);
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A URL can contain malformed percent escapes. The raw text still works.
  }

  const pathPatterns = [
    /\/(?:video|note|share\/video|share\/forward)\/(\d{15,22})(?:[/?#]|$)/i,
    /\/(?:video|note)\/(\d{15,22})(?:[/?#]|$)/i
  ];
  for (const pattern of pathPatterns) {
    const match = decoded.match(pattern);
    if (match) return match[1];
  }

  const parameterPattern = /[?&](?:modal_id|aweme_id|item_id|vid)=(\d{15,22})(?:&|$)/i;
  const parameterMatch = decoded.match(parameterPattern);
  return parameterMatch ? parameterMatch[1] : null;
}

export function extractBalancedJson(source, marker) {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) return null;

  const objectStart = source.indexOf("{", markerIndex + marker.length);
  if (objectStart < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = objectStart; index < source.length; index += 1) {
    const character = source[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }

    if (character === "\"") {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(objectStart, index + 1);
      }
    }
  }

  return null;
}

export function extractEmbeddedPages(html) {
  const pages = [];

  const routerJson = extractBalancedJson(html, "window._ROUTER_DATA");
  if (routerJson) {
    try {
      pages.push(JSON.parse(routerJson));
    } catch {
      // Some cached pages include trailing control characters.
      try {
        pages.push(JSON.parse(routerJson.replace(/[\u0000-\u001f]+/g, " ")));
      } catch {
        // Continue with the other embedded data formats.
      }
    }
  }

  const renderDataMatch = html.match(
    /<script[^>]+id=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (renderDataMatch?.[1]) {
    const encoded = renderDataMatch[1].trim();
    for (const candidate of [encoded, safeDecodeURIComponent(encoded)]) {
      try {
        pages.push(JSON.parse(candidate));
        break;
      } catch {
        // Try the next encoding.
      }
    }
  }

  for (const marker of ["__INITIAL_STATE__", "__NEXT_DATA__"]) {
    const json = extractBalancedJson(html, marker);
    if (!json) continue;
    try {
      pages.push(JSON.parse(json));
    } catch {
      // Ignore non-JSON script assignments.
    }
  }

  return pages;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

function urlsFromAddress(address) {
  if (!address) return [];
  if (typeof address === "string") return [address];
  if (Array.isArray(address.url_list)) {
    return address.url_list.filter((url) => typeof url === "string");
  }
  if (Array.isArray(address.urlList)) {
    return address.urlList.filter((url) => typeof url === "string");
  }
  return [];
}

function addressUrls(address) {
  if (!address) return [];
  if (typeof address === "string") return [address];
  const urls = [
    ...urlsFromAddress(address),
    ...(Array.isArray(address.download_url_list) ? address.download_url_list : []),
    ...(Array.isArray(address.downloadUrlList) ? address.downloadUrlList : [])
  ];
  return urls.filter((url) => typeof url === "string" && url.trim()).map((url) => url.trim());
}

function imagesFromOwner(owner) {
  const collections = [
    owner?.images,
    owner?.image_post_info?.images,
    owner?.imagePostInfo?.images,
    owner?.images_list
  ];
  const list = collections.find((value) => Array.isArray(value) && value.length);
  if (!list) return [];

  const images = [];
  for (const image of list) {
    if (!image || typeof image !== "object") continue;
    // Original and display fields only. Watermark-specific fields such as
    // owner_watermark_image and mask_url_list are deliberately ignored.
    const addresses = [
      image,
      image.display_image,
      image.displayImage,
      image.download_image,
      image.downloadImage
    ];
    const urls = [...new Set(addresses.flatMap(addressUrls))];
    if (!urls.length) continue;
    const dimensions = image.display_image || image.displayImage || image;
    images.push({
      urls,
      width: Number(image.width || dimensions.width || 0),
      height: Number(image.height || dimensions.height || 0)
    });
  }
  return images;
}

function postMetadata(owner, parent = {}) {
  const author = owner?.author || parent?.author || {};
  return {
    awemeId: firstString(owner?.aweme_id, owner?.awemeId, owner?.id, parent?.aweme_id),
    title: firstString(
      owner?.desc,
      owner?.title,
      parent?.desc,
      parent?.title,
      owner?.aweme_detail?.desc
    ),
    author: firstString(
      author?.nickname,
      author?.name,
      owner?.nickname,
      owner?.authorName,
      parent?.nickname
    )
  };
}

function candidateFromPost(owner, parent = {}) {
  if (!owner || typeof owner !== "object") return null;
  const metadata = postMetadata(owner, parent);
  const images = imagesFromOwner(owner);
  const video = owner.video;

  if (images.length) {
    const firstImage = images[0];
    return {
      ...metadata,
      kind: "images",
      images,
      cover: firstImage.urls[0] || "",
      width: firstImage.width,
      height: firstImage.height,
      durationMs: 0,
      videoId: "",
      rawUrls: [],
      score: 5000 + images.length
    };
  }

  if (!video || typeof video !== "object") return null;

  const playAddress = video.play_addr || video.playAddr || {};
  const videoId = firstString(
    playAddress.uri,
    video.play_addr?.uri,
    video.playAddr?.uri,
    video.video_id,
    video.videoId
  );
  const rawUrls = [
    ...urlsFromAddress(playAddress),
    ...urlsFromAddress(video.play_addr_h264),
    ...urlsFromAddress(video.playAddrH264)
  ];

  const bitRates = Array.isArray(video.bit_rate)
    ? video.bit_rate
    : Array.isArray(video.bitRate)
      ? video.bitRate
      : [];
  const sortedBitRates = [...bitRates].sort((left, right) => {
    const leftScore = Number(left?.bit_rate || left?.bitRate || 0);
    const rightScore = Number(right?.bit_rate || right?.bitRate || 0);
    return rightScore - leftScore;
  });
  for (const bitRate of sortedBitRates) {
    rawUrls.push(...urlsFromAddress(bitRate?.play_addr || bitRate?.playAddr));
  }

  const cover =
    urlsFromAddress(video.cover)[0] ||
    urlsFromAddress(video.origin_cover)[0] ||
    urlsFromAddress(video.originCover)[0] ||
    urlsFromAddress(video.dynamic_cover)[0] ||
    firstString(owner?.cover, parent?.cover);
  const durationValue = Number(video.duration || owner?.duration || parent?.duration || 0);
  const durationMs = durationValue > 0 && durationValue < 1000 ? durationValue * 1000 : durationValue;
  const width = Number(video.width || playAddress.width || 0);
  const height = Number(video.height || playAddress.height || 0);

  return {
    ...metadata,
    kind: "video",
    videoId,
    title: metadata.title || "抖音视频",
    cover: cover || "",
    durationMs,
    width,
    height,
    rawUrls: [...new Set(rawUrls.filter(Boolean))],
    images: [],
    score: 100 + width + height
  };
}

export function findPostCandidate(data) {
  const candidates = [];
  const visited = new WeakSet();

  function visit(value, parent, depth) {
    if (!value || typeof value !== "object" || depth > 12) return;
    if (visited.has(value)) return;
    visited.add(value);

    const candidate = candidateFromPost(value, parent);
    if (candidate?.images.length || candidate?.videoId || candidate?.rawUrls.length) {
      candidates.push(candidate);
    }

    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent, depth + 1);
      return;
    }

    for (const [key, child] of Object.entries(value)) {
      if (key === "bit_rate" || key === "bitRate") continue;
      visit(child, value, depth + 1);
    }
  }

  visit(data, null, 0);
  if (!candidates.length) return null;

  candidates.sort((left, right) => {
    const leftCompleteness =
      (left.kind === "images" ? 5000 + left.images.length : 0) +
      (left.videoId ? 1000 : 0) +
      (left.rawUrls.length ? 100 : 0) +
      (left.title && left.title !== "抖音视频" ? 20 : 0);
    const rightCompleteness =
      (right.kind === "images" ? 5000 + right.images.length : 0) +
      (right.videoId ? 1000 : 0) +
      (right.rawUrls.length ? 100 : 0) +
      (right.title && right.title !== "抖音视频" ? 20 : 0);
    return rightCompleteness - leftCompleteness || right.score - left.score;
  });
  return candidates[0];
}

export const findVideoCandidate = findPostCandidate;

export function sanitizeFilename(value, fallback = "抖音视频") {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 72);
}

export function isPublicHttpUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return false;
    const hostname = url.hostname.toLowerCase();
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "0.0.0.0" ||
      hostname === "[::1]" ||
      /^127\./.test(hostname) ||
      /^10\./.test(hostname) ||
      /^192\.168\./.test(hostname) ||
      /^169\.254\./.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
