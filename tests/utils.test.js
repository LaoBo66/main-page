import test from "node:test";
import assert from "node:assert/strict";
import {
  extractAwemeId,
  extractBalancedJson,
  extractEmbeddedPages,
  extractShareUrl,
  findVideoCandidate,
  sanitizeFilename
} from "../src/utils.js";

test("从完整分享文案中提取抖音链接", () => {
  const text = "7.43 复制打开抖音，看看【某位作者的作品】 https://v.douyin.com/AbCd123/，快来围观";
  assert.equal(extractShareUrl(text), "https://v.douyin.com/AbCd123/");
});

test("兼容分享文案中被转义的链接", () => {
  const text = "复制打开抖音 https\\://v.douyin.com/gNYtimhLv4g/ 直接观看";
  assert.equal(extractShareUrl(text), "https://v.douyin.com/gNYtimhLv4g/");
});

test("拒绝非抖音链接", () => {
  assert.throws(() => extractShareUrl("https://example.com/video/123"), /没有找到抖音链接/);
});

test("从作品页和分享转发地址中识别作品 ID", () => {
  const id = "6792858421352729859";
  assert.equal(extractAwemeId(`https://www.douyin.com/video/${id}`), id);
  assert.equal(extractAwemeId(`https://www.douyin.com/share/forward/${id}/?app=aweme`), id);
  assert.equal(extractAwemeId(`https://www.douyin.com/discover?modal_id=${id}`), id);
});

test("解析包含转义引号的嵌入式 JSON", () => {
  const source = 'before window._ROUTER_DATA = {"text":"a } b","nested":{"ok":true}}; after';
  assert.deepEqual(JSON.parse(extractBalancedJson(source, "window._ROUTER_DATA")), {
    text: "a } b",
    nested: { ok: true }
  });
});

test("从路由数据中获取原视频 ID 和元数据", () => {
  const html = `<script>window._ROUTER_DATA = {
    "loaderData": {
      "video_(id)/page": {
        "videoInfoRes": {
          "item_list": [{
            "aweme_id": "7123456789012345678",
            "desc": "测试标题",
            "author": {"nickname": "测试作者"},
            "video": {
              "duration": 12600,
              "width": 1080,
              "height": 1920,
              "play_addr": {
                "uri": "v0200fg10000testvideoid",
                "url_list": ["https://aweme.snssdk.com/aweme/v1/play/?video_id=v0200fg10000testvideoid"]
              },
              "cover": {"url_list": ["https://p3-sign.douyinpic.com/cover.jpeg"]}
            }
          }]
        }
      }
    }
  }</script>`;
  const pages = extractEmbeddedPages(html);
  const candidate = findVideoCandidate(pages[0]);
  assert.equal(candidate.videoId, "v0200fg10000testvideoid");
  assert.equal(candidate.title, "测试标题");
  assert.equal(candidate.author, "测试作者");
  assert.equal(candidate.durationMs, 12600);
  assert.equal(candidate.width, 1080);
});

test("文件名清理 Windows 非法字符", () => {
  assert.equal(sanitizeFilename('  标题:测试/视频? "一"  '), "标题 测试 视频 一");
  assert.equal(sanitizeFilename("..."), "抖音视频");
});
