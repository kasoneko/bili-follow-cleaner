import { signQuery } from "./wbi.mjs";
import { parseRetryAfter, waitUntil } from "./recovery.mjs";
import { desktop } from "./desktop.mjs";

const sourcePatterns = ["https://space.bilibili.com/*", "https://www.bilibili.com/*"];
const connectionFailures = new Set(["tab", "sleeping", "permission"]);
const verificationCodes = new Set([-352, -401, -412, -688, 22014]);
const throttlingCodes = new Set([-509, -799, 429, 4128002]);
const unavailableActivity = new Set([404, -404, -403, 4101142, 4101152, 4800021]);

export class BiliError extends Error {
  constructor(message, kind = "service", retryAt = null) {
    super(message);
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

export function normalizeId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

function isSourceUrl(url) {
  return typeof url === "string" && sourcePatterns.some(pattern => url.startsWith(pattern.slice(0, -1)));
}

function sleepingTab() {
  return new BiliError("浏览器已休眠 B 站标签页。切到 B 站让页面加载，再回来点「检查登录」。", "sleeping");
}

function deniedTab() {
  return new BiliError("浏览器没有授予此 B 站页面的访问权限。请在扩展详情里检查「网站访问权限」。", "permission");
}

export async function connectToBili(signal) {
  if (desktop) {
    const api = new BiliClient(null);
    return { api, currentAccount: await api.identify(signal) };
  }
  const [current, matches] = await Promise.all([
    chrome.tabs.getCurrent(), chrome.tabs.query({ url: sourcePatterns })
  ]);
  signal?.throwIfAborted();
  const tabs = matches.filter(tab => Number.isInteger(tab.id) && tab.id >= 0 && isSourceUrl(tab.url)
    && (!tab.pendingUrl || isSourceUrl(tab.pendingUrl)));
  if (!tabs.length) {
    if (!await chrome.permissions.contains({ origins: sourcePatterns })) throw deniedTab();
    throw new BiliError("请在安装了此扩展的浏览器中打开 B 站网页版，等页面加载后再检查登录。", "tab");
  }

  const candidates = tabs.filter(tab => !tab.discarded && !tab.frozen);
  if (!candidates.length) throw sleepingTab();
  candidates.sort((a, b) =>
    Number(b.status === "complete") - Number(a.status === "complete")
    || Number(b.windowId === current?.windowId) - Number(a.windowId === current?.windowId)
    || Number(!!b.active) - Number(!!a.active)
    || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
  );

  let failure;
  for (const tab of candidates) {
    signal?.throwIfAborted();
    const api = new BiliClient(tab.id);
    try {
      return { api, currentAccount: await api.identify(signal) };
    } catch (error) {
      if (!connectionFailures.has(error.kind)) throw error;
      failure ??= error;
    }
  }
  throw failure;
}

// Runs in a Bilibili page in both builds. Keep it self-contained and return only
// the fields used by the tool.
export async function requestInPage(operation, payload) {
  if (!["https://www.bilibili.com", "https://space.bilibili.com"].includes(location.origin)) {
    return { problem: "tab" };
  }

  const getCookie = name => {
    const entry = document.cookie.split(/;\s*/).find(item => item.startsWith(name + "="));
    return entry?.slice(name.length + 1) ?? "";
  };
  const accountCookie = getCookie("DedeUserID");
  if (payload.owner && accountCookie && accountCookie !== payload.owner) {
    return { problem: "account" };
  }

  const url = new URL("https://api.bilibili.com/");
  const options = {
    credentials: "include",
    headers: { Accept: "application/json, text/plain, */*" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  };
  let query;
  switch (operation) {
    case "account":
      url.pathname = "/x/web-interface/nav";
      break;
    case "follows":
      url.pathname = "/x/relation/followings";
      query = {
        vmid: payload.owner, pn: payload.page, ps: 50, order: "desc",
        gaia_source: "main_web", web_location: "333.1387"
      };
      break;
    case "specialIds":
      url.pathname = "/x/relation/tag/special";
      if (!accountCookie || accountCookie !== payload.owner) return { problem: "account" };
      break;
    case "specialPage":
      url.pathname = "/x/relation/tag";
      if (!accountCookie || accountCookie !== payload.owner) return { problem: "account" };
      query = { tagid: "-10", pn: payload.page, ps: 50, order_type: "" };
      break;
    case "userTags":
      url.pathname = "/x/relation/tag/user";
      if (!accountCookie || accountCookie !== payload.owner) return { problem: "account" };
      query = { fid: payload.mid };
      break;
    case "removeSpecial": {
      if (!accountCookie || accountCookie !== payload.owner) return { problem: "account" };
      const csrf = getCookie("bili_jct");
      if (!/^[a-f\d]{32}$/i.test(csrf)) return { problem: "login" };
      // One UID, only its freshly checked custom groups (or the default group).
      // Never call relation/modify, which would change the follow relationship.
      if (typeof payload.mid !== "string" || !/^[1-9]\d{0,19}$/.test(payload.mid)
          || payload.mid === payload.owner || !Array.isArray(payload.tags) || !payload.tags.length
          || payload.tags.some(tag => typeof tag !== "string" || !/^(0|[1-9]\d{0,19})$/.test(tag))
          || new Set(payload.tags).size !== payload.tags.length
          || (payload.tags.includes("0") && payload.tags.length !== 1)) return { problem: "request" };
      url.pathname = "/x/relation/tags/addUsers";
      options.method = "POST";
      options.body = new URLSearchParams({
        fids: payload.mid, tagids: payload.tags.join(","), csrf
      });
      break;
    }
    case "dynamic":
      url.pathname = "/x/polymer/web-dynamic/v1/feed/space";
      query = payload.query;
      break;
    case "videos":
      url.pathname = "/x/series/recArchivesByKeywords";
      query = { mid: payload.mid, keywords: "", orderby: "pubdate", pn: 1, ps: 5 };
      break;
    case "relation":
      url.pathname = "/x/relation";
      query = { fid: payload.mid, web_location: "333.1387" };
      break;
    case "unfollow": {
      if (!accountCookie || accountCookie !== payload.owner) return { problem: "account" };
      const csrf = getCookie("bili_jct");
      if (!/^[a-f\d]{32}$/i.test(csrf)) return { problem: "login" };
      const numericId = Number(payload.mid);
      url.pathname = "/x/relation/modify";
      query = { statistics: JSON.stringify({ appId: 100, platform: 5 }) };
      options.method = "POST";
      options.body = new URLSearchParams({
        fid: payload.mid, act: "2", csrf, re_src: "11",
        gaia_source: "web_main", spmid: "333.1387.0.0",
        extend_content: JSON.stringify({
          entity: "user", entity_id: Number.isSafeInteger(numericId) ? numericId : payload.mid
        })
      });
      break;
    }
    default:
      return { problem: "request" };
  }
  if (query) url.search = new URLSearchParams(query);

  try {
    const response = await fetch(url, options);
    const retryAfter = response.headers.get("Retry-After");
    if (!response.ok) return { status: response.status, retryAfter };
    const body = await response.json();
    const result = { status: response.status, code: body.code, message: body.message, retryAfter };
    if (body.data?.v_voucher) return { ...result, problem: "limit" };

    // Keep only the fields the extension needs to do its work.
    const data = body.data;
    if (operation === "account") {
      result.data = { isLogin: data?.isLogin, mid: data?.mid, name: data?.uname, images: data?.wbi_img };
    } else if (operation === "follows") {
      result.data = {
        total: data?.total,
        list: Array.isArray(data?.list) ? data.list.map(item => ({
          mid: item?.mid, name: item?.uname, attribute: item?.attribute, special: item?.special, tag: item?.tag
        })) : data?.list
      };
    } else if (operation === "specialIds") {
      result.data = Array.isArray(data) ? data : null;
    } else if (operation === "specialPage") {
      result.data = Array.isArray(data) ? data.map(item => ({
        mid: item?.mid, name: item?.uname, attribute: item?.attribute
      })) : null;
    } else if (operation === "userTags") {
      result.data = data && typeof data === "object" && !Array.isArray(data)
        && Object.values(data).every(name => typeof name === "string") ? Object.keys(data) : null;
    } else if (operation === "dynamic") {
      result.data = {
        more: data?.has_more,
        offset: data?.offset,
        items: Array.isArray(data?.items) ? data.items.map(item => ({
          type: item?.type,
          mid: item?.modules?.module_author?.mid,
          published: item?.modules?.module_author?.pub_ts,
          visible: item?.visible,
          pinned: item?.is_top === true || item?.is_top === 1
            || /置顶|置頂|pinned/i.test(item?.modules?.module_tag?.text ?? "")
            || /top|pin/i.test(item?.modules?.module_tag?.tag_type ?? "")
        })) : data?.items
      };
    } else if (operation === "videos") {
      result.data = {
        total: data?.page?.total,
        archives: Array.isArray(data?.archives)
          ? data.archives.map(item => ({ published: item?.pubdate })) : data?.archives
      };
    } else if (operation === "relation") {
      result.data = { attribute: data?.attribute, special: data?.special, tag: data?.tag };
    }
    return result;
  } catch {
    return { problem: "network" };
  }
}

export function responseData(reply, operation) {
  if (reply?.problem === "tab" || !reply) {
    throw new BiliError(desktop ? "B 站连接已断开，请检查登录后重试。"
      : "请保留已登录的 B 站网页，再回到扩展继续。", "tab");
  }
  if (reply.problem === "account") {
    throw new BiliError("当前 B 站账号与扫描账号不同，或登录已失效。", "account");
  }
  if (reply.problem === "login" || reply.status === 401 || [-101, -111].includes(reply.code)) {
    throw new BiliError(desktop ? "请在 B 站重新登录。" : "请在 B 站重新登录，再回到扩展继续。", "account");
  }
  if (reply.problem === "network") {
    throw new BiliError("连接 B 站失败或请求超时。请检查网页能否正常打开，再继续。", "network");
  }
  const code = Number.isInteger(reply.code) && reply.code !== 0
    ? String(reply.code) : reply.status >= 400 ? "HTTP " + reply.status : "";
  const diagnostic = code ? "（" + code + "）" : "";
  const message = reply.message ?? "";
  if (reply.problem === "limit" || [403, 412].includes(reply.status)
      || verificationCodes.has(reply.code) || /风控|验证码|安全验证|安全校验|安全风险|访问被拦截/.test(message)) {
    throw new BiliError("B 站拦截了请求或要求验证" + diagnostic + "。请先在官网检查提示，再继续。", "limit");
  }
  const retryAt = parseRetryAfter(reply.retryAfter);
  if (reply.status === 429 || throttlingCodes.has(reply.code)
      || /(?:请求|访问)(?:过于|过|太)频繁|请求过多|频率限制/.test(message)
      || (reply.status === 503 && retryAt !== null)) {
    throw new BiliError("B 站暂时限制了请求频率" + diagnostic + "。", "throttled", retryAt);
  }
  if (["dynamic", "videos"].includes(operation) && unavailableActivity.has(reply.code ?? reply.status)) {
    throw new BiliError("B 站未提供此账号的更新记录。", "unavailable");
  }
  if (reply.code !== 0) {
    const code = Number.isInteger(reply.code) ? reply.code : reply.status;
    const detail = typeof reply.message === "string" && reply.message !== "0"
      ? reply.message.slice(0, 120) : "返回了无法识别的结果";
    throw new BiliError(`B 站${detail}（${code ?? "无状态码"}）。`);
  }
  return reply.data;
}

export class BiliClient {
  constructor(tabId) {
    this.tabId = tabId;
    this.nextRequestAt = 0;
    this.readDelay = 800;
    this.owner = null;
    this.images = null;
  }

  async request(operation, payload = {}, signal) {
    await waitUntil(this.nextRequestAt, signal);
    signal?.throwIfAborted();
    this.nextRequestAt = Date.now() + (["unfollow", "removeSpecial"].includes(operation) ? 1600 : this.readDelay);
    const args = { ...payload, owner: this.owner };
    if (desktop) return responseData(await desktop.request(operation, args), operation);
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: this.tabId },
        func: requestInPage,
        args: [operation, args]
      });
    } catch (error) {
      signal?.throwIfAborted();
      const tab = await chrome.tabs.get(this.tabId).catch(() => null);
      if (tab?.discarded || tab?.frozen) throw sleepingTab();
      if (/must request permission|host permission|site access|blocked by (?:your )?administrator/i.test(error?.message ?? "")) {
        throw deniedTab();
      }
      if (!tab || !isSourceUrl(tab.url)) {
        throw new BiliError("刚才连接的 B 站标签页已关闭或正在跳转。请打开 B 站网页后重试。", "tab");
      }
      throw new BiliError("浏览器暂时无法连接这个 B 站标签页。请回到该页面刷新，再检查登录。", "tab");
    }
    return responseData(results[0]?.result, operation);
  }

  slowScanReads() {
    this.readDelay = 2000;
  }

  async identify(signal) {
    const account = await this.request("account", {}, signal);
    const uid = normalizeId(account?.mid);
    if (account?.isLogin !== true || !uid) {
      throw new BiliError("请先在 B 站网页登录。", "account");
    }
    this.owner = uid;
    this.images = account.images;
    return { uid, name: typeof account.name === "string" ? account.name.slice(0, 120) : uid };
  }

  follows(page, signal) {
    return this.request("follows", { page }, signal);
  }

  specialIds(signal) {
    return this.request("specialIds", {}, signal);
  }

  specialPage(page, signal) {
    return this.request("specialPage", { page }, signal);
  }

  relationDetails(mid, signal) {
    return this.request("relation", { mid }, signal);
  }

  userTags(mid, signal) {
    return this.request("userTags", { mid }, signal);
  }

  removeSpecial(mid, tags, signal) {
    return this.request("removeSpecial", { mid, tags }, signal);
  }

  dynamics(mid, offset, signal) {
    const query = signQuery({
      host_mid: mid, offset, timezone_offset: new Date().getTimezoneOffset(),
      platform: "web", features: "itemOpusStyle", web_location: "333.1387"
    }, this.images);
    return this.request("dynamic", { query }, signal);
  }

  videos(mid, signal) {
    return this.request("videos", { mid }, signal);
  }

  async relation(mid, signal) {
    const data = await this.request("relation", { mid }, signal);
    return Number.isInteger(data?.attribute) ? data.attribute : null;
  }

  unfollow(mid, signal) {
    return this.request("unfollow", { mid }, signal);
  }
}
