// 更新检测：查 GitHub 最新 Release，和当前版本比大小。
// 这里只做判断，不发请求——HTTP 由调用方注入（面板用 https，测试里给假的），
// 这样「版本号怎么比」这件事可以脱网测，也不会在测试里真去连 GitHub。
// 排查/自测时可以设 GIT_GUARD_UPDATE_API 指向本地假服务，不用改代码。
export const RELEASES_REPO = 'wxkuie/Git-Protect';
export const RELEASES_API = 'https://api.github.com/repos/wxkuie/Git-Protect/releases/latest';
export const RELEASES_PAGE = 'https://github.com/wxkuie/Git-Protect/releases/latest';
// 夸克网盘分享链接是固定的，不随版本变；GitHub 那条用 releases/latest，永远指向最新一版
export const QUARK_URL = 'https://pan.quark.cn/s/90371f093e7b';

export function releasesApiUrl() {
  const override = String(process.env.GIT_GUARD_UPDATE_API || '').trim();
  return override || RELEASES_API;
}

// 只认「1.2.3」这种三段数字；v 前缀、后缀（-beta）都不影响比较
export function parseVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(value == null ? '' : value).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// 返回 1 / 0 / -1。解析不出来一律当 0（宁可少提示，不要因为脏数据天天弹窗）
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

// GitHub 的 releases/latest 不会返回草稿和预发布，但原始 JSON 还是核一遍：
// 谁把草稿放出来，不该让用户看到「有新版本」却下载不到
export function readRelease(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.draft || payload.prerelease) return null;
  const version = String(payload.tag_name || '').replace(/^v/i, '');
  if (!parseVersion(version)) return null;
  return {
    version: version,
    name: String(payload.name || ''),
    pageUrl: String(payload.html_url || RELEASES_PAGE),
    publishedAt: String(payload.published_at || ''),
    notes: String(payload.body || '').slice(0, 4000)
  };
}

// 决定要不要提示。skipVersion 是用户点过「跳过这个版本」存下来的。
export function decideUpdate(current, release, skipVersion) {
  const out = {
    hasUpdate: false,
    current: String(current == null ? '' : current),
    latest: '',
    pageUrl: RELEASES_PAGE,
    quarkUrl: QUARK_URL,
    publishedAt: '',
    notes: ''
  };
  if (!release) return out;
  out.latest = release.version;
  out.pageUrl = release.pageUrl || RELEASES_PAGE;
  out.publishedAt = release.publishedAt || '';
  out.notes = release.notes || '';
  // 用户明确说过「这个版本先不要提醒」
  if (skipVersion && compareVersions(skipVersion, release.version) === 0) return out;
  out.hasUpdate = compareVersions(release.version, current) > 0;
  return out;
}

// fetchJson(url) 由调用方给；任何网络/解析问题都吞掉，只留 error 字段给日志
export async function checkForUpdate(options) {
  const opts = options || {};
  const result = decideUpdate(opts.current, null, opts.skipVersion);
  let payload = null;
  try {
    payload = await opts.fetchJson(releasesApiUrl());
  } catch (e) {
    result.error = e && e.message ? e.message : String(e);
    return result;
  }
  const release = readRelease(payload);
  if (!release) {
    result.error = '发布信息里没有可用的版本号';
    return result;
  }
  return decideUpdate(opts.current, release, opts.skipVersion);
}
