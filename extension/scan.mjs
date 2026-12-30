import { BiliError, normalizeId } from "./bilibili.mjs";
import { desktop } from "./desktop.mjs";
import { scanBackoff, waitUntil } from "./recovery.mjs";

export const DAY = 86_400_000;
export const INACTIVE_DAYS = [7, 30, 365];
const scanKey = "scan-v1";
const rowKey = "follow-v1-";
const specialScanKey = "special-scan-v1";
const specialRowKey = "special-v1-";
const keysFor = mode => mode === "special"
  ? [specialScanKey, specialRowKey] : [scanKey, rowKey];
const ignoredDynamicTypes = new Set([
  "DYNAMIC_TYPE_NONE", "DYNAMIC_TYPE_LIVE", "DYNAMIC_TYPE_LIVE_RCMD",
  "DYNAMIC_TYPE_AD", "DYNAMIC_TYPE_RECOMMEND"
]);

export async function readSnapshot(mode = "inactive") {
  const [scanKey, rowKey] = keysFor(mode);
  const data = await (desktop?.storage ?? chrome.storage.local).get(null);
  const scan = data[scanKey] ?? null;
  const rows = new Map();
  if (scan) {
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith(rowKey) && value?.scanId === scan.id) rows.set(value.mid, value);
    }
  }
  const sharedCooldownUntil = data[mode === "special" ? "scan-v1" : specialScanKey]?.cooldownUntil;
  return { scan, rows, sharedCooldownUntil };
}

export async function resetSnapshot(account, mode = "inactive") {
  const [scanKey, rowKey] = keysFor(mode);
  const scan = {
    id: crypto.randomUUID(),
    mode,
    owner: account.uid,
    startedAt: Date.now(),
    phase: "list",
    page: 1,
    total: null,
    listComplete: false
  };
  if (desktop) {
    await desktop.storage.reset(scanKey, scan, rowKey);
    return { scan, rows: new Map() };
  }
  const data = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(data).filter(key => key.startsWith(rowKey)));
  await saveSnapshot(scan);
  return { scan, rows: new Map() };
}

export async function saveSnapshot(scan, changes = []) {
  const [scanKey, rowKey] = keysFor(scan.mode);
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
    special: entry.special === 1 || entry.special === true ? true : entry.special === 0 || entry.special === false ? false : null,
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
      await (scan.mode === "special" ? scanSpecialFollowings : scanFollowings)(api, snapshot, {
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

// The dedicated UID endpoint is the membership source of truth. Group-detail
// pages supply display names only; the relation flag from those pages is not
// used to infer special-follow status. Do not operate on a partial scan.
export async function scanSpecialFollowings(api, snapshot, { signal, onProgress, save = saveSnapshot }) {
  const { scan, rows } = snapshot;
  if (scan.mode !== "special") throw new BiliError("请先选择特别关注模式。");
  if (!scan.specialIds) {
    const raw = await api.specialIds(signal);
    const ids = Array.isArray(raw) ? raw.map(normalizeId) : null;
    if (!ids || ids.some(id => !id || id === scan.owner) || new Set(ids).size !== ids.length) {
      throw new BiliError("B 站返回的特别关注名单无法完整确认，请稍后重新扫描。");
    }
    scan.specialIds = ids;
    scan.total = ids.length;
    await save(scan);
    onProgress();
  }
  const wanted = new Set(scan.specialIds);
  while (rows.size < wanted.size) {
    signal?.throwIfAborted();
    const list = await api.specialPage(scan.page, signal);
    if (!Array.isArray(list)) throw new BiliError("B 站返回的特别关注列表格式有变化。");
    const added = [];
    for (const entry of list) {
      const row = normalizeFollow(entry, scan);
      if (!row || !wanted.has(row.mid) || rows.has(row.mid)) continue;
      row.special = true;
      rows.set(row.mid, row);
      added.push(row);
    }
    if (!added.length) {
      throw new BiliError("特别关注名单在扫描中发生变化或分页不完整，请重新扫描。");
    }
    scan.page++;
    await save(scan, added);
    onProgress();
  }
  // A change during enumeration invalidates the snapshot, even when counts match.
  const current = await api.specialIds(signal);
  const ids = Array.isArray(current) ? current.map(normalizeId) : [];
  if (!Array.isArray(current) || ids.length !== wanted.size || new Set(ids).size !== wanted.size
      || ids.some(id => !wanted.has(id))) {
    throw new BiliError("特别关注名单在扫描中发生变化，请重新扫描。");
  }
  scan.listComplete = true;
  scan.phase = "done";
  scan.finishedAt = Date.now();
  await save(scan);
  onProgress();
}

export function specialCandidate(row, scan) {
  return scan?.mode === "special" && scan.phase === "done" && scan.listComplete === true
    && row?.scanId === scan.id && row.special === true && row.specialStatus !== "pending"
    && normalizeId(row.mid) === row.mid
    && Array.isArray(scan.specialIds) && scan.specialIds.includes(row.mid);
}

// Group IDs are decimal strings; reject unexpected negative IDs rather than
// guessing their meaning. 0 (default) is implicit and may be omitted by B站.
function normalizeTags(raw, allowNull = false) {
  if (raw === null && allowNull) return [];
  if (!Array.isArray(raw)) return null;
  const tags = raw.map(tag => typeof tag === "number" && Number.isSafeInteger(tag) ? String(tag) : tag);
  if (tags.some(tag => typeof tag !== "string" || !/^(?:-10|0|[1-9]\d{0,19})$/.test(tag))
      || new Set(tags).size !== tags.length) return null;
  return tags.filter(tag => tag !== "0").sort();
}

function equalTags(a, b) {
  return a !== null && b !== null && a.length === b.length && a.every((tag, index) => tag === b[index]);
}

async function checkedSpecial(api, mid, signal) {
  const relation = await api.relationDetails(mid, signal);
  if (![2, 6].includes(relation?.attribute)) return { attribute: relation?.attribute, valid: false };
  const special = relation.special === 1 || relation.special === true ? true
    : relation.special === 0 || relation.special === false ? false : null;
  const relationTags = normalizeTags(relation.tag, true);
  const tags = normalizeTags(await api.userTags(mid, signal));
  return {
    attribute: relation.attribute, special, tags,
    valid: special !== null && equalTags(relationTags, tags) && special === tags.includes("-10")
  };
}

export async function removeSpecialSelected(api, snapshot, options) {
  const { ids, signal, onProgress, save = saveSnapshot, now = Date.now } = options;
  const { scan, rows } = snapshot;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(mid => !specialCandidate(rows.get(mid), scan))) {
    throw new BiliError("特别关注扫描已变化或含待确认账号。请重新扫描并勾选完整扫描中的账号。");
  }
  const batch = { total: ids.length, removed: 0, skipped: 0, skippedNames: [], pending: null, finished: false };
  scan.batch = batch;
  await save(scan);
  onProgress();

  const skip = async (row, reason) => {
    batch.skipped++;
    if (batch.skippedNames.length < 8) batch.skippedNames.push(row.name + "（" + reason + "）");
    await save(scan, [row]);
    onProgress();
  };

  try {
    for (const mid of ids) {
      signal?.throwIfAborted();
      const row = rows.get(mid);
      const before = await checkedSpecial(api, mid, signal);
      if (before.attribute === 0 || before.attribute === 128) {
        row.special = false;
        delete row.specialStatus;
        await skip(row, "已不再关注");
        continue;
      }
      if (!before.valid) {
        await skip(row, "关注或分组状态待核对");
        continue;
      }
      row.attribute = before.attribute;
      if (!before.special) {
        row.special = false;
        delete row.specialStatus;
        await skip(row, "已是普通关注");
        continue;
      }
      const tags = before.tags.filter(tag => tag !== "-10");
      signal?.throwIfAborted();
      row.specialStatus = "pending";
      batch.pending = row.name;
      await save(scan, [row]);
      onProgress();
      signal?.throwIfAborted();
      // Only replace this member's tag set. Preserve every custom tag; never
      // unfollow/refollow or delete/move a whole group.
      await api.removeSpecial(mid, tags.length ? tags : ["0"], signal);
      // Do not claim success on a write acknowledgement. Finish the in-flight
      // verification even when the user presses Stop; no further write follows.
      const after = await checkedSpecial(api, mid);
      if (!after.valid || after.special || after.attribute !== before.attribute || !equalTags(tags, after.tags)) {
        throw new BiliError("操作结果待确认，已停止后续处理。请在 B 站核对该账号的关注关系和分组，并重新扫描后再选择。工具不会自动重试。");
      }
      row.special = false;
      row.specialStatus = "done";
      batch.pending = null;
      batch.removed++;
      await save(scan, [row]);
      onProgress();
    }
  } catch (error) {
    if (error.kind === "throttled") {
      scan.cooldownUntil = Math.max(now() + scanBackoff[0], error.retryAt ?? 0);
    }
    throw error;
  } finally {
    batch.finished = true;
    await save(scan);
  }
}
