import { signQuery } from "./wbi.mjs";

export const sourcePatterns = ["https://space.bilibili.com/*", "https://www.bilibili.com/*"];
const platformLimits = new Set([-352, -401, -412, -509, -799, -688, 429, 22014, 4128002]);
const unavailableActivity = new Set([404, -404, -403, 4101142, 4101152, 4800021]);

export class BiliError extends Error {
  constructor(message, kind = "service") {
    super(message);
    this.kind = kind;
  }
}

export function normalizeId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

export async function findSourceTab() {
  const inWindow = await chrome.tabs.query({ url: sourcePatterns, currentWindow: true });
  const candidates = inWindow.length ? inWindow : await chrome.tabs.query({ url: sourcePatterns });
  const space = candidates.find(tab => tab.url?.startsWith("https://space.bilibili.com/"));
  return (space ?? candidates[0])?.id ?? null;
}

function waitUntil(timestamp, signal) {
  signal?.throwIfAborted();
  const remaining = timestamp - Date.now();
  if (remaining <= 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, remaining);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// Chrome serializes this function and runs it in the Bilibili tab's isolated world.
// It has no access to this module's variables and never returns cookie values.
async function requestInPage(operation, payload) {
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
    if (!response.ok) return { status: response.status };
    const body = await response.json();
    const result = { status: response.status, code: body.code, message: body.message };
    if (body.data?.v_voucher) return { ...result, problem: "limit" };

    // Keep only the fields the extension needs to do its work.
    const data = body.data;
    if (operation === "account") {
      result.data = { isLogin: data?.isLogin, mid: data?.mid, name: data?.uname, images: data?.wbi_img };
    } else if (operation === "follows") {
      result.data = {
        total: data?.total,
        list: Array.isArray(data?.list) ? data.list.map(item => ({
          mid: item?.mid, name: item?.uname, attribute: item?.attribute
        })) : data?.list
      };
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
      result.data = { attribute: data?.attribute };
    }
    return result;
  } catch {
    return { problem: "network" };
  }
}

function responseData(reply, operation) {
  if (reply?.problem === "tab" || !reply) {
    throw new BiliError("请保留已登录的 B 站网页，再回到扩展继续。", "tab");
  }
  if (reply.problem === "account") {
    throw new BiliError("当前 B 站账号与扫描账号不同，或登录已失效。", "account");
  }
  if (reply.problem === "login" || reply.status === 401 || [-101, -111].includes(reply.code)) {
    throw new BiliError("请在 B 站重新登录，再回到扩展继续。", "account");
  }
  if (reply.problem === "network") {
    throw new BiliError("连接 B 站失败或请求超时。请检查网页能否正常打开，再继续。", "network");
  }
  if (reply.problem === "limit" || [403, 412, 429].includes(reply.status)
      || platformLimits.has(reply.code) || /频繁|频率|风控|验证码|安全验证|请求过多/.test(reply.message ?? "")) {
    throw new BiliError("B 站限制了请求或要求验证。请在官网检查提示，稍后可继续。", "limit");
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
    this.owner = null;
    this.images = null;
  }

  async request(operation, payload = {}, signal) {
    await waitUntil(this.nextRequestAt, signal);
    signal?.throwIfAborted();
    this.nextRequestAt = Date.now() + (operation === "unfollow" ? 1600 : 800);
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: this.tabId },
        func: requestInPage,
        args: [operation, { ...payload, owner: this.owner }]
      });
    } catch {
      throw new BiliError("B 站标签页已关闭、离开本站或无法访问。打开 B 站后可继续。", "tab");
    }
    return responseData(results[0]?.result, operation);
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
