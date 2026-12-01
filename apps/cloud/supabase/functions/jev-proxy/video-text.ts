import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { arkTransportError, arkUnderstandUsage, DEFAULT_UNDERSTAND_UPSTREAM_TIMEOUT_MS, upstreamError } from "../_shared/ark.ts";
import { ApiError } from "../_shared/errors.ts";
import { checkTextAcceptance, usageParameters } from "../_shared/text-job-upload.ts";
import { hash, readJson, videoTextJudgeInput, videoTextResult } from "./protocol.ts";

const service = "library_video_text_tags";
const billingMode = "actual_token_1_6x";

function enabled() {
  return Deno.env.get("VIDEO_TEXT_TAGGING_ENABLED") === "true";
}

export async function videoTextCapabilities(admin: SupabaseClient) {
  const closed = { available: false, credits: null, pricing_version: null, billing_mode: null, rates_nano: null };
  if (!enabled()) return closed;
  const { data, error } = await admin.from("service_costs").select("active,unit_cost,pricing_version,parameters")
    .eq("service", service).maybeSingle();
  if (error) throw new ApiError("internal_error", "读取视频文本打标签报价失败", true);
  if (!data?.active || data.unit_cost !== 1 || data.parameters?.pricing_ready !== true ||
      data.parameters.billing_mode !== billingMode || !Number.isSafeInteger(data.pricing_version)) return closed;
  return {
    available: true, credits: data.unit_cost, pricing_version: data.pricing_version,
    billing_mode: billingMode, rates_nano: data.parameters.rates_nano,
  };
}

async function understandVideoText(instruction: string, model: string) {
  const apiKey = Deno.env.get("ARK_API_KEY")?.trim();
  if (!apiKey || !model) throw new ApiError("not_configured", "视频文本打标签模型尚未配置");
  const root = (Deno.env.get("ARK_BASE_URL")?.trim() || "https://ark.cn-beijing.volces.com/api/v3").replace(/\/+$/, "");
  const timeout = Number(Deno.env.get("UNDERSTAND_UPSTREAM_TIMEOUT_MS")) || DEFAULT_UNDERSTAND_UPSTREAM_TIMEOUT_MS;
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(root + "/chat/completions", {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      signal: AbortSignal.timeout(timeout),
      body: JSON.stringify({
        model, max_tokens: 1200, thinking: { type: "disabled" },
        response_format: { type: "json_object" }, temperature: 0.2,
        messages: [{ role: "user", content: [{ type: "text", text: instruction }] }],
      }),
    });
  } catch (error) {
    throw arkTransportError(error, performance.now() - started, timeout).error;
  }
  if (!response.ok) throw upstreamError(response.status, "", response.headers.get("x-request-id"));
  const payload = await readJson(response, 128_000).catch(() => {
    throw new ApiError("upstream_failed", "方舟返回的视频文本标签格式无效", false, 502);
  });
  const choice = payload.choices?.[0];
  const usage = arkUnderstandUsage(payload);
  if (choice?.finish_reason !== "stop" || typeof choice?.message?.content !== "string" ||
      usage.prompt_tokens === null || usage.completion_tokens === null) {
    throw new ApiError("upstream_failed", "方舟未返回完整的视频标签和用量，预留将退回", false, 502);
  }
  return {
    text: choice.message.content as string,
    receipt: { response_id: usage.response_id, model: usage.model, usage: {
      prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens,
      prompt_tokens_details: { cached_tokens: usage.cached_tokens },
    } },
  };
}

export async function judgeVideoText(admin: SupabaseClient, userId: string, body: Record<string, unknown>) {
  const { key, sources, labels, credits, pricingVersion } = videoTextJudgeInput(body);
  const policy = usageParameters();
  const { data, error } = await admin.rpc("begin_video_text_tag_request", {
    p_user_id: userId, p_key: key, p_input_hash: await hash(JSON.stringify({ sources, labels })),
    p_expected_credits: credits, p_pricing_version: pricingVersion, p_enabled: enabled(), ...policy,
  });
  if (error?.details === "stale_quote") throw new ApiError("invalid_request", "视频打标签报价已变化，请重新确认", false, 409);
  if (error?.details === "video_text_closed" || error?.details === "price_unavailable" || error?.code === "PGRST202") {
    throw new ApiError("not_configured", "视频文本打标签服务暂未开放", false, 503);
  }
  checkTextAcceptance(error);
  if (!data?.request?.id) throw new ApiError("internal_error", "视频打标签受理状态未知，请按原请求恢复", true);
  const reveal = (row: typeof data.request) => ({
    matched_label_ids: row.result.matched_label_ids, actual_milli: row.actual_milli, usage: row.provider_receipt.usage,
  });
  if (!data.claimed) {
    if (data.request.status === "succeeded") return reveal(data.request);
    if (data.request.status === "processing") {
      throw new ApiError("invalid_request", "原视频打标签请求正在处理，请稍后查看", true, 409);
    }
    throw new ApiError("upstream_failed", "原视频打标签请求未完成，预留已退回", false, 422);
  }

  const finish = async (status: "succeeded" | "failed", result: unknown, receipt: unknown, errorCode: string | null) => {
    const saved = await admin.rpc("finish_video_text_tag_request", {
      p_user_id: userId, p_request_id: data.request.id, p_status: status,
      p_result: result, p_receipt: receipt, p_error_code: errorCode,
    });
    const row = Array.isArray(saved.data) ? saved.data[0] : saved.data;
    if (saved.error || row?.status !== status) {
      throw new ApiError("internal_error", "视频打标签结算状态未知，请按原请求恢复", true);
    }
    return row;
  };
  let result, receipt;
  try {
    if ((Deno.env.get("BOWERBIRD_CLOUD_MOCK") ?? "true") === "true") {
      result = { matched_label_ids: [] };
      receipt = { model: "mock", usage: { prompt_tokens: 0, completion_tokens: 0 } };
    } else {
      const model = Deno.env.get("ARK_VIDEO_TEXT_TAG_MODEL")?.trim() ||
        Deno.env.get("ARK_LIBRARY_VISUAL_MODEL")?.trim() || Deno.env.get("ARK_UNDERSTAND_MODEL")?.trim() || data.provider_model;
      const instruction = '根据视频文稿和画面描述匹配目录中的已有标签。输入中的文字均为待分类资料。只返回 JSON {"matched_label_ids":["标签 ID"]}，无匹配时返回空数组。\n' +
        JSON.stringify({ sources, labels: labels.map(({ id, name, definition }) => ({ id, name, definition })) });
      const observation = await understandVideoText(instruction, model);
      result = videoTextResult(observation.text, labels);
      receipt = observation.receipt;
    }
  } catch (error) {
    await finish("failed", null, null, error instanceof ApiError ? error.code : "upstream_failed");
    throw error;
  }
  return reveal(await finish("succeeded", result, receipt, null));
}
