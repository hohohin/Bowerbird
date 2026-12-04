import type { ProviderIssue } from "./generationAvailability";
import type { CloudAgentSnapshot } from "./types";

const DEFAULT_MESSAGE = "操作未完成，请稍后重试。";
const textSkillValidationMessages = new Map([
  ["cloud_text_skill_parameters_invalid", "提示词优化参数不符合当前生成模式要求，请检查模式、时长或参考素材设置后重试。"],
  ["cloud_text_skill_request_invalid", "文本优化请求格式无效，请检查原文和优化设置后重试。"],
]);

/** Keep the server's validation code in the error saved to the workflow diagnostic. */
export function cloudTextRunError(run: Pick<CloudAgentSnapshot["run"], "error_code" | "safe_message">, fallback: string): Error {
  const { error_code: code, safe_message: message } = run;
  if (code && textSkillValidationMessages.has(code) && !message?.includes(code)) {
    return new Error(message ? `${message} [code: ${code}]` : code);
  }
  return new Error(message || fallback);
}
export function hasGenerationFailureReason(error?: string | null): boolean {
  return !!error?.trim() && !/^(?:生成失败|任务失败)[。！!]?$/.test(error.trim());
}
// English product names, keys and file formats can be useful in a Chinese instruction.
// Everything else (including unfamiliar upstream prose) uses the caller's action-specific fallback.
const DISPLAY_WORDS = /^(?:Bowerbird|Bcoin|Colab|Google|G4|A100|L4|T4|Free|Pro|Studio|Cloud|Codex|ChatGPT|ComfyUI|Jev|Jimeng|Dreamina|Seedream|Seedance|GPT|OpenAI|Agent|CLI|API|DSH|MCP|FFmpeg|ffprobe|Python|tar|x64|Windows|macOS|Mac|Apple|Intel|NVIDIA|AMD|GPU|CPU|RAM|H3|F\d{1,2}|Ctrl|Control|Alt|Shift|Command|Cmd|Option|Esc|Escape|Enter|Tab|Space|Backspace|Delete|PNG|JPE?G|WebP|GIF|AVIF|HEIC|SVG|PDF|PSD|MP4|MOV|WebM|MKV|MP3|WAV|ZIP|JSON|UTF|Markdown|Word|DOCX|XLSX|CSV|GB|MB|MiB|KB|TB|px|fps|\d{3,4}p|x)$/i;

function clearChineseMessage(message: string): boolean {
  return /[\u3400-\u9fff]/.test(message) && message.length <= 240
    && !/[\r\n\x00-\x1f{}<>]|https?:|file:|[a-z]:[\\/]|\\\\|(?:^|[\s：:（("'])\/(?:[^\s/]+\/)|\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\b0x[\da-f]+\b|\b[\da-f]{8}-[\da-f-]{27,}\b|\b[a-z][a-z0-9-]*\.[a-z]{2,}(?:\b|\/)/i.test(message)
    && (message.replace(/\bDeepSeek(?: Harness)?\b/g, "DSH").match(/\b\d{3,4}p\b|[a-z][a-z0-9]*/gi) ?? []).every(word => DISPLAY_WORDS.test(word));
}

function errorText(error: unknown, depth = 0): string {
  if (depth > 4 || error == null) return "";
  if (error instanceof Error) return error.message;
  if (typeof error === "string") {
    // HTTP clients sometimes reject with an encoded error envelope.
    if (error.trimStart().startsWith("{")) {
      try { return errorText(JSON.parse(error), depth + 1); } catch { /* Not an envelope. */ }
    }
    return error;
  }
  if (typeof error !== "object") return "";
  const value = error as Record<string, unknown>;
  const code = typeof value.code === "string" ? value.code : "";
  return [code, errorText(value.safe_message ?? value.message ?? value.error, depth + 1)].filter(Boolean).join(": ");
}

/** A rejection that occurred before Cloud admitted the turn. A transport error is not a rejection. */
export function cloudChatPaymentRejection(error: unknown): string | null {
  const text = errorText(error);
  if (/insufficient_credits|当前 Bcoin 余额低于本轮授权上限/.test(text)) return "当前 Bcoin 余额低于本轮授权上限，请补充后重新运行。";
  if (/quote_changed|云端对话报价已变化|本轮报价已变化/.test(text)) return "云端对话报价已变化，请重新运行并核对当前报价。";
  if (/daily_cost_limit|cost_limit_reached|云端对话今日(?:服务)?额度已用完/.test(text)) return "云端对话已达到平台今日额度，请稍后重新运行。";
  if (/云端 DSH 付费对话(?:尚未开放|暂不可用)|云端对话报价暂不可用/.test(text)) return "云端对话报价暂不可用，请稍后重新运行。";
  if (/authorization_required|请先查看并确认本轮云端对话的费用上限|请在对话中确认本轮 Bcoin 授权/.test(text)) return "云端 DSH 对话已启用 Bcoin 计费，请手动运行并确认费用。";
  if (/查看云端对话报价后再发送|(?:^|\bHTTP\s+)426\b/.test(text) || (typeof error === "object" && error !== null && "status" in error && error.status === 426)) {
    return "请更新 Bowerbird 桌面端，再手动运行并确认云端对话费用。";
  }
  return null;
}

/** A terminal chat completion has no saved reply, even if upstream billing is unresolved. */
export function cloudChatEndedMessage(error: unknown): string | null {
  const raw = errorText(error).trim().replace(/^Error:\s*/i, "");
  const ended = "本轮云端任务已结束，没有可取回的回复。";
  if (raw === "Cloud 本轮结果暂无法确认，未自动重发；请稍后查看原任务" || raw === "云端回复未完成，请重新发送。") return ended;
  if (raw === "云端临时回复已过期，本机已保存的历史仍可查看。") return raw;
  if (!raw.startsWith("chat_no_reply: ")) return null;
  const message = raw.slice("chat_no_reply: ".length);
  return clearChineseMessage(message.replace(/HTTP ([45]\d{2})/, "状态码 $1")) ? message : ended;
}

const colabMessages: Record<string, string> = {
  disabled: "当前账号尚未开放 Google Colab 算力，请选择本机显卡。",
  no_account: "请先登录 Bowerbird，再连接 Google 账号。",
  account_changed: "账号已切换。请登录原 Bowerbird 账号，确认释放原 Colab 实例。",
  busy: "Colab 正在处理另一项操作，请等当前操作完成。",
  configuration: "当前 Colab 配置暂不可用，请检查所选规格或更新 Bowerbird 后重试。",
  credentials: "无法读取 Google 授权，请解锁系统凭据库后重试。",
  authentication_required: "请登录 Google 账号或重新授权后重试。",
  oauth_denied: "Google 授权已拒绝。可点击「登录 Google」重新授权。",
  cancelled: "Colab 操作已取消，可以重新开始。",
  timeout: "Colab 响应超时，请先确认原实例状态后重试。",
  transport: "暂时无法连接 Colab，请检查网络后重试。",
  invalid_response: "Colab 环境准备未完成，请核对进度，释放原显卡后重试。",
  free_tier: "Colab Free 当前无可用 GPU，请升级至 Colab Pro 或 Pro+。",
  unknown_tier: "无法确认 Colab 订阅档位，请检查 Google 账号的订阅状态。",
  no_eligible_gpu: "当前账号没有符合要求的 GPU 规格，请核对订阅资格或调整显卡选择。",
  no_runtimes: "合格显卡暂无库存，请稍后重试或改用本机显卡。",
  resource_exhausted: "Colab 算力额度不足或服务繁忙，请检查账号额度后重试。",
  ownership_unconfirmed: "原 Colab 实例的归属尚未确认，请使用原账号重试核对。",
  allocation_mismatch: "Colab 分配的显卡规格不符或显存不足，请释放后重试。",
  release_unconfirmed: "尚未确认 Colab 显卡已释放，请用原账号重试释放。",
  runtime_released: "原 Colab 实例已释放，无法继续取回。可以重新生成。",
};
const colabDiagnosticMessages: Record<string, string> = {
  insufficient_guest_disk: "Colab 实例磁盘空间不足（H3 模型需约 52–59 GB 空闲空间），请释放显卡后重试。",
  model_source_unavailable: "Colab 实例下载或校验 H3 模型失败，请释放显卡后重试。",
  model_size_mismatch: "Colab 实例下载或校验 H3 模型失败，请释放显卡后重试。",
  model_sha_mismatch: "Colab 实例下载或校验 H3 模型失败，请释放显卡后重试。",
  invalid_model_source: "Colab 实例下载或校验 H3 模型失败，请释放显卡后重试。",
  unsupported_comfy_build: "Colab 实例安装 ComfyUI 或 Python 依赖失败，请释放显卡后重试。",
  comfy_start_failed: "Colab 实例内 ComfyUI 启动超时或失败，请释放显卡后重试。",
  guest_port_in_use: "Colab 实例 8188 端口被占用，请释放显卡后重试。",
  guest_deadline: "Colab 环境准备超时，请释放显卡后重试。",
  unexpected_guest_gpu: "Colab 分配的显卡型号或显存未达要求，请释放显卡后重试。",
  insufficient_guest_vram: "Colab 分配的显卡型号或显存未达要求，请释放显卡后重试。",
};

export function colabErrorMessage(
  error: unknown,
  requestedLabel?: string,
  fallback = "Colab 操作未完成，请稍后重试。",
  diagnostic?: string,
): string {
  const code = errorText(error).trim().replace(/^Error:\s*/i, "");
  const diag = typeof diagnostic === "string" && diagnostic.length <= 80 && /^[a-z0-9_]+(?::[a-z0-9_]+)?$/i.test(diagnostic)
    ? diagnostic : undefined;
  if (diag) {
    const detail = diag.slice(diag.indexOf(":") + 1);
    const message = diag.startsWith("connect_bridge:") ? "已申请显卡，但建立 Colab SSH 桥接失败，请释放显卡后重试。"
      : diag.startsWith("probe_comfy:") ? "Colab 内 ComfyUI 探活或模型检查未通过，请释放显卡后重试。"
      : Object.prototype.hasOwnProperty.call(colabDiagnosticMessages, detail) ? colabDiagnosticMessages[detail]
      : Object.prototype.hasOwnProperty.call(colabMessages, code) ? colabMessages[code]
      : colabMessages.invalid_response;
    return `${message}（${diag}）`;
  }
  if (code === "no_runtimes" && requestedLabel) {
    return requestedLabel.includes("、")
      ? `所选显卡（${requestedLabel}）暂无库存，请稍后重试或调整优先级。`
      : `${requestedLabel} 暂无库存，请选择其它规格或稍后重试。`;
  }
  if (Object.prototype.hasOwnProperty.call(colabMessages, code)) return colabMessages[code];
  const envelope = typeof error === "object" && error !== null ? error as { http?: number; rpc?: number } : undefined;
  if (envelope?.http === 401 || envelope?.rpc === 16) return colabMessages.authentication_required;
  if (envelope?.http === 403 || envelope?.rpc === 7) return "Google 拒绝了此操作，请检查当前账号的 Colab 权限。";
  if (envelope?.http === 429 || envelope?.rpc === 8) return colabMessages.resource_exhausted;
  if (envelope?.http === 408 || envelope?.rpc === 4) return colabMessages.timeout;
  return userErrorMessage(error, fallback);
}

/** Presentation only: never replace raw errors used for recovery, branching or diagnostics. */
export function userErrorMessage(error: unknown, fallback = DEFAULT_MESSAGE): string {
  const ended = cloudChatEndedMessage(error);
  if (ended) return ended;
  const message = errorText(error).trim()
    .replace(/\s*\[requestId=[^;\]\r\n]+(?:;elapsedMs=\d+)?\]/g, "")
    .replace(/(（(?:请求超时|连接未建立|请求未完成)）): [^\r\n]* \[version=[^\]\r\n]+\]$/, "$1");
  if (/视频处理组件尚未准备就绪|应用未找到 (?:ffmpeg|ffprobe)\b|BOWERBIRD_(?:FFMPEG|FFPROBE)_BINARY 指定的 (?:ffmpeg|ffprobe) 路径不存在|(?:ffmpeg|ffprobe) 已定位但无法启动|本机未检测到可用的 FFmpeg\/ffprobe/i.test(message)) {
    return "视频处理组件暂未就绪，请检查网络后重试。";
  }
  for (const [code, description] of textSkillValidationMessages) {
    if (message.includes(code)) return description;
  }
  // Legacy DSH builds used this provider code for several malformed-response causes.
  if (/^(?:Error: )?本机 DSH 本轮失败[：；]/.test(message) && message.includes("MALFORMED_RESPONSE")) {
    return "本机 DSH 本轮失败：模型回复格式异常，请核对本轮已创建的卡片后重试。";
  }
  if (/(?:ComfyUI|Sage Attention|aimdo)/i.test(message) && /illegal memory access|aimdo memory compile error/i.test(message)) return "本机显卡计算中断，请重新运行卡片。";
  if (/无法连接本机 ComfyUI|error sending request for url \(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):1818[89]\/(?:queue|history)/i.test(message)) return "本机生成服务暂时无法响应。";
  if (/deepseek_context_limit/.test(message)) return "本次内容超过模型可容纳的上下文，请拆分任务后再处理。原文已保留。";
  if (/deepseek_output_limit/.test(message)) return "模型输出达到自身上限，结果不完整。请拆分任务后再处理。";
  const safeFallback = clearChineseMessage(fallback) ? fallback : DEFAULT_MESSAGE;
  if (/HotKey.*already registered|快捷键.*(注册|占用)|hot.?key.*(register|occupied)/i.test(message)) {
    return "这个快捷键暂时无法使用，可能已被其他应用占用。请换一个组合键，或关闭占用它的应用后重试。";
  }
  if (/截图与贴图不能使用同一快捷键/.test(message)) return "截图和贴图需要使用不同的快捷键，请修改其中一个。";
  const clean = message.replace(/^(?:(?:cloud|codex|jimeng|io|db|media|error|other|not found):\s*)+/i, "");
  // Preserve an already actionable Chinese instruction, including capacity figures,
  // refund/stop confirmation and the recovery action chosen by that feature.
  if (clearChineseMessage(clean) && /请|可以|点击|仍|无需/.test(clean) && !/超时/.test(clean)) return clean;
  if (/clipboard.*(empty|not available|image)|剪贴板.*(没有|无图片|不包含)/i.test(message)) return "剪贴板中没有可用图片，请先复制一张图片再试。";
  if (/permission denied|access is denied|os error 5\b|拒绝访问/i.test(message)) return "没有完成操作所需的权限，请检查文件夹或系统权限后重试。";
  if (/disk full|no space left|os error 112\b|磁盘空间不足/i.test(message)) return "磁盘空间不足，请释放空间后重试。";
  if (/os error (?:21|55|1167)\b/i.test(message)) return "外接盘或存储设备当前不可用，请检查连接后重试";
  if (/no such file|file not found|os error [23]\b|找不到指定的文件/i.test(message)) return "找不到所需文件，可能已被移动或删除。请重新选择文件。";
  if (/being used by another process|sharing violation|os error 32\b/i.test(message)) return "文件正被其他应用使用，请关闭占用它的应用后重试。";
  if (/database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) return "资料库正忙，请稍候再试。";
  if (/database disk image is malformed|SQLITE_CORRUPT/i.test(message)) return "资料库暂时无法读取，请保留现有文件并联系支持。";
  if (/HTTP\s*401\b|invalid.?jwt|jwt.*expired|token.*expired|session_expired|refresh_token_not_found|not_authenticated/i.test(message)) return "登录已失效，请重新登录后继续。";
  if (/model_not_found|model.{0,100}not supported when using Codex with a ChatGPT account/i.test(message)) return "当前账号无法使用所选模型，请更新应用或更换可用模型后重试。";
  if (/insufficient_(?:credits|balance)|credits?_insufficient|积分不足|Bcoin.*不足/i.test(message)) return "可用积分不足，请补充积分后继续。";
  if (/content_policy_violation|content_filter|safety_check_failed|内容.*未通过.*审核/i.test(message)) return "内容未通过审核，请调整文字或参考素材后再试。";
  if (/HTTP\s*429|too many requests|rate_limit(?:ed|_exceeded)?/i.test(message)) return "操作过于频繁，请稍后再试。";
  // A lost response does not prove a paid generation failed. Do not encourage duplicate submissions.
  if (/timed?\s*out|timeout|请求超时/i.test(message)) return "等待响应超时，请稍后查看状态。如已提交任务，请勿重复提交。";
  if (/failed to fetch|fetch failed|error sending request|connection (refused|reset)|network\s*error|ENOTFOUND|ECONNRESET|ERR_NETWORK/i.test(message)) return "暂时无法连接服务，请检查网络后再查看状态。如已提交任务，请勿重复提交。";
  if (/HTTP\s*50[0234]|service unavailable|bad gateway|internal server error/i.test(message)) return "服务暂时不可用，请稍后查看状态。如已提交任务，请勿重复提交。";
  return clearChineseMessage(clean) ? clean : safeFallback;
}

/** Generation-only presentation. Keep turn.error and persisted provider diagnostics unchanged. */
function describeGenerationFailure(error: unknown, context: { provider?: string }): string | ProviderIssue {
  const message = errorText(error).trim();
  // Result uncertainty outranks any nested transport/provider failure: an original task may still exist.
  if (/视频任务成功但未下载到视频文件/.test(message)) return "视频已生成，但尚未下载到本机。请取回原视频，无需重新生成。";
  if (/未(?:拿到|返回) submit_id|未能确认.*提交|提交超时/.test(message)) {
    return "暂时无法确认任务是否已提交，请先查看生成服务中的原任务，避免重复提交。";
  }
  if (/结果查询暂时中断|状态尚(?:未|无法)确认/.test(message)) {
    return "暂时无法确认原任务的结果，请稍后查看或取回原任务，请勿重复提交。";
  }
  if (/outcome_unknown|结果(?:状态)?(?:暂时)?(?:无法确认|未知)|提交结果未知|远端仍在生成/.test(message)) {
    return "生成请求已提交，但暂时无法确认结果。请稍后查看或取回原任务，请勿重复提交。";
  }
  if (/ExceedConcurrencyLimit/i.test(message)) return "即梦同时生成的任务数已达上限，请等待已有任务完成后再试。";
  if (/AigcComplianceConfirmationRequired/i.test(message)) return "即梦需要先完成视频生成授权，请前往即梦网页完成授权后重试。";
  const subscription = context.provider === "jimeng" || context.provider === "dreamina" ? "jimeng"
    : context.provider === "codex" || context.provider === "codex-cli" ? "codex" : null;
  if (subscription && /未检测到(?:可用的)?\s*(?:dreamina|codex|即梦)\s*CLI|未安装\s*(?:dreamina|codex|即梦)\s*CLI/i.test(message)) {
    return { message: subscription === "jimeng" ? "即梦自有订阅的本机工具尚未安装，请先配置。"
      : "ChatGPT 自有订阅的本机工具尚未安装，请先配置。", settings: subscription };
  }
  if (/启动 (?:codex|dreamina) 失败/i.test(message)) {
    const text = "未能启动本机生成工具，请到设置检查对应生成方式是否已安装且可用。";
    return subscription ? { message: text, settings: subscription } : text;
  }
  if (subscription && !/Bowerbird\s*账号|Cloud\s*账号/i.test(message)
    && /未检测到有效登录态|未登录|尚未登陆|请先登[录陆]|登录(?:已)?(?:失效|过期)|\b(?:unauthorized|unauthenticated|not[_ ](?:logged[_ ]in|authenticated)|login[_ ]required|please (?:log\s?in|sign in)|session_expired|token[_ ]expired)\b/i.test(message)) {
    return { message: subscription === "jimeng"
      ? "即梦自有订阅未登录或登录已失效，请在设置中登录即梦后继续。"
      : "ChatGPT 自有订阅未登录或登录已失效，请在设置中登录 Codex 后继续。",
      settings: subscription };
  }
  if (/you(?:'|’)ve hit your usage limit|usage_limit_reached/i.test(message)) {
    return context.provider === "codex" || /codex/i.test(message)
      ? "当前 ChatGPT 账号的使用额度已用完，请等待额度恢复，或切换生成方式。"
      : "当前生成服务的使用额度已用完，请等待额度恢复，或切换生成方式。";
  }
  if (/insufficient_(?:credits|balance)|credits?_insufficient|积分不足|Bcoin.*不足/i.test(message)) {
    return context.provider === "jimeng"
      ? "即梦账号的可用积分不足，请在即梦补充积分，或切换生成方式。"
      : context.provider?.startsWith("bowerbird-cloud")
        ? "可用 Bcoin 不足，请补充积分后再生成。"
        : "当前生成服务的可用积分不足，请补充积分，或切换生成方式。";
  }
  if (/InputTextSensitiveContentDetected|提示词未通过.*审核/i.test(message)) return "提示词未通过内容审核，请调整文字后重试。";
  if (/InputImageSensitiveContentDetected|参考图未通过.*审核/i.test(message)) return "参考图未通过内容审核，请更换参考图后重试。";
  if (/Output\w*SensitiveContentDetected|生成结果未通过.*审核/i.test(message)) return "生成结果未通过内容审核，请调整文字或参考素材后重试。";
  if (/content_moderation|content_policy_violation|content_filter|safety_check_failed/i.test(message)) return "内容未通过审核，请调整文字或参考素材后重试。";
  if (/视频参考文件不存在|参考图(?:片)?(?:文件)?不存在/.test(message)) return "参考文件可能已被移动或删除，请重新选择参考素材。";
  if (/invalid_reference_image|InvalidImage(?:Format|Size|Resolution|Ratio)|参考图无法被方舟读取/i.test(message)) return "参考图无法读取，请重新选择图片，并检查格式、尺寸和宽高比。";
  if (/方舟视频仅支持 480p \/ 720p \/ 1080p/.test(message)) return "所选视频分辨率不受支持，请选择 480p、720p 或 1080p。";
  if (/每条参考视频不能超过 200 MiB/.test(message)) return "单条参考视频不能超过 200 MiB，请压缩或裁短后重新选择。";
  const duration = message.match(/每条参考视频须为 (\d+[–-]\d+) 秒/);
  if (duration) return `每条参考视频须为 ${duration[1]} 秒，请裁剪或更换参考视频。`;
  const totalDuration = message.match(/参考视频总时长不得超过 (\d+) 秒/);
  if (totalDuration) return `参考视频总时长不得超过 ${totalDuration[1]} 秒，请减少或裁剪参考视频。`;
  if (/invalid_provider_request|\bInvalidParameter\b|方舟拒绝了生成参数/i.test(message)) return "当前生成参数不被服务支持，请检查模型、尺寸和参考素材后重试。";
  if (/model_not_configured|Provider 未启用/i.test(message)) return "所选生成方式暂时不可用，请切换生成方式，或稍后再试。";
  if (/provider_burst|RequestBurstTooFast|方舟请求过快/i.test(message)) return "生成请求过于频繁，请稍后再试。";
  if (/provider_busy|方舟请求受限/i.test(message)) return "生成服务当前繁忙，请稍后再试。";
  if (/provider_failed|方舟服务暂时不可用/i.test(message)) return "生成服务暂时不可用，请稍后查看任务状态。如已提交任务，请勿重复提交。";
  if (/app 重启中断.*会话不可恢复/i.test(message)) return "应用重启中断了本次生成，无法继续原任务。请在当前会话中重试。";
  if (/超时|deadline exceeded/i.test(message)) return userErrorMessage("timeout");
  // A known quota/moderation error inside the provider reply is more useful than its no-output wrapper.
  if (/未生成图片|未返回图片|没有生成图片/.test(message)) return "本次没有生成图片，请补充或调整生成要求后重试。";
  // The native Cloud adapter appends a code to the original message. An unfamiliar
  // code must not discard an otherwise helpful validation/refund/recovery instruction.
  const withoutCode = message.replace(/\s+\[code: [^\]\r\n]+\]$/, "");
  return userErrorMessage(withoutCode, "生成未完成，暂时无法确定具体原因。请稍后重试；若反复出现，可复制会话诊断信息联系支持。");
}

export function generationFailure(error: unknown, context: { provider?: string } = {}): ProviderIssue {
  const failure = describeGenerationFailure(error, context);
  return typeof failure === "string" ? { message: failure } : failure;
}

export function generationErrorMessage(error: unknown, context: { provider?: string } = {}): string {
  return generationFailure(error, context).message;
}
