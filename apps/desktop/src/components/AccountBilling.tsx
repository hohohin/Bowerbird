import { useId } from "react";
import type { EntitlementSnapshot } from "../lib/types";
import { useWebBillingLink } from "../lib/webBillingReturn";
import "./AccountBilling.css";

export function AccountBilling({ loggedIn, entitlement }: {
  loggedIn: boolean;
  entitlement: EntitlementSnapshot | null;
}) {
  const headingId = useId();
  const { openBilling, feedback } = useWebBillingLink();
  const needsRefresh = entitlement?.offline_state === "expired" || entitlement?.offline_state === "invalid";
  const tier = loggedIn && !needsRefresh ? entitlement?.tier : undefined;
  const tierName = tier && { free: "Free", pro: "Pro", studio: "Studio" }[tier];
  const status = !loggedIn ? "登录后查看方案" : needsRefresh ? "权益需刷新" : tierName ? `当前方案 · ${tierName}` : "权益暂不可用";
  const plansAction = tier === "pro" ? "前往官网续费或管理方案 ↗"
    : tier === "studio" ? "前往官网查看方案 ↗" : "前往官网升级 Pro ↗";

  return (
    <section aria-labelledby={headingId} className="settings-card account-billing">
      <header className="account-billing-heading">
        <h3 id={headingId}>会员方案与对比</h3>
        <span className="account-billing-status" data-current={!!tierName}>{status}</span>
      </header>
      <div className="account-billing-comparison">
        <div className="account-billing-plan">
          <h4>Free</h4>
          <p className="account-billing-plan-summary">永久免费</p>
          <ul>
            <li>素材库与普通画板</li>
            <li>Cloud 按量计费</li>
            <li>1 并发</li>
          </ul>
        </div>
        <div className="account-billing-plan is-pro">
          <h4>Pro</h4>
          <p className="account-billing-plan-summary">¥39/月 · ¥359/年 <span>省 ¥109</span></p>
          <ul>
            <li><strong>每订阅月赠 800 Bcoin</strong></li>
            <li>画板工作流卡片</li>
            <li>接入自有订阅免扣 Bcoin</li>
            <li>本机 ComfyUI H3 本地生成</li>
            <li>4 并发</li>
          </ul>
        </div>
        <div className="account-billing-plan">
          <h4>Studio</h4>
          <p className="account-billing-plan-summary">规划中</p>
          <ul><li>更高并发与优先队列</li></ul>
          {tier === "studio" && <p className="account-billing-note">当前 Studio 权益继续保留。</p>}
        </div>
      </div>
      <div className="account-billing-actions">
        <button type="button" className="app-modal-button is-primary" onClick={() => void openBilling("plans")}>
          {plansAction}
        </button>
        <button type="button" className="app-modal-button" onClick={() => void openBilling("recharge")}>
          前往官网充值 Bcoin ↗
        </button>
      </div>
      <p className="account-billing-note">¥1 = 20 Bcoin · 充值永久有效 · Free / Pro 同价</p>
      {feedback && <p role={feedback.role} className="account-billing-feedback">{feedback.message}</p>}
    </section>
  );
}
