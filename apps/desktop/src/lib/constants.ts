/** 自动反推提示词默认模板。与 Rust 端 DEFAULT_AUTO_ANALYZE_PROMPT 保持一致。 */
export const DEFAULT_AUTO_ANALYZE_PROMPT =
  "请描述这张图片并取名。严格按照以下格式回复：第一行只回复命名本身，不要有标点符号；第二行起回复图片的描述。不需要输出分类标签。";

/** 官网首页（设置「关于我们」入口）。 */
export const WEBSITE_URL = "https://bowerbird.cn";
export const PRICING_URL = `${WEBSITE_URL}/pricing/`;

export function pricingUrl(section?: "plans" | "recharge"): string {
  return `${PRICING_URL}?from=desktop${section ? `#${section}` : ""}`;
}
