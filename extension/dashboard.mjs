import { BiliError, connectToBili } from "./bilibili.mjs";
import { desktop } from "./desktop.mjs";
import {
  batchCandidate, daysSince, matchesFilter, readSnapshot, resetSnapshot,
  reviewReason, scanWithRecovery, unfollowSelected, specialCandidate, removeSpecialSelected
} from "./scan.mjs";

const pageSize = 20;
const loginUrl = "https://passport.bilibili.com/login";
const $ = id => document.getElementById(id);
const daysInputs = [...document.querySelectorAll("input[name=days]")];
const modeButtons = [...document.querySelectorAll("[data-mode]")];
const viewButtons = [...document.querySelectorAll("[data-view]")];
const num = new Intl.NumberFormat("zh-CN");
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeZone: "Asia/Shanghai" });
const compactDate = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone: "Asia/Shanghai" });
const dateTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Shanghai"
});

let account = null;
let snapshot = { scan: null, rows: new Map() };
let connecting = false;
let lastConnect = 0;
let active = null;
let notice = null;
let view = "matched";
let mode = "inactive";
const isSpecial = () => mode === "special";
let page = 1;
let shown = [];
let selectable = [];
let pageCount = 1;
let confirmed = null;
let cooldownClock = null;
const selected = new Set();

function visibleScan() {
  return snapshot.scan?.owner === account?.uid && (snapshot.scan?.mode ?? "inactive") === mode ? snapshot.scan : null;
}

function options() {
  return {
    days: Number(daysInputs.find(input => input.checked).value),
    onlyOneWay: $("only-one-way").checked
  };
}

function canSelect() {
  return account && !active && !connecting && !cooldownSeconds()
    && (!isSpecial() || visibleScan()?.listComplete === true && visibleScan()?.phase === "done");
}

function cooldownSeconds() {
  const deadline = Math.max(snapshot.scan?.cooldownUntil ?? 0, snapshot.sharedCooldownUntil ?? 0);
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : 0;
}

function formatCooldown(seconds) {
  const minutes = Math.floor(seconds / 60);
  return (minutes ? num.format(minutes) + " 分 " : "") + (seconds % 60) + " 秒";
}

function updateCooldownClock() {
  if (cooldownClock !== null || !cooldownSeconds()) return;
  cooldownClock = setInterval(() => {
    if (cooldownSeconds()) {
      const scan = visibleScan();
      renderTask(scan, scan ? [...snapshot.rows.values()] : []);
      return;
    }
    clearInterval(cooldownClock);
    cooldownClock = null;
    render();
    if (!account) void refreshAccount();
  }, 1000);
}

function showNotice(text, warning = false) {
  notice = text ? { text, warning } : null;
}

function setAccount(next) {
  if (next?.uid !== account?.uid) {
    selected.clear();
    page = 1;
  }
  account = next;
}

function batchSummary(batch) {
  const awaiting = batch.pending ? 1 : 0;
  const left = batch.total - batch.removed - batch.skipped - awaiting;
  const sections = ["成功 " + num.format(batch.removed), "跳过 " + num.format(batch.skipped)];
  if (awaiting) sections.push("待确认 " + batch.pending);
  if (left > 0) sections.push("未处理 " + num.format(left));
  return sections.join(" · ");
}

function renderTask(scan, rows) {
  const done = rows.filter(row => row.activity).length;
  const batch = active?.ready && active.mode === "batch" ? scan?.batch : null;
  const cooling = cooldownSeconds();
  const pending = active?.controller.signal.aborted;
  let title, detail, count = "", max = 0, progress = 0;

  if (active?.mode === "batch") {
    title = isSpecial()
      ? active.controller.signal.aborted ? "正在停止取消特别关注" : "正在批量取消特别关注"
      : active.controller.signal.aborted ? "正在停止取关" : "正在批量取关";
    detail = batch ? batchSummary(batch) : "正在核对当前 B 站账号。";
    if (batch) {
      max = batch.total;
      progress = batch.removed + batch.skipped;
      count = `${num.format(progress)} / ${num.format(max)}`;
    }
  } else if (connecting) {
    title = "正在连接 B 站";
    detail = desktop ? "正在检查本机登录状态。" : "请保留已登录的 B 站网页。";
  } else if (!account) {
    title = "尚未连接 B 站";
    detail = desktop ? "在 B 站官网完成登录后，点「返回助手并检查登录」。"
      : "打开已登录的 B 站网页，再回到此页检查登录。";
  } else if (!scan) {
    title = active ? "正在读取关注列表" : "准备扫描";
    detail = "扫描较多账号时，可以暂停并从进度处继续。";
  } else if (scan.phase === "list") {
    title = active ? "正在读取关注列表" : "关注列表读取暂停";
    max = scan.total ?? 0;
    progress = rows.length;
    count = num.format(progress) + (scan.total === null ? " 个" : " / " + num.format(max));
    detail = isSpecial() ? "正在读取当前账号的特别关注，不检查停更。" : "正在分页读取当前账号的关注。";
    if (!active) detail = "关注列表进度已保存在本机。";
  } else {
    if (scan.phase === "done") title = scan.listComplete ? "扫描完成" : "已扫描可读取的关注";
    else title = active ? "正在检查更新时间" : "扫描已暂停";
    if (active?.controller.signal.aborted) title = "正在暂停扫描";
    max = rows.length;
    progress = isSpecial() ? rows.length : done;
    count = `${num.format(progress)} / ${num.format(rows.length)} 个`;
    if (!scan.listComplete) {
      detail = `B 站报告 ${num.format(scan.total)} 个关注，本次读到 ${num.format(rows.length)} 个。`;
    } else if (active) {
      detail = desktop ? "扫描进度会自动保存在本机。" : "保留此页和 B 站网页，扫描进度会自动保存。";
    } else if (scan.phase === "done") {
      detail = "完成于 " + dateTime.format(scan.finishedAt);
    } else {
      detail = "继续扫描会从上次保存的位置开始。";
    }
  }

  if (cooling && active?.mode !== "batch") {
    const willContinue = active?.mode === "scan" && !pending;
    const remaining = formatCooldown(cooling);
    title = willContinue ? "B 站限流 · 等待自动续扫" : "B 站限流冷却中";
    const action = willContinue ? "从原位置自动继续" : account ? "可手动继续扫描" : "可检查登录";
    detail = `约 ${remaining}后${action}。`;
  }

  $("task-title").textContent = title;
  $("task-count").textContent = count;
  $("task-detail").textContent = detail;
  $("task-progress").hidden = max <= 0;
  $("task-progress").max = Math.max(1, max);
  $("task-progress").value = progress;

  $("scan-button").disabled = connecting || !!pending || (!active && cooling > 0);
  $("scan-button").textContent = active?.mode === "batch" ? isSpecial() ? "停止取消特别关注" : "停止取关"
    : active ? "暂停扫描"
    : !account ? (desktop ? "去 B 站登录" : "检查登录")
    : !scan ? isSpecial() ? "扫描特别关注" : "开始扫描"
    : scan.phase === "done" ? "重新扫描" : "继续扫描";
  $("restart").hidden = scan ? scan.phase === "done" || !!active : !desktop || !!account;
  $("restart").textContent = !account && desktop ? "检查登录" : "重新扫描";
  $("restart").disabled = connecting || cooling > 0;
  const previousBatch = !batch && !active ? scan?.batch : null;
  const previousText = previousBatch
    ? (previousBatch.finished && !previousBatch.pending ? "上次" + (isSpecial() ? "取消特别关注 " : "取关 ") : "上次" + (isSpecial() ? "取消特别关注待确认 " : "取关中断 ")) + batchSummary(previousBatch)
    : "";
  const skipped = previousBatch?.skippedNames?.length
    ? "。" + previousBatch.skippedNames.join("、") : "";
  const locked = isSpecial() && !active ? rows.filter(row => row.special === true && row.specialStatus === "pending").length : 0;
  const lockedText = locked ? `有 ${num.format(locked)} 个操作结果待确认的账号不可再次勾选，请核对后重新扫描。` : "";
  $("notice").hidden = !notice && !previousText && !lockedText;
  $("notice").textContent = [notice?.text, previousText ? previousText + skipped : "", lockedText].filter(Boolean).join(" ");
  $("notice").classList.toggle("warning", notice?.warning === true || !!previousBatch?.pending || !!locked);
}

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value != null) element.textContent = value;
  return element;
}

function personCell(row) {
  const person = node("div", "person");
  const initial = node("span", "initial", Array.from(row.name)[0] ?? "·");
  initial.setAttribute("aria-hidden", "true");
  const who = node("span");
  const link = node("a", "", row.name);
  link.href = "https://space.bilibili.com/" + row.mid;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = "打开 " + row.name + " 的 B 站空间";
  who.append(link, node("small", "cell-subtext", "UID " + row.mid));
  person.append(initial, who);
  return person;
}

function rowElement(row, reason) {
  const element = node("tr");
  const checkCell = node("td", "check-cell");
  const check = node("input");
  check.type = "checkbox";
  check.dataset.mid = row.mid;
  check.setAttribute("aria-label", "选择 " + row.name);
  checkCell.append(check);
  const who = node("td");
  who.append(personCell(row));

  const age = node("td");
  const updated = node("td", "latest-column");
  if (isSpecial()) {
    age.append(node("strong", "age", "特别关注"));
    updated.append(node("span", "", row.specialStatus === "pending" ? "待确认 · 重新扫描后才可选择" : "保留原关注关系及其它分组"));
  } else {
    const ageLabel = row.activity.kind === "known" ? num.format(daysSince(row.activity)) + " 天" : "—";
    age.append(node("strong", "age", ageLabel));
    if (row.activity.kind === "known") {
      const dateLabel = date.format(row.activity.lastAt);
      updated.append(node("time", "", dateLabel));
      const time = updated.firstElementChild;
      time.dateTime = new Date(row.activity.lastAt).toISOString();
      time.title = dateTime.format(row.activity.lastAt);
      updated.append(node("small", "cell-subtext", reason || row.activity.source));
      age.append(node("small", "cell-subtext mobile-update", reason || compactDate.format(row.activity.lastAt)));
    } else {
      updated.append(node("span", "review-message", reason));
      age.append(node("small", "cell-subtext mobile-update review-message", reason));
    }
  }
  const relation = node("td");
  const relationName = row.attribute === 2 ? "单向关注" : row.attribute === 6 ? "互关" : "待核对";
  relation.append(node("span", row.attribute === 6 ? "relationship mutual" : "relationship", relationName));
  if (isSpecial() && row.specialStatus === "pending") relation.append(node("small", "cell-subtext pending", "结果待确认"));
  if (row.removal === "pending") relation.append(node("small", "cell-subtext pending", "上次取关结果待确认"));
  element.append(checkCell, who, age, updated, relation);
  return element;
}

function renderSelection() {
  const enabled = !!canSelect();
  const eligible = new Set(selectable.map(row => row.mid));
  const eligiblePage = shown.filter(row => eligible.has(row.mid));
  const pageSelection = eligiblePage.filter(row => selected.has(row.mid)).length;
  const pageCheck = $("select-page");
  pageCheck.disabled = !enabled || eligiblePage.length === 0;
  pageCheck.checked = eligiblePage.length > 0 && pageSelection === eligiblePage.length;
  pageCheck.indeterminate = pageSelection > 0 && pageSelection < eligiblePage.length;
  for (const checkbox of $("rows").querySelectorAll("input[data-mid]")) {
    checkbox.disabled = !enabled || !eligible.has(checkbox.dataset.mid);
    checkbox.checked = selected.has(checkbox.dataset.mid);
    checkbox.closest("tr").classList.toggle("is-selected", checkbox.checked);
  }

  $("select-all").disabled = !enabled || selectable.length === 0;
  $("select-all").textContent = selectable.length > 0 && selected.size === selectable.length
    ? "取消全选" : "全选筛选结果";
  $("batch-button").disabled = !enabled || selected.size === 0;
  $("batch-button").textContent = (isSpecial() ? "批量取消特别关注" : "批量取关") + (selected.size ? `（${num.format(selected.size)}）` : "");
}

function renderResults(scan, rows) {
  const { days, onlyOneWay } = options();
  const review = new Map();
  const candidates = [];
  const specials = isSpecial() ? rows.filter(row => row.special === true && row.scanId === scan?.id) : [];
  for (const row of isSpecial() ? [] : rows) {
    if (matchesFilter(row, days, onlyOneWay)) candidates.push(row);
    const reason = reviewReason(row, days, onlyOneWay);
    if (reason) review.set(row, reason);
  }
  candidates.sort((a, b) => a.activity.lastAt - b.activity.lastAt);

  const query = $("search").value.trim().toLocaleLowerCase("zh-CN");
  const contains = row => !query || row.name.toLocaleLowerCase("zh-CN").includes(query) || row.mid.includes(query);
  const results = (isSpecial() ? specials : view === "matched" ? candidates : [...review.keys()]).filter(contains);
  selectable = isSpecial() ? results.filter(row => specialCandidate(row, scan)) : results;
  // Remove selections that are no longer in the current view/search after a refresh.
  const eligibleIds = new Set(selectable.map(row => row.mid));
  for (const mid of selected) if (!eligibleIds.has(mid)) selected.delete(mid);
  pageCount = Math.max(1, Math.ceil(results.length / pageSize));
  page = Math.min(page, pageCount);
  shown = results.slice((page - 1) * pageSize, page * pageSize);

  $("special-number").textContent = num.format(specials.length);
  $("result-detail").textContent = isSpecial() ? "仅取消特别关注；不会取关、取消互关或删除自定义分组。" : view === "matched"
    ? "按最近可见的动态或视频投稿计算，门槛为 " + days + " 天。"
    : "这里的更新时间或关注关系尚未核实。请自行核对后勾选，支持批量取关。";
  $("matches-count").textContent = num.format(candidates.length);
  $("review-count").textContent = num.format(review.size);
  viewButtons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
  $("rows").replaceChildren(...shown.map(row => rowElement(row, review.get(row))));
  $("search").disabled = !scan;
  $("search").value = scan ? $("search").value : "";
  $("table-wrap").hidden = shown.length === 0;
  $("empty").hidden = shown.length > 0;
  $("pagination").hidden = shown.length === 0;
  $("visible-count").textContent = `第 ${num.format((page - 1) * pageSize + 1)}–${num.format((page - 1) * pageSize + shown.length)} 条，共 ${num.format(results.length)} 条`;
  $("page-number").textContent = `${page} / ${pageCount}`;
  $("next").disabled = page >= pageCount;
  $("previous").disabled = page <= 1;

  let emptyTitle = "还没有扫描结果";
  let emptyDetail = isSpecial() ? "登录 B 站后，点「扫描特别关注」。"
    : account ? "点「开始扫描」读取你的关注列表。" : "登录 B 站后，点「开始扫描」。";
  if (query) {
    emptyTitle = "没有匹配的账号";
    emptyDetail = "可以试试其他昵称或 UID。";
  } else if (active?.mode === "scan") {
    emptyTitle = "结果会陆续显示";
    emptyDetail = isSpecial() ? "正在读取特别关注名单，完整扫描后可勾选。" : "正在读取关注列表或检查更新。";
  } else if (scan) {
    emptyTitle = isSpecial() ? "暂无特别关注账号" : view === "matched" ? "暂无符合条件的账号" : "暂无待核对账号";
    emptyDetail = scan.phase === "done"
      ? isSpecial() ? "如需核实最新名单，请重新扫描。" : "可调整停更时长或互关开关。"
      : "继续扫描以检查剩余关注。";
  }
  $("empty-title").textContent = emptyTitle;
  $("empty-detail").textContent = emptyDetail;
  renderSelection();
}

function render() {
  const scan = visibleScan();
  const rows = scan ? [...snapshot.rows.values()] : [];
  $("account-button").classList.toggle("connected", !!account);
  $("account-name").textContent = account?.name || (connecting ? "连接 B 站中" : desktop ? "去 B 站登录" : "打开 B 站");
  $("account-button").title = account ? "打开我的 B 站关注页" : "打开 B 站登录";
  modeButtons.forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    button.disabled = Boolean(active || connecting);
  });
  $("intro-detail").textContent = isSpecial() ? "扫描特别关注，保留关注关系、互关与其它分组。" : "筛出长时间没更新的账号，勾选你想取关的人。";
  $("inactive-rules").hidden = isSpecial();
  $("special-rules").hidden = !isSpecial();
  $("inactive-views").hidden = isSpecial();
  $("special-count").hidden = !isSpecial();
  $("age-heading").textContent = isSpecial() ? "状态" : "停更时间";
  $("latest-heading").textContent = isSpecial() ? "处理方式" : "最近更新";
  $("only-one-way").disabled = active?.mode === "batch";
  daysInputs.forEach(input => { input.disabled = active?.mode === "batch"; });
  renderTask(scan, rows);
  renderResults(scan, rows);
  updateCooldownClock();
}

async function refreshAccount() {
  if (active || connecting) return;
  connecting = true;
  render();
  try {
    snapshot = await readSnapshot(mode);
    if (cooldownSeconds()) return;
    const { currentAccount } = await connectToBili();
    setAccount(currentAccount);
    if (notice?.connection) showNotice(null);
  } catch (error) {
    setAccount(null);
    if (desktop && error.kind === "account") {
      showNotice(null);
    } else {
      showNotice(error.message, error.kind !== "account" && error.kind !== "tab");
      notice.connection = true;
    }
  } finally {
    connecting = false;
    lastConnect = Date.now();
    render();
  }
}

async function operate(operationMode, task) {
  if (!account || connecting || active) return;
  const expected = account.uid;
  const controller = new AbortController();
  active = { mode: operationMode, controller, ready: false };
  showNotice(null);
  render();
  try {
    await navigator.locks.request("bili-follow-cleaner", { ifAvailable: true }, async lock => {
      if (!lock) throw new BiliError(desktop ? "助手正在处理另一项操作，请稍后再试。"
        : "另一个扩展页面正在操作。请回到那个页面查看进度。");
      snapshot = await readSnapshot(mode);
      if (cooldownSeconds()) throw new BiliError("请等 B 站限流冷却结束后再继续。", "throttled");
      const { api, currentAccount } = await connectToBili(controller.signal);
      setAccount(currentAccount);
      if (currentAccount.uid !== expected) {
        throw new BiliError("B 站已切换账号。请为当前账号选择扫描或取关操作。", "changed");
      }
      controller.signal.throwIfAborted();
      await task(api, controller.signal);
    });
  } catch (error) {
    if (error.name === "AbortError") {
      showNotice(operationMode === "batch" ? (isSpecial() ? "本批取消特别关注已停止。" : "本批取关已停止。")
        : cooldownSeconds() ? "自动续扫已取消。冷却结束后可手动继续。" : "扫描已暂停，可以随时继续。");
    } else {
      if (["account", "tab", "sleeping", "permission"].includes(error.kind)) setAccount(null);
      showNotice(error.message || "操作遇到错误，请重试。", true);
    }
    snapshot = await readSnapshot(mode).catch(() => snapshot);
  } finally {
    active = null;
    lastConnect = Date.now();
    render();
  }
}

function changedFilter() {
  selected.clear();
  page = 1;
  render();
}

function beginScan(forceNew) {
  selected.clear();
  view = "matched";
  page = 1;
  return operate("scan", async (api, signal) => {
    const scan = visibleScan();
    if (forceNew || !scan || scan.phase === "done") snapshot = await resetSnapshot(account, mode);
    render();
    await scanWithRecovery(api, snapshot, { signal, onProgress: render });
  });
}

function previewBatch() {
  if (!canSelect() || !selected.size) return;
  const chosen = selectable.filter(row => selected.has(row.mid));
  if (!chosen.length) return;
  const criteria = options();
  confirmed = { ...criteria, mode, view, owner: account.uid, scanId: visibleScan()?.id, ids: chosen.map(row => row.mid) };
  $("confirm-title").textContent = isSpecial() ? "确认取消特别关注" : "确认取关";
  $("confirm-detail").textContent = isSpecial()
    ? `将逐个取消勾选的 ${num.format(chosen.length)} 个账号的特别关注。关注、互关与其它分组保持原样。每次操作前后均重新核对。`
    : `将逐个取关你勾选的 ${num.format(chosen.length)} 个账号。`
    + (view === "review" ? " 这些账号的更新时间或关注关系尚不明确，不代表已停更。请核对名单后再确认；取关前仍会检查关注关系。" : "");
  $("confirm-names").replaceChildren(...chosen.map(row => node("li", "", row.name + " · " + row.mid)));
  $("confirm-button").textContent = `${isSpecial() ? "确认取消特别关注" : "确认取关"}（${num.format(chosen.length)}）`;
  const dialog = $("confirm-dialog");
  dialog.returnValue = "";
  dialog.showModal();
}

function finishConfirmation() {
  const choice = confirmed;
  confirmed = null;
  if (!choice || $("confirm-dialog").returnValue !== "confirm") return;
  if (!canSelect() || choice.mode !== mode || choice.owner !== account.uid || choice.scanId !== visibleScan()?.id) {
    showNotice("账号或扫描列表已变化。请重新勾选本次要处理的账号。", true);
    render();
    return;
  }
  selected.clear();
  void operate("batch", async (api, signal) => {
    if (choice.mode !== mode || choice.scanId !== visibleScan()?.id || choice.owner !== account.uid || choice.ids.some(mid => {
      const row = snapshot.rows.get(mid);
      return !row || !(isSpecial() ? specialCandidate(row, visibleScan()) : batchCandidate(row, choice.days, choice.onlyOneWay, choice.view));
    })) throw new BiliError("列表已发生变化。请重新勾选本次要处理的账号。");
    await (isSpecial() ? removeSpecialSelected : unfollowSelected)(api, snapshot, {
      ...choice, signal, onProgress: () => { active.ready = true; render(); }
    });
  });
}

$("scan-button").addEventListener("click", () => {
  if (active) {
    active.controller.abort();
    render();
  } else if (account) {
    void beginScan(false);
  } else if (desktop) {
    desktop.open(loginUrl);
  } else {
    void refreshAccount();
  }
});
$("restart").addEventListener("click", () => {
  if (account) void beginScan(true);
  else void refreshAccount();
});
$("account-button").addEventListener("click", () => {
  const followUrl = account ? "https://space.bilibili.com/" + account.uid + "/relation/follow" : null;
  if (desktop) desktop.open(followUrl ?? loginUrl);
  else void chrome.tabs.create({ url: followUrl ?? "https://www.bilibili.com/" });
});
modeButtons.forEach(button => button.addEventListener("click", () => {
  if (active || connecting || button.dataset.mode === mode) return;
  mode = button.dataset.mode;
  selected.clear();
  page = 1;
  confirmed = null;
  view = "matched";
  snapshot = { scan: null, rows: new Map() };
  showNotice(null);
  render();
  void refreshAccount();
}));
daysInputs.forEach(input => input.addEventListener("change", changedFilter));
$("only-one-way").addEventListener("change", changedFilter);
$("search").addEventListener("input", changedFilter);
viewButtons.forEach(button => button.addEventListener("click", () => {
  view = button.dataset.view;
  changedFilter();
}));
$("previous").addEventListener("click", () => {
  page = Math.max(1, page - 1);
  render();
});
$("next").addEventListener("click", () => {
  page = Math.min(pageCount, page + 1);
  render();
});
$("rows").addEventListener("change", event => {
  const mid = event.target.dataset.mid;
  if (!canSelect() || !mid || !selectable.some(row => row.mid === mid)) return;
  if (event.target.checked) selected.add(mid);
  else selected.delete(mid);
  renderSelection();
});
$("select-page").addEventListener("change", event => {
  if (!canSelect()) return;
  const eligible = new Set(selectable.map(row => row.mid));
  for (const row of shown) {
    if (!eligible.has(row.mid)) continue;
    if (event.target.checked) selected.add(row.mid);
    else selected.delete(row.mid);
  }
  renderSelection();
});
$("select-all").addEventListener("click", () => {
  if (!canSelect()) return;
  if (selectable.length === selected.size) selected.clear();
  else selectable.forEach(row => selected.add(row.mid));
  renderSelection();
});
$("batch-button").addEventListener("click", previewBatch);
$("confirm-dialog").addEventListener("close", finishConfirmation);
window.addEventListener("focus", () => {
  if (Date.now() - lastConnect >= 2200) void refreshAccount();
});
desktop?.onReturn(() => { void refreshAccount(); });
globalThis.chrome?.storage?.onChanged.addListener((_changes, area) => {
  if (area === "local" && !active && !connecting) {
    const readingMode = mode;
    void readSnapshot(readingMode).then(current => {
      if (active || connecting || readingMode !== mode) return;
      snapshot = current;
      const { days, onlyOneWay } = options();
      for (const mid of selected) {
        const row = snapshot.rows.get(mid);
        if (!row || !(isSpecial() ? specialCandidate(row, visibleScan()) : batchCandidate(row, days, onlyOneWay, view))) selected.delete(mid);
      }
      render();
    }).catch(() => {});
  }
});
void refreshAccount();
