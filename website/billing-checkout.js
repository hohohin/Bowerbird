import QRCode from "qrcode";
import { userErrorMessage } from "./user-error.js";

const DEFAULT_MAX_YUAN = 21_474_836;
const statuses = { pending: "正在确认订单", paid: "支付成功", closed: "订单已关闭", refunding: "退款处理中", refunded: "已退款" };
const format = new Intl.NumberFormat("zh-CN");
const storageKey = userId => "bowerbird.web.checkout." + userId;

function readAttempt(userId) {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(userId)));
    if (value && typeof value.product === "string" && typeof value.idempotency_key === "string"
      && (value.order_id === undefined || typeof value.order_id === "string")
      && (value.custom_amount_yuan === undefined || Number.isSafeInteger(value.custom_amount_yuan))) {
      const { product, idempotency_key, custom_amount_yuan, order_id } = value;
      return { product, idempotency_key, custom_amount_yuan, order_id };
    }
  } catch { /* Server-side recovery can still find accepted orders. */ }
  return null;
}

function orderSelection(order) {
  return {
    product: order.product,
    custom_amount_yuan: order.product === "bcoin_custom" ? order.amount_minor / 100 : undefined,
  };
}

function matches(attempt, selection) {
  return !!attempt && !!selection && attempt.product === selection.product
    && attempt.custom_amount_yuan === selection.custom_amount_yuan;
}

export function createBillingCheckout({ request, onChange, onPaid }) {
  const dialog = document.querySelector("#checkout-dialog");
  const field = name => document.getElementById("checkout-" + name);
  const image = field("code");
  const refreshed = new Set();
  let account = null;
  let generation = 0;
  let enabled = false;
  let maxYuan = DEFAULT_MAX_YUAN;
  let restoring = false;
  let recoveryFailed = false;
  let busy = false;
  let order = null;
  let attempt = null;
  let error = "";
  let paidSynced = false;
  let qrCode = "";
  let qrFailed = false;
  let tickTimer;
  let pollTimer;

  const isCurrent = version => account !== null && generation === version;
  const hasAttempt = () => attempt !== null || order?.status === "pending";
  const matchesPending = selection => matches(order?.status === "pending" ? orderSelection(order) : attempt, selection);

  function withOrderLock(version, action) {
    const run = () => {
      if (!isCurrent(version)) return;
      attempt = readAttempt(account.id) ?? attempt;
      return action();
    };
    // Serialize reservation and recovery with other checkout tabs for this account.
    return navigator.locks ? navigator.locks.request(storageKey(account.id), run) : run();
  }

  function save(value) {
    attempt = value;
    try {
      if (value) localStorage.setItem(storageKey(account.id), JSON.stringify(value));
      else localStorage.removeItem(storageKey(account.id));
    } catch { /* Retain the original key in memory. */ }
  }

  function resetQr() {
    qrCode = "";
    qrFailed = false;
    image.hidden = true;
    image.removeAttribute("src");
    field("qr").hidden = true;
  }

  function renderDialog() {
    if (!dialog.open) return;
    const pending = order?.status === "pending";
    const seconds = pending ? Math.max(0, Math.ceil((Date.parse(order.expires_at) - Date.now()) / 1000)) : 0;
    const showQr = pending && seconds > 0 && !!order.code_url;
    const canRetry = !order && attempt && !attempt.order_id && enabled;
    field("content").setAttribute("aria-busy", String(busy));
    field("account").textContent = account.name;
    field("product").hidden = field("amount").hidden = !order;
    field("product").textContent = !order ? "" : order.months
      ? "Pro · " + (order.months === 12 ? "年付" : "月付") : format.format(order.credits) + " Bcoin";
    field("amount").textContent = order ? "¥" + (order.amount_minor / 100).toFixed(2) : "";
    const status = pending && !seconds ? "支付时间已到，正在核对结果"
      : showQr ? "请用微信扫一扫付款"
        : order?.status === "paid" && paidSynced ? "支付成功 · 已同步权益，切回桌面应用即可生效"
          : statuses[order?.status] ?? "正在确认订单";
    if (field("status").textContent !== status) field("status").textContent = status;
    field("countdown").hidden = !(pending && seconds > 0);
    field("countdown").textContent = pending && seconds > 0
      ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " 内完成付款" : "";
    field("error").hidden = !error;
    if (field("error").textContent !== error) field("error").textContent = error;
    field("query").hidden = !!order && !pending;
    field("query").disabled = busy || restoring;
    field("query").textContent = busy ? "查询中…" : canRetry ? "重试原请求" : "查询支付结果";
    field("close").textContent = order?.status === "paid" ? "完成" : "关闭";
    if (!showQr) {
      resetQr();
      return;
    }
    if (order.code_url !== qrCode) {
      resetQr();
      const code = qrCode = order.code_url;
      const version = generation;
      const currentQr = () => isCurrent(version) && dialog.open && qrCode === code;
      void QRCode.toDataURL(code, { width: 240, margin: 4, errorCorrectionLevel: "M",
        color: { dark: "#141414", light: "#ffffff" } }).then(url => {
        if (!currentQr()) return;
        image.src = url;
        renderDialog();
      }).catch(() => {
        if (!currentQr()) return;
        qrFailed = true;
        renderDialog();
      });
    }
    field("qr").hidden = false;
    image.hidden = !image.hasAttribute("src");
    field("qr-note").hidden = !image.hidden;
    field("qr-note").textContent = qrFailed ? "二维码暂时无法显示，请重新打开订单。" : "正在生成二维码…";
  }

  function update() {
    renderDialog();
    onChange();
  }

  function stopTimers() {
    clearInterval(tickTimer);
    clearInterval(pollTimer);
    tickTimer = pollTimer = undefined;
    resetQr();
  }

  function updatePolling() {
    if (dialog.open && order?.status === "pending") {
      pollTimer ??= setInterval(() => void query(), 3000);
    } else {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function showDialog() {
    if (!dialog.open) {
      dialog.showModal();
      tickTimer ??= setInterval(renderDialog, 1000);
    }
    updatePolling();
    renderDialog();
  }

  async function accept(value, version) {
    if (!value || value.provider !== "wechatpay" || value.currency !== "CNY"
      || typeof value.order_id !== "string" || typeof value.product !== "string"
      || !Object.hasOwn(statuses, value.status) || !Number.isSafeInteger(value.amount_minor) || value.amount_minor < 1) {
      throw new Error("Invalid checkout response");
    }
    order = value;
    paidSynced = false;
    // Preserve an unresolved request if recovery finds an unrelated order from another client.
    const ownsAttempt = attempt && (attempt.order_id
      ? attempt.order_id === value.order_id
      : matches(attempt, orderSelection(value)));
    if (value.status === "pending") {
      if (!attempt || ownsAttempt) save({
        ...orderSelection(value), idempotency_key: attempt?.idempotency_key ?? crypto.randomUUID(), order_id: value.order_id,
      });
    } else if (ownsAttempt) save(null);
    updatePolling();
    update();
    if (value.status === "paid" && !refreshed.has(value.order_id)) {
      refreshed.add(value.order_id);
      try {
        await onPaid();
        if (isCurrent(version)) paidSynced = true;
      } catch {
        if (isCurrent(version)) error = "支付已成功，权益暂未同步，请刷新权益。";
      }
    }
  }

  async function query(initial = false) {
    if (!account || busy || (restoring && !initial)) return;
    const version = generation;
    busy = true;
    error = "";
    update();
    try {
      await withOrderLock(version, async () => {
        const orderId = order?.status === "pending" ? order.order_id : attempt?.order_id;
        const result = await request("checkout-status", orderId ? { order_id: orderId } : {});
        if (!isCurrent(version)) return;
        if (result.order !== null) await accept(result.order, version);
        else if (orderId) throw new Error("Original order unavailable");
        else if (!initial && attempt) error = "尚未查到订单，请使用原请求重试。";
        if (isCurrent(version)) recoveryFailed = false;
      });
    } catch (cause) {
      if (isCurrent(version)) {
        recoveryFailed ||= initial;
        error = userErrorMessage(cause, "支付状态暂未确认，请查询原订单。");
      }
    } finally {
      if (isCurrent(version)) {
        restoring = false;
        busy = false;
        update();
      }
    }
  }

  function setAccount(next) {
    const version = ++generation;
    account = next;
    if (dialog.open) dialog.close();
    stopTimers();
    enabled = false;
    maxYuan = DEFAULT_MAX_YUAN;
    restoring = !!next;
    recoveryFailed = false;
    busy = false;
    order = null;
    attempt = next ? readAttempt(next.id) : null;
    error = "";
    paidSynced = false;
    field("content").querySelectorAll("p, strong").forEach(node => { node.textContent = ""; });
    update();
    if (!next) return;

    void request("create-checkout").then(capability => {
      if (!isCurrent(version)) return;
      enabled = capability.enabled === true;
      if (Number.isSafeInteger(capability.custom_max_yuan) && capability.custom_max_yuan > 0) {
        maxYuan = capability.custom_max_yuan;
      }
      update();
    }).catch(() => { /* Fail closed if capability cannot be determined. */ });

    void query(true);
  }

  function showPending() {
    if (!account || restoring || recoveryFailed || !hasAttempt()) return;
    if (order?.status !== "pending") order = null;
    showDialog();
    if (order || attempt?.order_id) void query();
  }

  async function begin(selection) {
    if (!account || !selection || busy || restoring || recoveryFailed) return;
    if (hasAttempt() && !matchesPending(selection)) return;
    if (order?.status === "pending" || attempt?.order_id) {
      showPending();
      return;
    }
    if (!enabled) return;

    const version = generation;
    busy = true;
    error = "";
    update();
    let resume = false;
    try {
      await withOrderLock(version, async () => {
        if (attempt && !matches(attempt, selection)) return;
        if (attempt?.order_id) {
          resume = true;
          return;
        }
        order = null;
        save(attempt ?? { ...selection, idempotency_key: crypto.randomUUID() });
        showDialog();
        const { order: created } = await request("create-checkout", attempt);
        if (!isCurrent(version)) return;
        if (!created || !matches(attempt, orderSelection(created))) throw new Error("Checkout selection mismatch");
        await accept(created, version);
      });
    } catch (cause) {
      if (isCurrent(version)) error = userErrorMessage(cause, "订单状态暂未确认，请使用原请求重试。");
    } finally {
      if (isCurrent(version)) {
        busy = false;
        update();
        if (resume) showPending();
      }
    }
  }

  dialog.addEventListener("close", () => { if (!dialog.open) stopTimers(); });
  for (const button of [field("close"), field("dismiss")]) button.addEventListener("click", () => {
    dialog.close();
    stopTimers();
  });
  field("query").addEventListener("click", () => {
    if (!order && attempt && !attempt.order_id && enabled) void begin(attempt);
    else void query();
  });
  window.addEventListener("storage", event => {
    if (account && event.key === storageKey(account.id)) void query();
  });

  return {
    setAccount, showPending, query, begin, hasAttempt, matchesPending,
    get enabled() { return enabled; },
    get maxYuan() { return maxYuan; },
    get busy() { return busy; },
    get restoring() { return restoring; },
    get recoveryFailed() { return recoveryFailed; },
  };
}
