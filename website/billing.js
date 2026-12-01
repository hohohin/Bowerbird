import { openAccountDialog } from "./account-dialog.js";
import { createBillingCheckout } from "./billing-checkout.js";
import { userErrorMessage } from "./user-error.js";

const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
const date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "long" });
const params = new URLSearchParams(location.search);
const plans = {
  yearly: { product: "pro_yearly", price: 359, perMonth: "29.92", label: "年付", terms: "按年一次支付 ¥359 · 比月付省 ¥109" },
  monthly: { product: "pro_monthly", price: 39, perMonth: "39", label: "月付", terms: "按月灵活使用 · 可随时切换年付省 ¥109" },
};
const tiers = { free: "免费版", pro: "Pro", studio: "Studio" };
const stateKey = "bowerbird.wechatLoginState";
const returnKey = "bowerbird.wechatLoginReturnTo";
const amount = byId("custom-yuan");
const accountEntries = [...document.querySelectorAll("[data-account-open]")];
let plan = plans[params.get("cycle") === "monthly" ? "monthly" : "yearly"];
let preset = 20;
let client;
let accountDialog;
let session = null;
let entitlement = null;
let generation = 0;
let refreshSequence = 0;
let appliedSequence = 0;
let accountBusy = false;
let accountLoading = true;
let accountFeedback = "";

async function accountRequest(route, body) {
  const response = await fetch("/api/account/functions/v1/" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + session.access_token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) throw Object.assign(new Error("Account request failed"), { status: response.status });
  return response.json();
}

const checkout = createBillingCheckout({
  request: accountRequest,
  onChange: render,
  onPaid: async () => {
    const version = generation;
    try {
      if (await refreshEntitlement(version) && version === generation) {
        accountFeedback = "支付成功 · 已同步权益，切回桌面应用即可生效";
      }
    } catch (error) {
      if (version === generation) accountFeedback = "支付已成功，权益暂未同步，请刷新权益。";
      throw error;
    } finally {
      if (version === generation) render();
    }
  },
});

function displayName(user) {
  return user.user_metadata?.nickname || user.email || "Bowerbird 账号";
}

function renderAccount() {
  const user = session?.user;
  const tier = entitlement?.tier;
  byId("account-guest").hidden = !!user;
  byId("account-member").hidden = byId("account-wallet").hidden = !user;
  byId("account-name").textContent = user ? displayName(user) : "";
  byId("account-tier").textContent = tiers[tier] ?? "权益待同步";
  const end = Date.parse(entitlement?.membership_ends_at);
  byId("membership-end").hidden = !Number.isFinite(end) || !tier || tier === "free";
  byId("membership-end").textContent = Number.isFinite(end) ? "会员有效期至 " + date.format(end) : "";
  const milli = entitlement?.balances_milli;
  const precise = milli && [milli.daily, milli.sub, milli.topup].every(value => Number.isSafeInteger(value) && value >= 0);
  const wallet = precise ? milli : entitlement?.balances;
  const scale = precise ? 1000 : 1;
  const gift = ((wallet?.daily ?? 0) + (wallet?.sub ?? 0)) / scale;
  const topup = (wallet?.topup ?? 0) / scale;
  byId("account-balance").textContent = wallet ? number.format(gift + topup) : "—";
  byId("account-breakdown").textContent = wallet
    ? "赠送 " + number.format(gift) + " · 充值 " + number.format(topup) : "";
  const refresh = byId("refresh-entitlement");
  const trial = byId("start-trial");
  refresh.hidden = !user;
  trial.hidden = tier !== "free" || entitlement.trial_available === false;
  refresh.disabled = trial.disabled = accountBusy;
  byId("account-feedback").hidden = !accountFeedback;
  if (byId("account-feedback").textContent !== accountFeedback) byId("account-feedback").textContent = accountFeedback;
  for (const entry of accountEntries) {
    entry.hidden = !!user && !entry.classList.contains("nav-account");
    entry.disabled = accountLoading;
    entry.textContent = user ? "我的账号" : "登录 / 注册";
  }
}

function validAmount() {
  const raw = amount.value.trim();
  const yuan = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(yuan) && yuan >= 1
    && Number.isSafeInteger(yuan * 100)
    && yuan <= (preset === null ? checkout.maxYuan : 500) ? yuan : null;
}

function rechargeSelection(yuan) {
  return yuan !== null ? preset === null
    ? { product: "bcoin_custom", custom_amount_yuan: yuan }
    : { product: "bcoin_" + yuan * 20 } : null;
}

function paymentButton(button, selection, guestLabel, purchaseLabel, blocked = false) {
  const matching = checkout.matchesPending(selection);
  const canBuy = !!selection && checkout.enabled && !checkout.busy && !checkout.restoring
    && !checkout.recoveryFailed && (!checkout.hasAttempt() || matching);
  button.disabled = accountLoading || blocked || !selection || (!!session && !canBuy);
  button.textContent = !session ? guestLabel
    : checkout.restoring ? "正在查询待支付订单…"
      : checkout.recoveryFailed ? "请先重试查询订单"
        : !checkout.enabled ? "在线购买暂未开放"
          : !selection ? "请输入有效充值金额"
            : matching ? "继续处理原单" : purchaseLabel;
}

function render() {
  renderAccount();
  const tier = entitlement?.tier;
  const free = byId("free-cta");
  free.disabled = accountLoading || !!session;
  free.textContent = !session ? "免费登录领取 200 Bcoin"
    : tier === "free" ? "当前方案" : tier ? "已包含于当前方案" : "权益待同步";
  byId("studio-badge").textContent = tier === "studio" ? "当前方案" : "规划中";
  byId("studio-cta").textContent = tier === "studio" ? "当前 Studio 权益继续保留" : "暂未开放新购";
  const pro = byId("pro-cta");
  paymentButton(pro, plan, "登录后升级 Pro", (tier === "pro" ? "续费 Pro · " : "")
    + "微信支付 ¥" + plan.price + "（" + plan.label + "）", !!session && (!tier || tier === "studio"));
  if (tier === "studio") pro.textContent = "当前 Studio 权益继续保留";
  else if (session && !tier && checkout.enabled && !checkout.restoring && !checkout.recoveryFailed) pro.textContent = "请先刷新权益";

  const yuan = validAmount();
  const invalid = amount.value.trim() !== "" && yuan === null;
  amount.setAttribute("aria-invalid", String(invalid));
  byId("coin-total").textContent = yuan === null ? "—" : number.format(yuan * 20) + " Bcoin";
  const hint = byId("amount-hint");
  hint.classList.toggle("invalid", invalid);
  hint.textContent = invalid ? "请输入 1 至 " + number.format(checkout.maxYuan) + " 的整数金额。"
    : "选择充值包，或输入自定义整数金额。";
  for (const [button, value] of packs) button.setAttribute("aria-pressed", String(preset === value));
  paymentButton(byId("recharge-cta"), rechargeSelection(yuan), "登录后充值", "微信充值 ¥" + number.format(yuan));

  const needsAttention = checkout.recoveryFailed || checkout.hasAttempt();
  byId("payment-recovery").hidden = byId("recharge-recovery-link").hidden = !needsAttention;
  byId("order-guidance").textContent = checkout.recoveryFailed
    ? "暂时无法确认是否有待支付订单。请先查询，再继续购买。"
    : "更换套餐或充值金额前，请先处理待支付订单。";
  const recover = byId("recover-order");
  recover.textContent = checkout.recoveryFailed ? "重试查询订单" : "查看待支付订单";
  recover.disabled = checkout.busy || checkout.restoring;
}

async function refreshEntitlement(version) {
  const sequence = ++refreshSequence;
  const result = await accountRequest("entitlement");
  if (version !== generation) return false;
  if (result.user_id !== session.user.id || !Object.hasOwn(tiers, result.tier)) {
    throw new Error("Entitlement account mismatch");
  }
  if (sequence >= appliedSequence) {
    appliedSequence = sequence;
    entitlement = result;
    render();
  }
  return true;
}

async function updateEntitlement(startTrial = false) {
  if (!session || accountBusy) return;
  const version = generation;
  accountBusy = true;
  accountFeedback = "";
  render();
  let trialAccepted = false;
  try {
    if (startTrial) {
      await accountRequest("entitlement", { action: "start_trial" });
      if (version !== generation) return;
      trialAccepted = true;
      entitlement = { ...entitlement, trial_available: false };
    }
    if (await refreshEntitlement(version) && version === generation) {
      accountFeedback = startTrial ? "7 天 Pro 功能体验已开通。" : "权益已刷新。";
    }
  } catch (error) {
    if (version === generation) accountFeedback = trialAccepted
      ? "Pro 功能体验已开通，权益暂未同步，请刷新权益。"
      : userErrorMessage(error, startTrial ? "未能领取 Pro 功能体验，请刷新权益后重试。" : "暂时无法刷新权益，请稍后重试。");
  } finally {
    if (version === generation) {
      accountBusy = false;
      render();
    }
  }
}

function syncSession(next) {
  const previous = session?.user?.id;
  session = next?.access_token && next?.user?.id ? next : null;
  const user = session?.user;
  if (previous === user?.id) {
    render();
    return;
  }
  const version = ++generation;
  accountDialog?.close();
  entitlement = null;
  accountBusy = false;
  accountFeedback = "";
  checkout.setAccount(user ? { id: user.id, name: displayName(user) } : null);
  if (user) void refreshEntitlement(version).catch(error => {
    if (version === generation && !entitlement && !accountFeedback) {
      accountFeedback = userErrorMessage(error, "暂时无法读取权益，请刷新权益。");
      render();
    }
  });
}

async function startWechat() {
  const state = "web_" + crypto.randomUUID().replace(/-/g, "");
  try {
    sessionStorage.setItem(stateKey, state);
    sessionStorage.setItem(returnKey, location.pathname + location.search + location.hash);
    const response = await fetch("/api/account/functions/v1/wechat-login?state=" + encodeURIComponent(state), {
      headers: { Accept: "application/json" }, cache: "no-store",
    });
    const payload = await response.json();
    if (!response.ok || !payload.qrconnect_url) throw Object.assign(new Error("Wechat login unavailable"), { status: response.status });
    location.assign(payload.qrconnect_url);
  } catch (error) {
    try { sessionStorage.removeItem(stateKey); sessionStorage.removeItem(returnKey); } catch { /* Storage unavailable. */ }
    throw new Error(userErrorMessage(error, "微信登录暂不可用，请稍后重新扫码。"));
  }
}

function showAccount(initialMode = "login") {
  if (accountDialog?.open) return;
  accountDialog = openAccountDialog({
    initialMode,
    user: session ? displayName(session.user) : null,
    available: !!client,
    startWechat,
    sendEmail: async (email, mode) => {
      const { error } = await client.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: mode === "register", emailRedirectTo: location.origin + "/pricing/" },
      });
      if (error) throw new Error(userErrorMessage(error, "邮件未能发送，请稍后重试。"));
    },
    signOut: async () => {
      const signingOut = session?.user.id;
      const { error } = await client.auth.signOut();
      if (error) throw new Error(userErrorMessage(error, "退出登录未完成，请稍后重试。"));
      if (session?.user.id === signingOut) syncSession(null);
    },
  });
}

async function initAccount() {
  try {
    const response = await fetch("/api/image-config", { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("Account configuration unavailable");
    const config = await response.json();
    const key = config.supabasePublishableKey || config.supabaseAnonKey;
    if (!window.supabase || !config.supabaseUrl || !key) return;
    client = window.supabase.createClient(config.supabaseUrl, key, {
      auth: { persistSession: true, autoRefreshToken: true, flowType: "pkce" },
    });
    let receivedAuthEvent = false;
    client.auth.onAuthStateChange((_event, next) => {
      receivedAuthEvent = true;
      syncSession(next);
    });
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    if (!receivedAuthEvent) syncSession(data.session);
  } catch {
    client = null;
    syncSession(null);
    accountFeedback = "账号会话未能恢复，请刷新页面。";
  } finally {
    accountLoading = false;
    render();
  }
}

const packs = new Map();
for (const item of document.querySelectorAll(".denominations li")) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "pack-option";
  button.setAttribute("aria-label", item.textContent.trim() + "，选择充值包");
  button.append(...item.childNodes);
  const yuan = Number(item.dataset.yuan);
  button.addEventListener("click", () => {
    preset = yuan;
    amount.value = item.dataset.yuan;
    render();
  });
  item.append(button);
  packs.set(button, yuan);
}

const priceDisplay = byId("pro-price-display");
function renderCycle(animate = false) {
  byId("pro-month-price").textContent = plan.perMonth;
  byId("pro-terms").textContent = plan.terms;
  if (animate) {
    priceDisplay.classList.remove("cycle-changed");
    // Restart the price transition even when switching rapidly with the keyboard.
    void byId("pro-month-price").offsetWidth;
    priceDisplay.classList.add("cycle-changed");
  }
  render();
}

const cycle = byId("billing-cycle");
const selectedCycle = plan === plans.monthly ? "monthly" : "yearly";
cycle.querySelector('input[value="' + selectedCycle + '"]').checked = true;
cycle.addEventListener("change", event => {
  plan = plans[event.target.value];
  renderCycle(true);
});
amount.addEventListener("input", () => { preset = null; render(); });
for (const entry of accountEntries) entry.addEventListener("click", () => showAccount());
byId("free-cta").addEventListener("click", () => showAccount("register"));
byId("pro-cta").addEventListener("click", () => session ? void checkout.begin({ product: plan.product }) : showAccount());
byId("recharge-cta").addEventListener("click", () => session ? void checkout.begin(rechargeSelection(validAmount())) : showAccount());
byId("recover-order").addEventListener("click", () => checkout.recoveryFailed ? void checkout.query() : checkout.showPending());
byId("refresh-entitlement").addEventListener("click", () => void updateEntitlement());
byId("start-trial").addEventListener("click", () => void updateEntitlement(true));

const menuButton = byId("menu-toggle");
const navigation = byId("site-nav");
function setMenuOpen(open) {
  navigation.classList.toggle("is-open", open);
  menuButton.setAttribute("aria-expanded", String(open));
}
menuButton.addEventListener("click", () => setMenuOpen(menuButton.getAttribute("aria-expanded") !== "true"));
navigation.addEventListener("click", event => { if (event.target.closest("a")) setMenuOpen(false); });
document.addEventListener("keydown", event => {
  if (!event.defaultPrevented && event.key === "Escape" && !accountDialog?.open
    && !byId("checkout-dialog").open && menuButton.getAttribute("aria-expanded") === "true") {
    setMenuOpen(false);
    menuButton.focus();
  }
});

document.documentElement.classList.add("js");
byId("desktop-note").hidden = params.get("from") !== "desktop";
byId("custom-note").hidden = true;
byId("calculator").hidden = cycle.hidden = byId("free-cta").hidden = byId("pro-cta").hidden = false;
renderCycle();
void initAccount();
