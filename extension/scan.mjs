import { BiliError, normalizeId } from "./bilibili.mjs";
import { desktop } from "./desktop.mjs";
import { scanBackoff, waitUntil } from "./recovery.mjs";

export const DAY = 86_400_000;
export const INACTIVE_DAYS = [7, 30, 365];
const scanKey = "scan-v1";
const rowKey = "follow-v1-";
const ignoredDynamicTypes = new Set([
  "DYNAMIC_TYPE_NONE", "DYNAMIC_TYPE_LIVE", "DYNAMIC_TYPE_LIVE_RCMD",
  "DYNAMIC_TYPE_AD", "DYNAMIC_TYPE_RECOMMEND"
]);

export async function readSnapshot() {
  const data = await (desktop?.storage ?? chrome.storage.local).get(null);
  const scan = data[scanKey] ?? null;
  const rows = new Map();
  if (scan) {
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith(rowKey) && value?.scanId === scan.id) rows.set(value.mid, value);
    }
  }
  return { scan, rows };
}

export async function resetSnapshot(account) {
  const scan = {
    id: crypto.randomUUID(),
    owner: account.uid,
    startedAt: Date.now(),
    phase: "list",
    page: 1,
    total: null,
    listComplete: false
  };
  if (desktop) {
    await desktop.storage.reset(scanKey, scan);
    return { scan, rows: new Map() };
  }
  const data = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(data).filter(key => key.startsWith(rowKey)));
  await saveSnapshot(scan);
  return { scan, rows: new Map() };
}

export async function saveSnapshot(scan, changes = []) {
  const update = { [scanKey]: scan };
  for (const row of changes) update[rowKey + row.mid] = row;
  await (desktop?.storage ?? chrome.storage.local).set(update);
}

export function daysSince(activity) {
  return Math.max(0, Math.floor((activity.checkedAt - activity.lastAt) / DAY));
}

function visibleInResults(row) {
  return row.removal !== "removed" && row.removal !== "gone";
}

export function matchesFilter(row, days, onlyOneWay) {
  return visibleInResults(row) && row.activity?.kind === "known"
    && daysSince(row.activity) >= days && (!onlyOneWay || row.attribute === 2);
}

export function reviewReason(row, days, onlyOneWay) {
  if (!visibleInResults(row) || (onlyOneWay && row.attribute === 6)) return "";
  if (row.activity?.kind === "unknown") return row.activity.reason;
  if (onlyOneWay && row.attribute === null && row.activity?.kind === "known"
      && daysSince(row.activity) >= days) return "互关状态待核对";
  return "";
}

// Only explicitly selected rows may be submitted from the review view.
// An unknown update time is not proof of inactivity; the confirmation says so.
export function batchCandidate(row, days, onlyOneWay, view = "matched") {
  if (view === "matched") return matchesFilter(row, days, onlyOneWay);
  if (view === "review") return Boolean(reviewReason(row, days, onlyOneWay));
  return false;
}

function publishedAt(epoch, latestAllowed) {
  const seconds = typeof epoch === "number" || typeof epoch === "string" ? Number(epoch) : NaN;
  const stamp = seconds * 1000;
  return Number.isFinite(stamp) && stamp > 0 && stamp <= latestAllowed ? stamp : null;
}

function hasRecentUpdate(record) {
  return record && Date.now() - record.lastAt < INACTIVE_DAYS[0] * DAY;
}

function newer(previous, record) {
  return !previous || record.lastAt > previous.lastAt ? record : previous;
}

async function readDynamics(api, mid, signal) {
  let latest = null;
  let incomplete = false;
  let offset = "";

  for (let page = 0; page < 4; page++) {
    signal?.throwIfAborted();
    const timeline = await api.dynamics(mid, offset, signal);
    if (timeline?.more !== true && timeline?.more !== false) return { latest, incomplete: true };
    const items = timeline.items ?? (timeline.more === false ? [] : null);
    if (!Array.isArray(items)) return { latest, incomplete: true };

    let hasDatedEntry = false;
    for (const entry of items) {
      if (ignoredDynamicTypes.has(entry?.type)) continue;
      const author = normalizeId(entry?.mid);
      if (author && author !== mid) continue;
      const time = publishedAt(entry?.published, Date.now() + 5 * 60_000);
      if (!author || !time || typeof entry.type !== "string" || entry.visible === false) {
        incomplete = true;
        continue;
      }
      const source = entry.type === "DYNAMIC_TYPE_AV" ? "视频投稿" : "动态";
      latest = newer(latest, { lastAt: time, source });
      if (!entry.pinned) hasDatedEntry = true;
    }

    if (hasRecentUpdate(latest) || hasDatedEntry || !timeline.more) return { latest, incomplete };
    if (typeof timeline.offset !== "string" || !timeline.offset || timeline.offset === offset) break;
    offset = timeline.offset;
  }
  return { latest, incomplete: true };
}

async function readVideos(api, mid, signal) {
  const data = await api.videos(mid, signal);
  if (data?.total === 0 && data.archives == null) return { latest: null, incomplete: false };
  if (!Array.isArray(data?.archives)) return { latest: null, incomplete: true };
  if (!data.archives.length) return { latest: null, incomplete: data.total !== 0 };

  let latest = null;
  let incomplete = false;
  for (const entry of data.archives) {
    const time = publishedAt(entry?.published, Date.now() + 5 * 60_000);
    if (time) latest = newer(latest, { lastAt: time, source: "视频投稿" });
    else incomplete = true;
  }
  return { latest, incomplete };
}

async function readActivitySource(read, api, mid, signal) {
  try {
    return await read(api, mid, signal);
  } catch (error) {
    if (error.kind !== "unavailable") throw error;
    return { latest: null, incomplete: true };
  }
}

export async function checkActivity(api, mid, signal) {
  const timeline = await readActivitySource(readDynamics, api, mid, signal);
  if (hasRecentUpdate(timeline.latest)) {
    return { kind: "recent", checkedAt: Date.now() };
  }

  const videos = await readActivitySource(readVideos, api, mid, signal);
  if (hasRecentUpdate(videos.latest)) {
    return { kind: "recent", checkedAt: Date.now() };
  }

  const checkedAt = Date.now();
  if (timeline.incomplete || videos.incomplete) {
    return { kind: "unknown", checkedAt, reason: "动态或投稿时间未能确认" };
  }
  const latest = videos.latest ? newer(timeline.latest, videos.latest) : timeline.latest;
  return latest
    ? { kind: "known", checkedAt, ...latest }
    : { kind: "unknown", checkedAt, reason: "没有可见的动态或投稿" };
}

function normalizeFollow(entry, scan) {
  const mid = normalizeId(entry?.mid);
  if (!mid || mid === scan.owner) return null;
  const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 120) : "";
  return {
    scanId: scan.id, mid, name: name || "UID " + mid,
    attribute: [2, 6].includes(entry.attribute) ? entry.attribute : null,
    activity: null
  };
}

export async function scanFollowings(api, snapshot, { signal, onProgress, save = saveSnapshot }) {
  const { scan, rows } = snapshot;
  while (scan.phase === "list") {
    signal?.throwIfAborted();
    const page = await api.follows(scan.page, signal);
    if (!Number.isSafeInteger(page?.total) || page.total < 0
        || (!Array.isArray(page.list) && page.list != null)) {
      throw new BiliError("B 站返回的关注列表格式有变化，暂时无法继续读取。");
    }

    const added = [];
    for (const entry of page.list ?? []) {
      const row = normalizeFollow(entry, scan);
      if (!row || rows.has(row.mid)) continue;
      rows.set(row.mid, row);
      added.push(row);
    }

    scan.total = page.total;
    scan.page++;
    if (rows.size >= scan.total || added.length === 0) {
      scan.listComplete = rows.size === scan.total;
      scan.phase = "activity";
    }
    await save(scan, added);
    onProgress();
  }

  for (const row of rows.values()) {
    if (row.activity) continue;
    signal?.throwIfAborted();
    row.activity = await checkActivity(api, row.mid, signal);
    await save(scan, [row]);
    onProgress();
  }

  scan.phase = "done";
  scan.finishedAt = Date.now();
  await save(scan);
}

export async function scanWithRecovery(api, snapshot, options) {
  const { signal, onProgress, save = saveSnapshot, wait = waitUntil, now = Date.now } = options;
  const { scan } = snapshot;
  let attempts = 0;

  while (true) {
    const cooldown = scan.cooldownUntil;
    if (cooldown) {
      await wait(cooldown, signal);
      signal?.throwIfAborted();
      delete scan.cooldownUntil;
      await save(scan);
      api.slowScanReads();
      onProgress();
    }

    try {
      if (cooldown && (await api.identify(signal)).uid !== scan.owner) {
        throw new BiliError("B 站已切换账号。请重新连接后为当前账号选择扫描。", "account");
      }
      await scanFollowings(api, snapshot, {
        signal, save,
        onProgress: () => {
          attempts = 0;
          onProgress();
        }
      });
      return;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.kind !== "throttled") throw error;
      const delay = scanBackoff[attempts];
      if (delay === undefined) {
        if (error.retryAt > now()) {
          scan.cooldownUntil = error.retryAt;
          await save(scan);
        }
        throw new BiliError("B 站仍在限流，已保存进度。请稍后点「继续扫描」。", "throttled");
      }
      attempts++;
      scan.cooldownUntil = Math.max(now() + delay, error.retryAt ?? 0);
      await save(scan);
      onProgress();
    }
  }
}

export async function unfollowSelected(api, snapshot, options) {
  const { ids, days, onlyOneWay, view = "matched", signal, onProgress, save = saveSnapshot } = options;
  const { scan, rows } = snapshot;
  // Reject stale, duplicate or invalid selections before performing any writes.
  if (!scan || new Set(ids).size !== ids.length || ids.some(mid => {
    const row = rows.get(mid);
    return !row || !batchCandidate(row, days, onlyOneWay, view);
  })) throw new BiliError("筛选结果已变化。请重新勾选本次要取关的账号。");
  const batch = {
    total: ids.length, removed: 0, skipped: 0, skippedNames: [],
    pending: null, finished: false
  };
  scan.batch = batch;
  await save(scan);
  onProgress();

  async function skip(row, reason) {
    batch.skipped++;
    if (batch.skippedNames.length < 8) batch.skippedNames.push(row.name + "（" + reason + "）");
    await save(scan, [row]);
    onProgress();
  }

  try {
    for (const mid of ids) {
      signal?.throwIfAborted();
      const row = rows.get(mid);
      if (!row || !batchCandidate(row, days, onlyOneWay, view)) {
        throw new BiliError("筛选结果已变化。请重新勾选本次要取关的账号。");
      }

      const attribute = await api.relation(mid, signal);
      if (attribute === 0 || attribute === 128) {
        row.removal = "gone";
        await skip(row, "已不再关注");
        continue;
      }
      row.attribute = [2, 6].includes(attribute) ? attribute : null;
      if (row.attribute === null || (onlyOneWay && row.attribute === 6)) {
        await skip(row, row.attribute === 6 ? "已互关" : "关系待核对");
        continue;
      }
      if (Date.now() - row.activity.checkedAt >= 60 * 60_000) {
        row.activity = await checkActivity(api, mid, signal);
        // A review selection explicitly accepts an unknown activity time,
        // but never a known recent update or an unverified follow relationship.
        if (!matchesFilter(row, days, onlyOneWay)
            && !(view === "review" && row.activity.kind === "unknown")) {
          await skip(row, "更新时间已变化或待核对");
          continue;
        }
      }

      signal?.throwIfAborted();
      const previous = row.removal;
      row.removal = "pending";
      batch.pending = row.name;
      await save(scan, [row]);
      onProgress();
      try {
        await api.unfollow(mid, signal);
      } catch (error) {
        if (error.name === "AbortError") {
          if (previous) row.removal = previous;
          else delete row.removal;
          batch.pending = null;
        }
        await save(scan, [row]);
        throw error;
      }
      row.removal = "removed";
      batch.pending = null;
      batch.removed++;
      await save(scan, [row]);
      onProgress();
    }
  } finally {
    batch.finished = true;
    await save(scan);
  }
}
