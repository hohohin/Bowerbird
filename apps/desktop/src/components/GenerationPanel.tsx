import { generationFailure, hasGenerationFailureReason, userErrorMessage } from "../lib/userError";
import { generationProviderIssue } from "../lib/generationAvailability";
import { openProviderSettings, ProviderIssueNotice } from "./creation/ProviderIssueNotice";
import { DreaminaTaskCredit } from "./creation/DreaminaCredits";
import { generationProgressLabel } from "../lib/generationProgress";
import { generationSessionTitle } from "../lib/projectActivity";
import { DreaminaTaskDiagnostics } from "./creation/DreaminaTaskDiagnostics";
import { GenerationSessionSurface } from "./GenerationSessionSurface";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { DEFAULT_VIDEO_OPTIONS, imageInputError, resolveVideoOptions, videoInputError, videoModelLabel, videoProvider, type VideoOptions } from "../lib/videoGeneration";
import { VideoControls } from "./creation/VideoControls";
import { MediaPreview } from "./MediaPreview";
import { useStore, type GenEditingMode } from "../store";
import { useGenerationJob } from "./GenerationJobFeedback";
import { api } from "../lib/api";
import { generationParentLocator } from "../lib/creativeGeneration";
import { generationPromptNodeId } from "../lib/projectNodeIds";
import {
  awaitGenerationComposerIntent,
  isGenerationComposerIntentCurrent,
  type GenerationComposerIntent,
} from "../lib/generationIntent";
import { PRESET_FEATURE_ENABLED } from "../lib/featureFlags";
import { notify, notifyError, notifySuccess } from "../lib/notify";
import { canStartAnotherJob, countLimitedGenerationJobs } from "../lib/entitlement";
import { imageProviderLabel, isCloudProvider, normalizeGenerationProvider, supportsAnnotationCoordinates } from "../lib/genProviders";
import type { Asset, GenJob, GenTurn, VisualProfileCapsule, VisualProfileRuleValue } from "../lib/types";
import { Lightbox } from "./Lightbox";
import { videoSourceKey } from "../lib/videoSourceKey";
import type { VideoFrame } from "../lib/videoFrame";
import type { SaveVideoTrim } from "../lib/videoTrim";
import { useCreationEditor } from "./creation/useCreationEditor";
import { useTextWorkspace } from "./useTextWorkspace";
import { RatioSelect } from "./creation/RatioSelect";
import { ProviderSelect } from "./creation/ProviderSelect";
import { BoardChipPreview } from "./creation/BoardChipPreview";
import { ReadonlyPrompt } from "./creation/ReadonlyPrompt";
import { Bookmark, Copy, Images, Info, Maximize2, Pencil, RotateCcw, Send, Sparkles, X } from "lucide-react";

/** 生成用时格式：<60s 取整秒，否则 m:ss。 */
function fmtDuration(ms: number): string {
  if (ms < 0) ms = 0;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * 生成会话面板（多 job，独立于创作板）。
 *
 * 形态参考 codex / Manus 等 agent 对话：一个 GenJob = 一次会话，
 * 每轮 = 用户消息（首轮 prompt + 参考图，续轮 = 修改意见气泡）→ 助手块
 * （产出图 / 流式过程日志 / 失败重试）。面板标题随会话内容而定（首轮 prompt 首行）。
 * 会话切换/管理统一在侧栏 Status 任务区（SidebarStatus）；面板为主区覆盖层，可随时开合不丢对话。
 *
 * 续轮在详情底部使用内嵌编辑器，沿用当前模型；首轮「重新编辑」仍使用浮动编辑坞。
 * 两者共用 ProseMirror 与发送逻辑，差异在发送
 * 语义——「重新编辑」开新版本分支（会话内 ←/→ 切换）；底部对话框 resume 同一 session，
 * 图片作为新一轮接在会话下方（一来一往）。
 */
export function GenerationPanel({
  readOnly = false,
  embedded = false,
  followLatest = false,
  previewOutput,
  hydratedAssets = [],
  snapshot,
  onAddVideoFrame,
  onSaveVideoTrim,
}: {
  readOnly?: boolean;
  embedded?: boolean;
  followLatest?: boolean;
  previewOutput?: { path: string | null; onSelect: (path: string) => void };
  hydratedAssets?: Asset[];
  snapshot?: { job: GenJob; sourceJobId: string | null; selectedTurnKey: string; diagnosticTurnKeys?: ReadonlyMap<string, string>; onReuse: (turn: GenTurn) => void };
  onAddVideoFrame?: (frame: VideoFrame) => Promise<void>;
  onSaveVideoTrim?: SaveVideoTrim;
} = {}) {
  const genJobs = useStore((s) => s.genJobs);
  const listedAssets = useStore((s) => s.assets);
  const assets = useMemo(() => {
    const byId = new Map(listedAssets.map((asset) => [asset.id, asset]));
    for (const asset of hydratedAssets) byId.set(asset.id, asset);
    return [...byId.values()];
  }, [hydratedAssets, listedAssets]);
  const genJobOrder = useStore((s) => s.genJobOrder);
  const activeJobId = useStore((s) => s.activeJobId);
  const generating = useStore((s) => s.generating);

  const codexHealth = useStore((s) => s.codexHealth);
  const dreaminaHealth = useStore((s) => s.dreaminaHealth);
  const cloudAuth = useStore((s) => s.cloudAuth);
  const cloudEntitlement = useStore((s) => s.cloudEntitlement);
  const setGenPanelOpen = useStore((s) => s.setGenPanelOpen);
  const genEditing = useStore((s) => s.genEditing);
  const interactiveEditing = readOnly || snapshot ? null : genEditing;
  const floatingEditing = interactiveEditing === "edit";
  const setGenEditing = useStore((s) => s.setGenEditing);
  const setActiveJob = useStore((s) => s.setActiveJob);
  const cancelGeneration = useStore((s) => s.cancelGeneration);
  const startGeneration = useStore((s) => s.startGeneration);
  const sendGenRevise = useStore((s) => s.sendGenRevise);
  const reusePromptToBoard = useStore((s) => s.reusePromptToBoard);
  const armBoardAgent = useStore((s) => s.armBoardAgent);
  const reloadPresets = useStore((s) => s.reloadPresets);
  const runningJobCount = useStore((s) => countLimitedGenerationJobs(s.genJobs));

  // 把当前会话首轮 prompt 登记为用途（preset）的 inline 起名态。
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [presetSaved, setPresetSaved] = useState(false);
  // 续轮「编辑」的目标轮 id（revise 坞预载该轮组稿；null = 底部对话框空编辑器开局）。
  const [editTurnId, setEditTurnId] = useState<number | null>(null);
  // 生成图放大查看（Lightbox）：images = activeJob 各轮图拍平，index = 全局下标。
  const [lightbox, setLightbox] = useState<{ images: string[]; index: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const liveJob = useGenerationJob(snapshot ? null : activeJobId);
  const activeJob: GenJob | null = snapshot?.job ?? liveJob ?? null;
  // Historical canvas turns use their node ID for scrolling and their original turn key for diagnostics.
  const diagnosticJobId = snapshot ? snapshot.sourceJobId : activeJob?.id;
  const diagnosticKey = (turn: GenTurn) => turn.turnKey && (snapshot?.diagnosticTurnKeys
    ? snapshot.diagnosticTurnKeys.get(turn.turnKey) : turn.turnKey);
  const missingKeys = JSON.stringify(activeJob?.turns.filter(turn => turn.error && !hasGenerationFailureReason(turn.error))
    .map(diagnosticKey).filter(Boolean) ?? []);
  const [diagnostics, setDiagnostics] = useState<{ jobId: string; keys: string; errors: Map<string, string> }>();
  useEffect(() => {
    if (!diagnosticJobId || missingKeys === "[]") return;
    let current = true;
    const errors = new Map<string, string>();
    void api.generationDiagnostics(diagnosticJobId).then(report => {
      if (report.jobId !== diagnosticJobId) return;
      for (const attempt of report.attempts) {
        if (attempt.turnKey && attempt.status === "failed" && attempt.error && hasGenerationFailureReason(attempt.error)) {
          errors.set(attempt.turnKey, attempt.error);
        }
      }
    }).catch(() => {}).finally(() => {
      if (current) setDiagnostics({ jobId: diagnosticJobId, keys: missingKeys, errors });
    });
    return () => { current = false; };
  }, [diagnosticJobId, missingKeys]);
  function displayTurn(turn: GenTurn): GenTurn {
    if (!turn.error || hasGenerationFailureReason(turn.error)) return turn;
    const key = diagnosticKey(turn);
    const recovered = diagnostics?.jobId === diagnosticJobId && diagnostics?.keys === missingKeys ? diagnostics : undefined;
    const reason = key && recovered?.errors.get(key);
    return { ...turn, error: reason || (diagnosticJobId && key && !recovered
      ? "本轮生成失败，正在读取失败原因。" : "本轮生成失败，未能读取具体原因。") };
  }

  // 历史任务也必须重新读取当前权益；降级后不可通过续改/重试绕过 BYO 门控。
  const turnProviderIssue = (turn?: GenTurn) => activeJob
    ? generationProviderIssue(turn?.provider ?? activeJob.provider, { cloudAuth, cloudEntitlement, codexHealth, dreaminaHealth })
    : null;
  const firstIssue = retryAvailability(activeJob?.turns[0]);
  const latestIssue = turnProviderIssue(activeJob?.turns[activeJob.turns.length - 1]);
  // 失败重试续轮与成功结果的新版本都遵守并行上限。
  const canRetryFirst = canStartAnotherJob(cloudEntitlement, runningJobCount, activeJob?.turns[0]?.provider ?? activeJob?.provider ?? "codex");

  const imageCount = useMemo(
    () => activeJob?.turns.reduce((n, t) => n + t.images.length, 0) ?? 0,
    [activeJob]
  );
  // 跨轮 Lightbox：把 activeJob 各轮图拍平成一个列表；每轮记起始 offset，点某图算出全局 index。
  const allImages = useMemo(() => activeJob?.turns.flatMap((t) => t.images) ?? [], [activeJob]);
  const turnsWithOffset = useMemo(() => {
    if (!activeJob) return [];
    let offset = 0;
    return activeJob.turns.map((t) => {
      const imageOffset = offset;
      offset += t.images.length;
      return { turn: t, imageOffset };
    });
  }, [activeJob]);

  // 首轮参考图完整 asset：传给 TurnView——chip 视图还原参考图节点用；纯文本回退时在气泡上方展示缩略图「附件」。
  const firstRefAssets = useMemo(() => activeJob?.turns[0]?.refAssets ?? activeJob?.refAssets ?? [], [activeJob]);
  // 会话最近一次产出（最后一个有图的轮）：编辑坞左侧「上次结果」缩略图，组稿时对照参考；
  // offset = 该轮在 allImages 拍平序列中的起始下标（点开放大后可跨全轮导航）。
  const lastImageTurn = useMemo(() => {
    let found: { images: string[]; offset: number } | null = null;
    for (const { turn, imageOffset } of turnsWithOffset) {
      if (turn.images.length > 0) found = { images: turn.images, offset: imageOffset };
    }
    return found;
  }, [turnsWithOffset]);
  // 参考图「附件」点开放大：Lightbox 用原图（store_path），与产出图各自独立成组。
  const refLightboxImages = useMemo(
    () => firstRefAssets.map((a) => a.store_path).filter((p): p is string => !!p),
    [firstRefAssets]
  );

  // 会话分组（「重新编辑」的版本分支）：同 conversationId 的 job 依创建顺序排列，
  // 首条用户消息下方用 ←/→ 切换编辑前后的版本（agent 应用式）。
  const conversationKey = activeJob?.conversationId ?? activeJob?.id ?? null;
  const variantJobIds = useMemo(
    () =>
      conversationKey
        ? genJobOrder.filter((jid) => {
            const j = genJobs[jid];
            return j && (j.conversationId ?? j.id) === conversationKey;
          })
        : [],
    [genJobOrder, genJobs, conversationKey]
  );
  const variantIndex = activeJobId ? variantJobIds.indexOf(activeJobId) : -1;
  const variantNav =
    variantJobIds.length > 1 && variantIndex >= 0
      ? {
          index: variantIndex + 1,
          total: variantJobIds.length,
          onPrev: () => setActiveJob(variantJobIds[variantIndex - 1]),
          onNext: () => setActiveJob(variantJobIds[variantIndex + 1]),
        }
      : undefined;

  // 会话标题随内容而定：首轮编辑框原文的第一个非空行（悬停看全文）；无会话时回退默认名。
  const firstUserText = activeJob?.turns[0]?.promptRaw || activeJob?.turns[0]?.prompt || "";
  const sessionTitle = useMemo(() => generationSessionTitle(firstUserText), [firstUserText]);

  // 新结果落地或新轮追加时把滚动体拉到底，让最新内容进视野。用标量作依赖——打字/流式
  // 刷字不触发；turnCount 覆盖底部对话框发送：坞内发送后回会话视图（滚动体重挂载），
  // 新一轮用户气泡 + 生成中占位需滚到可见（imageCount 要等图落地才变）。
  const turnCount = activeJob?.turns.length ?? 0;
  const latestError = followLatest ? activeJob?.turns[turnCount - 1]?.error : undefined;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (snapshot && !followLatest) {
      el.querySelector<HTMLElement>(`[data-generation-turn-key="${CSS.escape(snapshot.selectedTurnKey)}"]`)?.scrollIntoView({ block: "nearest" });
    } else el.scrollTo({ top: el.scrollHeight, behavior: followLatest ? "auto" : "smooth" });
  }, [imageCount, turnCount, activeJobId, snapshot?.selectedTurnKey, followLatest, latestError]);

  const running = !!activeJob?.running;

  // 「重新编辑」（首轮气泡 icon）：会话收起为底部编辑坞（载入首轮编辑框原文，创作板同等编辑），
  // 瀑布流露出并进入点图插 chip 模式；改完发送 = 用新组稿开新会话（版本分支）。
  function startEdit() {
    if (snapshot) { snapshot.onReuse(snapshot.job.turns[0]); return; }
    if (running) return;
    setEditTurnId(null);
    setGenEditing("edit");
  }

  // 续轮气泡的「编辑」（与首轮同款交互，语义按对话映射）：载入**该轮**组稿（原文 + 组稿时挑的
  // 参考图）进底部编辑坞；改完发送 = 在会话下方追加新一轮（resume，原轮保留可对比）。首轮编辑
  // 的「新版本分支」形态对续轮不适用——分支 = 新会话，只有首轮组稿能开。
  function startTurnEdit(turn: GenTurn) {
    if (running) return;
    setEditTurnId(turn.id);
    setGenEditing("revise");
  }

  // 续轮和失败末轮重试均追加新轮，保留旧结果，并重放该轮实际下发的完整参考图和提示词。
  function historicalCloudVideoFailure(turn: GenTurn | undefined): boolean {
    return !!activeJob && !!turn?.error && (turn.media ?? activeJob.media) === "video"
      && (turn.provider ?? activeJob.provider).startsWith("bowerbird-cloud")
      && activeJob.turns[activeJob.turns.length - 1]?.id !== turn.id;
  }

  // 已提交的 Cloud 视频只取回原单，无须重新购买生成额度。
  function retryAvailability(turn?: GenTurn) {
    if (turn?.error && activeJob && (turn.media ?? activeJob.media) === "video" && isCloudProvider(turn.provider ?? activeJob.provider)) {
      return cloudAuth?.cloud_available && cloudAuth.logged_in ? null : turnProviderIssue(turn);
    }
    return turnProviderIssue(turn);
  }

  function retryTurn(turn: GenTurn) {
    if (running || !activeJob || retryAvailability(turn) || historicalCloudVideoFailure(turn)) return;
    if (activeJob && turn.error && (turn.media ?? activeJob.media) === "video" && (turn.provider ?? activeJob.provider).startsWith("bowerbird-cloud")) {
      void api.recoverCloudVideo(activeJob.id).catch(error => notifyError(error, "原视频取回失败"));
      return;
    }
    const provider = normalizeGenerationProvider(turn.provider || activeJob.provider);
    const parent = generationParentLocator(activeJob.id, activeJob.turns, assets, { beforeTurnId: turn.id });
    void sendGenRevise(activeJob.id, turn.prompt, provider, {
      generation: { media: turn.media ?? activeJob.media, videoOptions: turn.videoOptions ?? activeJob.videoOptions },
      ratio: turn.ratio ?? activeJob.lastRatio,
      rawPrompt: turn.promptRaw ?? undefined,
      references: turn.refAssets,
      referenceNodeIds: turn.referenceNodeIds,
      exactReferences: turn.refs ?? (!activeJob.sessionId || (turn.media ?? activeJob.media) === "video"
        ? turn.refAssets?.flatMap((asset) => asset.store_path ? [asset.store_path] : []) ?? activeJob.lastRefs
        : undefined),
      parentNodeId: parent.nodeId,
      parentAssetPath: parent.storePath,
      creativeRelation: "retry",
      // 保留轮次投影位置；同一 job 的轮次在画板归并为一张会话卡。
      retryAnchorNodeId: turn.error && turn.turnKey
        ? generationPromptNodeId(activeJob.id, turn.turnKey)
        : null,
    }).catch((error) => notifyError(error, "重试生成未能启动"));
  }

  // 「重试」（首轮气泡 icon）：等价于「重新编辑」后不改内容直接发送——首轮组稿（完整 prompt +
  // 参考图 + 比例 + provider）原样重发，归入同一会话开新版本分支（会话内 ←/→ 切换、瀑布流同组轮播）。
  function retryFirstTurn() {
    if (running || !activeJob || firstIssue) return;
    const first = activeJob.turns[0];
    if (first?.error) {
      retryTurn(first);
      return;
    }
    const parent = generationParentLocator(
      activeJob.id,
      activeJob.turns,
      assets,
      first ? { atTurnId: first.id } : {},
    );
    const provider = normalizeGenerationProvider(first?.provider ?? activeJob.provider);
    void startGeneration(
      first?.prompt ?? activeJob.lastPrompt,
      activeJob.refAssets,
      first?.ratio ?? activeJob.lastRatio,
      provider,
      first?.promptRaw ?? undefined,
      activeJob.conversationId ?? activeJob.id,
      activeJob.sessionId ?? undefined,
      undefined,
      activeJob.visualProfileId ?? activeJob.visualProfile?.profileId ?? null,
      activeJob.projectId && activeJob.threadId
        ? {
            projectId: activeJob.projectId,
            threadId: activeJob.threadId,
            parentNodeId: parent.nodeId,
            parentAssetPath: parent.storePath,
            relation: "retry",
            referenceNodeIds: first?.referenceNodeIds,
          }
        : undefined,
      false,
      { media: first?.media ?? activeJob.media, videoOptions: first?.videoOptions ?? activeJob.videoOptions },
    ).catch((error) => notifyError(error, "重试生成未能启动"));
  }

  // 出图气泡底部「开启 Agent 模式再试一次」链接：回主界面（关会话面板/编辑坞/详情页），
  // 首轮组稿（编辑框原文 + 参考图）载入创作板，激活正式 Agent 开关并右上角 toast 提示。
  function retryWithAgent(turn: GenTurn) {
    if (!activeJob) return;
    const parent = generationParentLocator(activeJob.id, activeJob.turns, assets, { beforeTurnId: turn.id });
    const outputPath = parent.storePath;
    const parentAsset = parent.asset;
    if (outputPath && activeJob.projectId && activeJob.threadId && !parentAsset) {
      notify("结果仍在同步到项目，请稍后再开启 Agent 模式", "info");
      return;
    }
    const refs = parentAsset
      ? [parentAsset, ...(turn.refAssets ?? activeJob.refAssets).filter((asset) => asset.id !== parentAsset.id)]
      : turn.refAssets ?? activeJob.refAssets;
    reusePromptToBoard(
      turn.promptRaw || turn.prompt || activeJob.lastPrompt,
      refs,
      activeJob.dimAssets,
      parentAsset && activeJob.projectId && activeJob.threadId
        ? {
            projectId: activeJob.projectId,
            threadId: activeJob.threadId,
            parentNodeId: parent.nodeId,
            parentAssetId: parentAsset.id,
          }
        : null,
    );
    armBoardAgent();
    notifySuccess("Agent 模式已开启");
  }

  // 把 activeJob 首轮 prompt 登记为用途（preset）：起名 → createPreset + 刷新下拉。
  async function saveGenPreset() {
    const name = presetName.trim();
    if (!name || !activeJob?.lastPrompt) return;
    try {
      await api.createPreset(name, activeJob.lastPrompt);
      await reloadPresets();
      setSavingPreset(false);
      setPresetName("");
      setPresetSaved(true);
      setTimeout(() => setPresetSaved(false), 1500);
    } catch (e) {
      console.error("createPreset failed", e);
    }
  }

  // 首轮气泡下方的会话级操作（icon）：重新编辑 / 重试 / 复用到创作板 / 登记为用途。
  const firstTurnActions =
    !running && activeJob?.lastPrompt ? (
      <div className="flex flex-col items-end gap-1.5">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={startEdit}
            className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent"
            title="重新编辑：生成新版本"
            aria-label="重新编辑首轮"
          >
            <Pencil size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={retryFirstTurn}
            disabled={!!snapshot || !!firstIssue || !canRetryFirst || historicalCloudVideoFailure(activeJob.turns[0])}
            className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent disabled:opacity-40"
            aria-label="重试首轮"
            title={
              snapshot
                ? "请复用提示词后生成"
                : historicalCloudVideoFailure(activeJob.turns[0]) ? "旧视频任务不支持在此取回"
                : firstIssue
                ? firstIssue.message
                : !canRetryFirst
                  ? "已达当前档位的并行生成上限"
                  : activeJob.turns[0]?.error ? "重试：在当前会话追加一轮" : "重试：首轮组稿原样重发，结果作为同一会话的新版本（←/→ 切换）"
            }
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => snapshot ? snapshot.onReuse(snapshot.job.turns[0]) :
              reusePromptToBoard(
                activeJob!.turns[0]?.promptRaw || activeJob!.lastPrompt,
                undefined,
                activeJob!.dimAssets,
              )
            }
            className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent"
            title="把编辑框原文 + 参考图载入创作板，可在其基础上编辑后重新生成"
            aria-label="复用首轮到创作板"
          >
            <Copy size={13} aria-hidden="true" />
          </button>
          {/* 「登记为用途」（preset）：功能未完成，随 PRESET_FEATURE_ENABLED 隐藏。 */}
          {PRESET_FEATURE_ENABLED && !snapshot && (
            <button
              type="button"
              onClick={() => setSavingPreset(true)}
              disabled={savingPreset || presetSaved}
              className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent disabled:opacity-40"
              title="把首轮编辑框原文登记为一个用途（之后可在创作板编辑/删除）"
              aria-label="登记为用途"
            >
              <Bookmark size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        {PRESET_FEATURE_ENABLED && savingPreset && (
          <div className="flex gap-1.5">
            <input
              autoFocus
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveGenPreset();
                if (e.key === "Escape") setSavingPreset(false);
              }}
              placeholder="用途名"
              className="w-32 rounded bg-panel2 px-2 py-1 text-xs text-ink outline-none ring-1 ring-edge focus:ring-accent"
            />
            <button
              onClick={saveGenPreset}
              disabled={!presetName.trim()}
              className="shrink-0 rounded bg-accent px-2 py-1 text-xs font-semibold text-black disabled:opacity-50"
            >
              保存
            </button>
            <button
              type="button"
              aria-label="取消新建用途"
              onClick={() => {
                setSavingPreset(false);
                setPresetName("");
              }}
              className="shrink-0 rounded bg-panel2 px-2 py-1 text-xs text-ink hover:bg-edge"
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        )}
      </div>
    ) : undefined;

  // 续轮气泡下方的轮级操作（icon，与首轮同款样式）：编辑 / 重试。复用同 job 不占并行槽，
  // 仅按 provider 健康门控重试。
  function turnActions(turn: GenTurn) {
    if (snapshot) return <button type="button" onClick={() => snapshot.onReuse(turn)}
      className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent"
      aria-label="复用这一轮到创作板"
      title="把编辑框原文 + 参考图载入创作板，可在其基础上编辑后重新生成"><Copy size={13} aria-hidden="true" /></button>;
    if (running || !activeJob?.sessionId) return undefined;
    const issue = retryAvailability(turn);
    return (
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => startTurnEdit(turn)}
          className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent"
          title="编辑这一轮并继续生成"
          aria-label="编辑这一轮并继续生成"
        >
          <Pencil size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => retryTurn(turn)}
          disabled={!!issue || historicalCloudVideoFailure(turn)}
          className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel2 hover:text-accent disabled:opacity-40"
          aria-label="重试这一轮"
          title={
            issue
              ? issue.message
              : historicalCloudVideoFailure(turn) ? "旧视频任务不支持在此取回"
              : "重试：这一轮的组稿原样重发（接在会话下方，原轮保留）"
          }
        >
          <RotateCcw size={13} aria-hidden="true" />
        </button>
      </div>
    );
  }

  // 会话 → 编辑坞过渡：进入坞时会话视图不瞬间卸载，先播 gen-view-out（180ms 下沉淡出，
  // 与坞的 gen-dock-in 上滑交叠）再于 200ms 后卸载。状态用「已隐藏」反逻辑且初值 false——
  // 点击进入坞的渲染帧 effect 尚未执行，凭 !sessionHidden 同帧保住会话挂载，退场动画从
  // 第一帧开始；若用「退场中」正逻辑，首帧会话即被卸载（硬切），动画只能下一帧补播。
  const [sessionHidden, setSessionHidden] = useState(false);
  useEffect(() => {
    if (!floatingEditing) {
      setSessionHidden(false);
      return;
    }
    const t = setTimeout(() => setSessionHidden(true), 200);
    return () => clearTimeout(t);
  }, [floatingEditing]);

  return (
    <>
      {(floatingEditing && activeJob) && (
        // 首轮重新编辑：面板收起为底部浮动
        // 编辑卡片（不左右通铺，上方两角圆角），上方露出瀑布流选图。
        // 定位（-translate-x-1/2）在外层、入场动画（transform）在内层，互不覆盖。
        <div className="pointer-events-auto absolute bottom-0 left-1/2 z-10 w-[min(896px,100%)] -translate-x-1/2">
          <GenEditComposer
            key={`${activeJob.id}:${interactiveEditing}:${editTurnId ?? "new"}`}
            job={activeJob}
            assets={assets}
            mode="edit"
            runningJobCount={runningJobCount}
            recentImages={lastImageTurn?.images ?? []}
            onOpenRecent={(k) =>
              lastImageTurn && setLightbox({ images: allImages, index: lastImageTurn.offset + k })
            }
            preloadTurn={
              editTurnId != null
                ? activeJob.turns.find((t) => t.id === editTurnId) ?? null
                : null
            }
            onExit={() => {
              setGenEditing(null);
              setEditTurnId(null);
            }}
          />
        </div>
      )}
      {(!floatingEditing || !activeJob || !sessionHidden) && (
        // 会话全屏视图：进入编辑坞的 200ms 内保留挂载播退场（gen-view-out 下沉淡出，
        // pointer-events-none 让位给坞/瀑布流），从编辑坞回来时 gen-view-in 淡入上移。
        // 无 job 时即使 genEditing 也落在此分支（坞无会话可载，退回会话空态）。
        <GenerationSessionSurface jobId={snapshot ? snapshot.sourceJobId : activeJob?.id}
          className={`${embedded ? "flex min-h-0 flex-1 flex-col bg-canvas" : "absolute inset-0 z-10 flex flex-col bg-canvas"} ${
            floatingEditing && activeJob ? "gen-view-out pointer-events-none" : ""
          }`}
        >
          <div className="gen-view-in flex min-h-0 flex-1 flex-col">
      {!embedded && (
        <>
          {/* 旧会话回退仍自带头部；项目工作区由 CanvasWorkspace 的统一 inspector shell 持有。 */}
          <div className="flex min-h-[38px] shrink-0 items-center gap-2 border-b border-edge bg-canvas/90 px-3 py-1">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-lime/10 text-lime">
              <Images size={14} />
            </span>
            <strong
              className="min-w-0 max-w-[320px] truncate text-xs font-semibold"
              title={firstUserText || "生成会话"}
            >
              {sessionTitle}
            </strong>
            {activeJob && (
              <span className="shrink-0 rounded-full border border-edge px-2 py-0.5 text-[11px] text-muted">
                {activeJob.turns.length} 轮 · {imageCount} 图
                {` · ${activeJob.media === "video" && activeJob.videoOptions ? videoModelLabel(activeJob.videoOptions.model_version) : imageProviderLabel(activeJob.provider, cloudEntitlement, null)}`}
              </span>
            )}
            {readOnly && <span className="rounded-full border border-edge px-2 py-0.5 text-[10px] text-muted">旧会话 · 只读</span>}
            {running && (
              <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-lime">
                <span className="h-1.5 w-1.5 animate-pulse motion-reduce:animate-none rounded-full bg-lime" />
                生成中
              </span>
            )}
            <button
              onClick={() => setGenPanelOpen(false)}
              className="app-icon-button ml-auto"
              title="收起（回到瀑布流，生成照常后台跑）"
              aria-label="收起生成会话"
            >
              <X size={16} />
            </button>
          </div>
          <div className="hatch-divider" aria-hidden="true"><span /></div>
        </>
      )}

      {/* 会话主体：用户消息（右）↔ 助手产出（左），纵向时间线 */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-5" onLoadCapture={event => {
        // A new image acquires its height after the turn has already been appended.
        if (followLatest && event.target instanceof HTMLImageElement &&
          event.target.closest<HTMLElement>("[data-generation-turn-key]")?.dataset.generationTurnKey === snapshot?.selectedTurnKey) {
          const el = scrollRef.current;
          el?.scrollTo({ top: el.scrollHeight });
        }
      }}>
        {!activeJob || turnsWithOffset.length === 0 ? (
          <div className="flex h-full items-center justify-center text-sm text-muted">
            尚未开始会话。在创作板组稿后点「✓ 发送」生成。
          </div>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-6">
            {turnsWithOffset.map(({ turn, imageOffset }, i) => {
              const retryIssue = retryAvailability(turn);
              return <TurnView
                key={turn.id}
                turn={displayTurn(turn)}
                provider={turn.provider ?? activeJob.provider}
                index={i}
                busy={running && i === turnsWithOffset.length - 1}
                previewUrl={activeJob.preview?.turnKey === turn.turnKey ? activeJob.preview?.dataUrl : undefined}
                progressLabel={generationProgressLabel(activeJob)}
                streaming={running && i === turnsWithOffset.length - 1 ? activeJob.streaming : ""}
                imageOffset={imageOffset}
                visualProfile={activeJob.visualProfile}
                refAssets={i === 0 ? firstRefAssets : undefined}
                actions={readOnly ? undefined : i === 0 ? firstTurnActions : turnActions(turn)}
                variantNav={!readOnly && !snapshot && i === 0 ? variantNav : undefined}
                previewOutput={previewOutput?.path && turn.images.includes(previewOutput.path) ? previewOutput.path : undefined}
                onOpenLightbox={(g) => {
                  if (previewOutput) previewOutput.onSelect(allImages[g]);
                  else setLightbox({ images: allImages, index: g });
                }}
                onOpenRefLightbox={(r) =>
                  setLightbox({ images: refLightboxImages, index: r })
                }
                onOpenTurnRefs={(imgs, i) => setLightbox({ images: imgs, index: i })}
                onAgentRetry={readOnly || snapshot || (turn.media ?? activeJob.media) === "video" ? undefined : () => retryWithAgent(turn)}
                onRetry={() => retryTurn(turn)}
                canRetry={!readOnly && !snapshot && !retryIssue && !running && !historicalCloudVideoFailure(turn)}
                retryReason={readOnly ? "旧会话回退只读；请完成迁移后在创作中继续" : historicalCloudVideoFailure(turn) ? "旧视频任务不支持在此取回" : retryIssue?.message}
              />;
            })}
          </div>
        )}
      </div>

      {/* 续轮就地在详情底部编辑，详情与历史始终可见。 */}
      {!(snapshot && readOnly) && <div className="shrink-0 border-t border-edge bg-panel p-4">
        {snapshot ? (
          <button type="button" onClick={() => snapshot.onReuse(snapshot.job.turns[snapshot.job.turns.length - 1])}
            className="w-full rounded bg-panel2 px-2.5 py-2 text-left text-xs text-muted ring-1 ring-edge transition-colors hover:text-ink hover:ring-accent">
            复用提示词继续创作
          </button>
        ) : readOnly ? (
          <div className="text-center text-[10px] text-muted">旧会话仅供核对；不会继续生成、重试、取消或登记新状态。</div>
        ) : running ? (
          <button
            onClick={() => cancelGeneration()}
            className="w-full rounded-md border border-edge bg-panel2 px-3 py-2 text-sm font-semibold text-ink hover:text-[var(--bb-danger-strong)]"
          >
            {activeJob?.media === "video" ? "停止本地查询（远端可能仍在生成并已扣费）" : "取消生成"}
          </button>
        ) : activeJob && interactiveEditing === "revise" ? (
          <GenEditComposer
            key={`${activeJob.id}:revise:${editTurnId ?? "new"}`}
            inline
            job={activeJob}
            assets={assets}
            mode="revise"
            runningJobCount={runningJobCount}
            recentImages={[]}
            onOpenRecent={() => {}}
            preloadTurn={editTurnId != null ? activeJob.turns.find(turn => turn.id === editTurnId) ?? null : null}
            onExit={() => { setGenEditing(null); setEditTurnId(null); }}
          />
        ) : activeJob?.sessionId ? (
          <div className="space-y-1">
            {latestIssue && <ProviderIssueNotice issue={latestIssue} className="text-xs text-muted" />}
            <button
              type="button"
              onClick={() => {
                setEditTurnId(null);
                setGenEditing("revise");
              }}
              className="w-full rounded bg-panel2 px-2.5 py-2 text-left text-xs text-muted ring-1 ring-edge transition-colors hover:text-ink hover:ring-accent"
              title="在详情底部继续对话，发送后结果接在当前会话下方"
            >
              {activeJob.media === "video" ? "继续创作视频——请明确选择参考素材，每次发送会创建新的即梦视频任务" : "继续对话——提修改意见（如：背景改成白天、去掉霓虹…），或点瀑布流图片加参考图"}
            </button>
          </div>
        ) : (
          <div className="text-[10px] text-muted">
            {latestIssue
              ? <ProviderIssueNotice issue={latestIssue} />
              : "🎨 在创作板点「✓ 发送」开始一个生成会话；出图后可在此继续对话迭代。"}
          </div>
        )}
        {!readOnly && !running && activeJob?.provider === "minimax-h3-image" && activeJob.submitId && activeJob.turns[activeJob.turns.length - 1]?.error && (
          <button type="button" className="mt-2 w-full rounded border border-accent px-3 py-2 text-xs text-accent"
            onClick={() => void api.recoverH3Image(activeJob.id).then(() => useStore.getState().loadGenJobs()).catch(error => notifyError(error, "取回图片失败"))}>
            取回原 H3 图片
          </button>
        )}
        {!readOnly && !running && activeJob?.media === "video" && (activeJob.submitId || isCloudProvider(activeJob.provider)) && activeJob.turns[activeJob.turns.length - 1]?.error && (
          <button type="button" className="mt-2 w-full rounded border border-accent px-3 py-2 text-xs text-accent"
            onClick={() => void (isCloudProvider(activeJob.provider) ? api.recoverCloudVideo(activeJob.id) : api.jimengRetrieveOrphan(activeJob.submitId!, activeJob.lastPrompt, activeJob.id))
              .then(() => useStore.getState().loadGenJobs()).catch((error) => notifyError(error, "取回视频失败"))}>
            取回已提交的视频（继续查询，不重新生成）
          </button>
        )}
      </div>}
          </div>
        </GenerationSessionSurface>
      )}
      {lightbox && (
        <Lightbox
          onAddVideoFrame={onAddVideoFrame}
          onSaveVideoTrim={onSaveVideoTrim}
          videoSourceKey={videoSourceKey(assets.find(asset => asset.store_path === lightbox.images[lightbox.index]))}
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onIndexChange={(i) => setLightbox({ ...lightbox, index: i })}
        />
      )}
      {/* generating 在此仅用于抑制空态下的提示文案（有 job 在跑时给一句反馈），核心状态走 activeJob.running。 */}
      {generating && !activeJob && !interactiveEditing && (
        <div className="pointer-events-none absolute bottom-20 left-1/2 -translate-x-1/2 text-[10px] text-muted">
          生成中…
        </div>
      )}
    </>
  );
}

/**
 * 会话一轮：用户消息气泡（prompt + 首轮参考图附件，右侧）+ 助手块（产出图 / 流式过程 /
 * 失败重试，左侧带头像），agent 对话式时间线。
 */
function TurnView({
  turn,
  provider,
  index,
  busy,
  previewUrl,
  progressLabel,
  streaming,
  imageOffset,
  visualProfile,
  refAssets,
  actions,
  variantNav,
  previewOutput,
  onOpenLightbox,
  onOpenRefLightbox,
  onOpenTurnRefs,
  onAgentRetry,
  onRetry,
  canRetry,
  retryReason,
}: {
  turn: GenTurn;
  provider: GenJob["provider"];
  index: number;
  busy: boolean;
  previewUrl?: string;
  progressLabel: string;
  streaming: string;
  imageOffset: number;
  visualProfile?: VisualProfileCapsule | null;
  refAssets?: Asset[];
  actions?: ReactNode;
  variantNav?: { index: number; total: number; onPrev: () => void; onNext: () => void };
  previewOutput?: string;
  onOpenLightbox: (globalIdx: number) => void;
  onOpenRefLightbox?: (refIdx: number) => void;
  /** 续轮参考图点开放大（images = 本轮 refs store_path 列表）。 */
  onOpenTurnRefs?: (images: string[], index: number) => void;
  /** 出图气泡底部「开启 Agent 模式再试」链接点击（载入首轮组稿 + 激活 Agent 开关）。 */
  onAgentRetry?: () => void;
  onRetry: () => void;
  canRetry: boolean;
  retryReason?: string;
}) {
  // 用户气泡显示编辑框原文（与右键「复用生成提示词」同一数据）；实际发送的完整文本
  // （用途注入等铺开后的 prompt）收进 thinking 式折叠。只要本轮有原文 + 实际发送内容
  // 就保留折叠入口——dreamina/codex CLI 直发无铺开时二者相同，也允许核对发送给引擎的
  // 完整提示词（原条件要求二者不同才显示，直发会话会缺失该 toggle）。
  const displayText = turn.promptRaw?.trim() ? turn.promptRaw : turn.prompt;
  const failure = turn.error ? generationFailure(turn.error, { provider }) : null;
  const failureSettings = failure?.settings;
  const hasCompiled = !!turn.promptRaw?.trim() && !!turn.prompt.trim();
  // chip 气泡（创作板同款只读渲染）各轮一致：首轮参考图来自 job.refAssets（恢复链路完整
  // asset），续轮来自该轮组稿挑选（turn.refAssets，恢复/回看由历史 ref_assets 重建）。
  const chipRefs = refAssets ?? turn.refAssets;
  const chipView = !!turn.promptRaw?.trim() && !!chipRefs;
  const [expanded, setExpanded] = useState(false);
  const [showCompiled, setShowCompiled] = useState(false);
  // 生成中实时计时（完成/失败后改用 turn.durationMs，不再跳）。
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!busy || !turn.startedAt) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [busy, turn.startedAt]);
  const elapsedLabel = busy && turn.startedAt ? fmtDuration(now - turn.startedAt) : null;
  const durationLabel = turn.durationMs != null ? fmtDuration(turn.durationMs) : null;
  const turnEntitlement = useStore((s) => s.cloudEntitlement);
  const viaLabel = turn.media === "video" && turn.videoOptions ? videoModelLabel(turn.videoOptions.model_version)
    : turn.provider ? imageProviderLabel(turn.provider, turnEntitlement, null) : null;
  const refThumbs = (refAssets ?? [])
    .map((a) => ({ src: a.thumb_path ?? a.store_path ?? "", name: a.name }))
    .filter((t) => t.src);
  // 各轮「附件」缩略图：首轮用完整 asset（带名称）；续轮用 turn.refs（本轮实际下发的参考图，
  // 含后端合并的上一轮产出图——发送时 started 事件回填 / 历史恢复从 meta 重建）。
  const turnRefThumbs: { src: string; name: string }[] =
    index === 0
      ? refThumbs
      : (turn.refs ?? [])
          .map((p) => ({ src: p, name: p.split(/[\\/]/).pop() ?? p }))
          .filter((t) => t.src);

  return (
    <div className="flex flex-col gap-2.5" data-generation-turn-key={turn.turnKey} data-preview-turn={previewOutput ? true : undefined}>
      {/* 用户消息：右侧气泡；各轮气泡上方常驻参考图「附件」缩略图（可点开放大）——
          续轮同样展示（用户需要看到上一轮产出图被带上了） */}
      <div className="flex flex-col items-end gap-1.5">
        {turnRefThumbs.length > 0 && (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
            {turnRefThumbs.map((t, j) => (
              <button
                key={t.src}
                type="button"
                onClick={() =>
                  index === 0
                    ? onOpenRefLightbox?.(j)
                    : onOpenTurnRefs?.(turn.refs ?? [], j)
                }
                className="cursor-zoom-in"
                aria-label={`放大参考图 ${j + 1}`}
              >
                <MediaPreview
                  src={convertFileSrc(t.src)} videoPath={t.src}
                  alt={t.name}
                  draggable={false}
                  className="h-12 w-12 rounded border border-edge object-cover hover:border-accent/60"
                />
              </button>
            ))}
          </div>
        )}
        {chipView ? (
          // 只读 chip 气泡：与创作板编辑框同款节点渲染（缩略图 + 维度高亮），点击展开/收起全文。
          <div
            role="button"
            tabIndex={0}
            onClick={() => setExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setExpanded((v) => !v);
              }
            }}
            // 无 title tooltip：气泡内 chip 悬停已有各自的放大图/正文浮层，容器级「展开全文」提示是噪音；
            // 折叠态由内容截断本身暗示可点，aria-label 保留无障碍语义。
            aria-label={expanded ? "收起全文" : "展开全文"}
            className={`max-w-[85%] cursor-pointer overflow-hidden rounded-lg rounded-br-sm border border-edge bg-panel2 px-2.5 py-2 text-left text-ink transition-[max-height] ${
              expanded ? "max-h-none" : "max-h-48"
            }`}
          >
            <ReadonlyPrompt prompt={displayText} references={chipRefs!} />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? "收起全文" : "展开全文"}
            className={`max-w-[85%] rounded-lg rounded-br-sm border border-edge bg-panel2 px-3 py-2 text-left text-xs leading-relaxed text-ink ${
              expanded ? "" : "line-clamp-5"
            }`}
          >
            <span className="whitespace-pre-wrap">{displayText}</span>
          </button>
        )}
        {/* 版本切换（ChatGPT 式）：编辑前后的分支同属一个会话，←/→ 切换查看 */}
        {variantNav && (
          <div className="flex items-center gap-0.5 text-[10px] text-muted">
            <button
              type="button"
              onClick={variantNav.onPrev}
              disabled={variantNav.index <= 1}
              className="flex h-5 w-5 items-center justify-center rounded hover:bg-panel2 hover:text-ink disabled:opacity-30"
              aria-label="上一个版本"
            >
              <ChevronLeft size={12} />
            </button>
            <span className="tabular-nums">
              {variantNav.index} / {variantNav.total}
            </span>
            <button
              type="button"
              onClick={variantNav.onNext}
              disabled={variantNav.index >= variantNav.total}
              className="flex h-5 w-5 items-center justify-center rounded hover:bg-panel2 hover:text-ink disabled:opacity-30"
              aria-label="下一个版本"
            >
              <ChevronRight size={12} />
            </button>
          </div>
        )}
        {/* 同一栏：左 = thinking 式折叠（实际发给 AI 的完整文本，与气泡列左对齐、toggle 前后位置不动），
            右 = 会话级操作 icon（重新编辑 / 复用到创作板 / 登记为用途） */}
        {(hasCompiled || actions) && (
          <div className="flex w-[85%] items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              {hasCompiled && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowCompiled((v) => !v)}
                    className="flex items-center gap-1 text-[10px] text-muted hover:text-accent"
                  >
                    <span className={`transition-transform ${showCompiled ? "rotate-90" : ""}`}>▸</span>
                    {showCompiled ? "收起完整提示词" : "发送的完整提示词"}
                  </button>
                  {showCompiled && (
                    <pre className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap rounded border border-edge bg-panel px-3 py-2 font-mono text-[10.5px] leading-4 text-muted">
                      {turn.prompt}
                    </pre>
                  )}
                </>
              )}
            </div>
            <div className="shrink-0">{actions}</div>
          </div>
        )}
      </div>

      {/* 助手块：左侧头像 + 产出 */}
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-lime/10 text-lime">
          <Sparkles size={13} />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          {(viaLabel || durationLabel || previewOutput) && (
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted">
              {viaLabel && <span>via {viaLabel}</span>}
              {durationLabel && <span>{viaLabel ? "· " : ""}用时 {durationLabel}</span>}
              {previewOutput && <span className="text-accent">当前预览</span>}
            </div>
          )}
          {turn.media === "video" && turn.provider === "jimeng" && <DreaminaTaskCredit submitId={turn.submitId} busy={busy} />}
          {turn.images.length > 0 ? (
            <>
              <div className={`grid gap-1.5 ${turn.images.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
                {turn.images.map((p, j) => (
                  // 按钮 w-fit 贴合可见图片：避免按钮占满整格导致点到图片周围背景也触发放大。
                  <button
                    key={p}
                    type="button"
                    onClick={() => onOpenLightbox(imageOffset + j)}
                    className="mx-auto block w-fit cursor-zoom-in"
                    aria-current={p === previewOutput ? true : undefined}
                    title="点击放大"
                  >
                    <MediaPreview
                      src={convertFileSrc(p)} videoPath={p}
                      alt=""
                      draggable={false}
                      className={
                        turn.images.length > 1
                          ? "max-h-[200px] w-auto max-w-full rounded border border-edge"
                          : "block max-h-[320px] w-auto max-w-full rounded border border-edge"
                      }
                    />
                  </button>
                ))}
              </div>
              {visualProfile && (
                <GenerationControlDetails
                  profile={visualProfile}
                  appliedPrompt={turn.appliedPrompt}
                />
              )}
              {/* 生成结束（出图后）气泡底部提示：效果不满意可一键带着首轮组稿转 Agent 模式重试。 */}
              {onAgentRetry && (
                <p className="text-[10px] leading-4 text-muted">
                  如觉得效果不达预期，可
                  <button
                    type="button"
                    onClick={onAgentRetry}
                    title="沿用当前内容，以 Agent 模式重试"
                    className="mx-0.5 text-accent hover:underline"
                  >
                    开启 Agent 模式
                  </button>
                  再试一次。
                </p>
              )}
            </>
          ) : failure ? (
            <div className="space-y-1.5 rounded border border-[color:color-mix(in_srgb,var(--bb-danger-strong)_35%,transparent)] bg-panel2 p-2 text-[var(--bb-danger-strong)]">
              <div className="text-[11px] font-semibold">❌ 生成失败</div>
              <pre role="alert" className="select-text whitespace-pre-wrap break-all text-[11px]">{failure.message}</pre>
              {failureSettings && <button type="button" className="text-xs text-ink underline" onClick={() => openProviderSettings(failureSettings)}>配置自有订阅</button>}
              {turn.media === "video" && turn.provider === "jimeng" && <DreaminaTaskDiagnostics submitId={turn.submitId} />}
              <button
                onClick={onRetry}
                disabled={!canRetry}
                title={canRetry ? "用同样的内容重发" : retryReason}
                className="rounded bg-panel2 px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-edge disabled:opacity-50"
              >
                ↻ 重试
              </button>
            </div>
          ) : busy ? (
            <div className="space-y-2">
              {previewUrl && <img src={previewUrl} alt="本轮生成预览" draggable={false} className="mx-auto block max-h-[320px] w-auto max-w-full object-contain" />}
              <div className="flex items-center gap-2 text-xs text-muted">
                <span className="h-1.5 w-1.5 animate-pulse motion-reduce:animate-none rounded-full bg-lime" />
                <span role="status">{progressLabel}</span>{elapsedLabel ? ` · ${elapsedLabel}` : "…"}
              </div>
              {/* 流式过程日志（codex CLI 输出），生成期间实时滚动 */}
              {streaming && (
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-edge bg-panel px-2.5 py-2 font-mono text-[10.5px] leading-4 text-muted">
                  {userErrorMessage(streaming, "生成仍在进行，请稍候。详细运行记录可从会话菜单复制。")}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function GenerationControlDetails({
  profile,
  appliedPrompt,
}: {
  profile: VisualProfileCapsule;
  appliedPrompt?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const sections: Array<{
    label: string;
    values: VisualProfileRuleValue[];
    tone: string;
  }> = [
    { label: "必须", values: profile.must, tone: "text-lime" },
    { label: "倾向", values: profile.prefer, tone: "text-accent" },
    { label: "避免", values: profile.avoid, tone: "text-[var(--bb-danger-strong)]" },
  ];

  return (
    <div className="rounded border border-edge bg-panel/70 text-[11px]">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-3 px-2.5 py-2 text-left text-muted hover:text-ink"
        aria-expanded={open}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}>▸</span>
          <span className="truncate font-medium text-ink">本次生成控制</span>
          <span className="shrink-0">视觉设定 v{profile.version}</span>
        </span>
        <span className="shrink-0 font-mono text-[9px]" title={profile.hash}>
          {profile.hash.slice(0, 8)}
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-edge px-3 py-2.5">
          {profile.summary.trim() && (
            <p className="whitespace-pre-wrap leading-4 text-muted">{profile.summary}</p>
          )}
          <p className="rounded bg-panel2 px-2 py-1.5 text-[10px] leading-4 text-muted">
            与视觉规范冲突时，以本次创作要求为准。
          </p>
          <div className="grid gap-2 sm:grid-cols-3">
            {sections.map((section) => (
              <div key={section.label} className="rounded border border-edge/80 bg-panel2/60 p-2">
                <div className={`mb-1.5 text-[10px] font-semibold ${section.tone}`}>
                  {section.label} · {section.values.length}
                </div>
                {section.values.length > 0 ? (
                  <ul className="space-y-1.5">
                    {section.values.map((rule, index) => (
                      <li key={`${rule.category}-${rule.value}-${index}`} className="leading-4 text-ink">
                        <span className="text-muted">{rule.category}：</span>
                        {rule.value}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-[10px] text-faint">无</span>
                )}
              </div>
            ))}
          </div>
          <div>
            <button
              type="button"
              onClick={() => setShowPrompt((value) => !value)}
              className="flex items-center gap-1 text-[10px] text-muted hover:text-accent"
            >
              <span className={`transition-transform ${showPrompt ? "rotate-90" : ""}`}>▸</span>
              {showPrompt ? "收起最终提示词" : "查看实际提交给生成引擎的最终提示词"}
            </button>
            {showPrompt && (
              appliedPrompt ? (
                <pre className="mt-1.5 max-h-72 overflow-y-auto whitespace-pre-wrap rounded border border-edge bg-panel px-2.5 py-2 font-mono text-[10px] leading-4 text-muted">
                  {appliedPrompt}
                </pre>
              ) : (
                <p className="mt-1.5 rounded border border-edge bg-panel px-2.5 py-2 text-[10px] leading-4 text-faint">
                  这是一条旧生成记录，当时没有单独保存最终提示词；上方冻结规则仍可准确回看。
                </p>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 会话编辑器：首轮重新编辑使用浮动坞，续轮使用详情底部内嵌输入。
 * 编辑器与创作板共用 useCreationEditor、比例及 Agent 控件；仅首轮编辑可切换模型。
 * 不持久化草稿
 * （draftKey:null，不覆盖创作板的 bowerbird.boardDraft）。两种入口：
 * - mode="edit"（首轮「重新编辑」）：载入首轮编辑框原文 + 参考图；发送 = 在**同一会话**里
 *   开新版本分支（conversationId 归组，会话面板 ←/→ 切换编辑前后）。
 * - mode="revise"（底部对话框）：空编辑器自由组稿；发送 = resume 同一 session 在会话下方
 *   追加一轮对话（一来一往），不产生版本分支。
 * 两种模式点发送都立即回会话视图（生成后台跑），取消 = 回到会话全屏视图。
 * 重新编辑可选择 provider；续轮沿用所编辑轮或会话最近一轮的 provider。
 */
function GenEditComposer({
  job,
  assets,
  mode,
  runningJobCount,
  recentImages,
  onOpenRecent,
  preloadTurn,
  onExit,
  inline = false,
}: {
  inline?: boolean;
  job: GenJob;
  assets: Asset[];
  mode: GenEditingMode;
  runningJobCount: number;
  // 左侧「上次结果」缩略图，组稿时对照参考：轮级编辑 = 该轮当时的基图（前一轮产出）；
  // 重新编辑 / 空白续轮 = 会话最近一次产出（最后一个有图的轮，新续轮自动带的就是它）。
  recentImages: string[];
  onOpenRecent: (index: number) => void;
  // revise 坞预载的轮（续轮「编辑」入口传入）：载入该轮组稿（原文 + 参考图）替代空编辑器
  // 开局；null = 底部对话框空编辑器。
  preloadTurn: GenTurn | null;
  onExit: () => void;
}) {
  const isRevise = mode === "revise";
  const startGeneration = useStore((s) => s.startGeneration);
  const sendGenRevise = useStore((s) => s.sendGenRevise);
  const setBoardActive = useStore((s) => s.setBoardActive);
  const selectedProvider = useStore((s) => s.activeGenProvider);
  const sourceTurn = preloadTurn ?? (isRevise ? job.turns[job.turns.length - 1] : job.turns[0]);
  const isVideo = (sourceTurn?.media ?? job.media) === "video";
  const [selectedVideoOptions, setVideoOptions] = useState<VideoOptions>(sourceTurn?.videoOptions ?? job.videoOptions ?? DEFAULT_VIDEO_OPTIONS);
  const [videoChannel, setVideoChannel] = useState<"jimeng" | "cloud">((sourceTurn?.provider ?? job.provider).startsWith("bowerbird-cloud") ? "cloud" : "jimeng");
  const sourceProvider = sourceTurn?.provider ?? job.provider;
  const continuationProvider = normalizeGenerationProvider(sourceProvider);
  const [reviseProvider, setReviseProvider] = useState<string | null>(null);
  const activeGenProvider = isVideo ? videoProvider(videoChannel, selectedVideoOptions) : isRevise ? reviseProvider ?? continuationProvider : selectedProvider;
  const setActiveGenProvider = useStore((s) => s.setActiveGenProvider);
  const defaultProvider = useStore((s) => s.defaultProvider);
  const setDefaultProvider = useStore((s) => s.setDefaultProvider);
  const codexHealth = useStore((s) => s.codexHealth);
  const dreaminaHealth = useStore((s) => s.dreaminaHealth);
  const cloudAuth = useStore((s) => s.cloudAuth);
  const cloudEntitlement = useStore((s) => s.cloudEntitlement);
  const canStart = canStartAnotherJob(cloudEntitlement, runningJobCount, activeGenProvider);
  const settings = useStore((s) => s.settings);
  // 底部对话框（续轮）空编辑器开局：不预填「请参考」，避免误发送占位文字。
  const {
    hostRef,
    focus,
    getDraft,
    loadPrompt,
    finalPrompt,
    rawPrompt,
    references,
    referenceNodeIds,
    dimensionSources,
    graphSources,
    agentPromptReferences,
  } = useCreationEditor({
    draftKey: null,
    initialEmpty: isRevise,
    generationJobId: job.id,
    // 维度环点扇区插进本坞（与创作板互斥挂载，任意时刻只有一个实例消费）。
    consumePendingKeyword: true,
  });
  const textWorkspace = useTextWorkspace({ scopeKey: `generation:${job.id}:${mode}:${preloadTurn?.turnKey ?? "current"}`, projectId: job.projectId ?? undefined, getDraft, loadPrompt, focus });
  const videoOptions = resolveVideoOptions(selectedVideoOptions, references);
  // 比例初值取会话首轮的值；编辑坞内改动不持久化（创作板有自己的记忆）。
  const [ratio, setRatio] = useState<string | null>(sourceTurn?.ratio ?? job.lastRatio ?? null);
  // Agent 方案开关（与创作板同款三态）：off = 直发；a = 方案A（子句挑选）；b = 方案B（skill 审查修复）。
  const [agentMode, setAgentMode] = useState<"off" | "a" | "b">("off");
  const [agentAvailable, setAgentAvailable] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const composerIntentTokenRef = useRef(0);
  // 设置「开发者选项」的对话框模式开关（与创作板同款默认：A/B 关闭即不渲染）。
  const agentAOn = !isVideo && (settings?.agent_a_mode_enabled ?? false);
  const agentBOn = !isVideo && (settings?.agent_b_mode_enabled ?? false);

  useEffect(() => () => {
    composerIntentTokenRef.current += 1;
  }, [job.id, mode, preloadTurn?.id]);

  // 设置里关闭的模式：按钮隐藏同时复位其激活态（与创作板同款）。
  useEffect(() => {
    if (!agentAOn && agentMode === "a") setAgentMode("off");
    if (!agentBOn && agentMode === "b") setAgentMode("off");
  }, [agentAOn, agentBOn, agentMode]);

  // provider 初值 = 该会话的 provider（进入编辑时同步当前选择，坞内可再切换；遗留 cloud key 归一化）。
  useEffect(() => {
    if (isRevise) return;
    setActiveGenProvider(continuationProvider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    api.localAgentHealth().then(setAgentAvailable).catch(() => setAgentAvailable(false));
  }, []);

  // 按坞内当前选中的 provider 判健康（与创作板同款门控）。
  const issue = generationProviderIssue(activeGenProvider, { cloudAuth, cloudEntitlement, codexHealth, dreaminaHealth });
  const targetReady = !issue;

  // 编辑坞高度 → CSS 变量：瀑布流滚动容器据此留出底部 padding，避免坞盖住最后一行素材。
  const dockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (inline) return;
    const el = dockRef.current;
    if (!el) return;
    const apply = () =>
      document.documentElement.style.setProperty("--gen-dock-h", `${el.offsetHeight}px`);
    apply();
    const obs = new ResizeObserver(apply);
    obs.observe(el);
    return () => {
      obs.disconnect();
      document.documentElement.style.removeProperty("--gen-dock-h");
    };
  }, [inline]);

  // 编辑器挂载（注册 board-load-prompt listener）后延一帧载入组稿（与 reusePromptToBoard 同款
  // 事件；此时创作板已关，不会双编辑器响应）。「重新编辑」载入首轮原文 + 参考图；底部对话框
  // （续轮）默认空编辑器开局只放焦点；续轮「编辑」入口（preloadTurn）载入该轮原文 + 组稿参考图。
  useEffect(() => {
    if (isRevise && !preloadTurn) {
      const f = setTimeout(() => focus(), 0);
      return () => clearTimeout(f);
    }
    const src = preloadTurn ?? null;
    const raw = src ? src.promptRaw || src.prompt : job.turns[0]?.promptRaw || job.lastPrompt;
    const refs = src ? src.refAssets ?? [] : job.refAssets;
    const t = setTimeout(() => {
      window.dispatchEvent(
        new CustomEvent("bowerbird://board-load-prompt", {
          detail: { prompt: raw, refs, referenceNodeIds: refs.map(asset => { const turn = src ?? job.turns[0]; const index = (turn?.refs ?? turn?.refAssets?.map(a => a.store_path) ?? []).indexOf(asset.store_path); return turn?.referenceNodeIds?.[index] ?? null; }) },
        }),
      );
    }, 0);
    return () => clearTimeout(t);
    // 仅进入编辑时载入一次（重新编辑只针对当前会话）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const referenceError = !isVideo ? imageInputError(references) : null;
  async function send() {
    // 续轮复用同 job（无新并行槽占用）；重新编辑开新 job 需过并行上限门。
    if (!finalPrompt || !targetReady || agentBusy || (!isRevise && !canStart)) return;
    if (referenceError) { notifyError(referenceError, "参考素材不适用"); return; }
    if (isVideo) {
      const error = videoInputError(videoOptions, references, ratio, activeGenProvider);
      if (error) { notifyError(error, "视频参数无效"); return; }
    }
    const intent: GenerationComposerIntent = {
      token: ++composerIntentTokenRef.current,
      jobId: job.id,
      mode,
    };
    const readCurrentIntent = () => {
      const state = useStore.getState();
      return {
        token: composerIntentTokenRef.current,
        activeJobId: state.activeJobId,
        mode: state.genEditing,
      };
    };
    const intentIsCurrent = () =>
      isGenerationComposerIntentCurrent(intent, readCurrentIntent());
    if (!intentIsCurrent()) return;
    let prompt = finalPrompt;
    if (agentMode !== "off") {
      setAgentBusy(true);
      try {
        const result = await awaitGenerationComposerIntent(
          intent,
          readCurrentIntent,
          () => api.localAgentCompilePrompt({
            originalPrompt: rawPrompt || finalPrompt,
            // 方案 B 需要模板展开后的完整 prompt（= 直发版），Agent 在其上做审查修复。
            ...(agentMode === "b" ? { expandedPrompt: finalPrompt } : {}),
            references: agentPromptReferences,
            output: { kind: "图片", ...(ratio ? { ratio } : {}) },
          }),
        );
        if (!result.current) return;
        prompt = result.value.prompt;
      } catch (error) {
        if (intentIsCurrent()) notifyError(error, "Agent 意图分析失败");
        return;
      } finally {
        if (intentIsCurrent()) setAgentBusy(false);
      }
    }
    if (!intentIsCurrent()) return;
    const issueAtSubmission = generationProviderIssue(activeGenProvider, useStore.getState());
    if (issueAtSubmission) {
      notifyError(issueAtSubmission.message, "生成方式暂不可用");
      return;
    }
    const submissionCount = () => {
      const { genJobs, genJobOrder } = useStore.getState();
      return isRevise ? genJobs[job.id]?.turns.length ?? 0 : genJobOrder.length;
    };
    const beforeSubmission = submissionCount();
    if (isRevise) {
      // 会话下方追加一轮对话（resume 同一 session）；新挑参考图随 opts 传给续轮路径。
      // 轮级「编辑」预载的发送 = 精确重放：基图固定为该轮**当时**自动带入的参考图
      // （turn.refs 去掉当时 chips 的部分），与编辑器当前 chips 合成完整列表——编辑第 N
      // 轮时基图仍是第 N 轮的基图，不会漂移成会话最新产出。
      const exactRefs = !isVideo && preloadTurn?.refs?.length
        ? Array.from(
            new Set([
              ...preloadTurn.refs.filter(
                (p) => !(preloadTurn.refAssets ?? []).some((a) => a.store_path === p),
              ),
              ...references.map((r) => r.store_path).filter((p): p is string => !!p),
            ]),
          ).slice(0, 10)
        : undefined;
      const parent = generationParentLocator(
        job.id,
        job.turns,
        assets,
        preloadTurn ? { beforeTurnId: preloadTurn.id } : {},
      );
      void sendGenRevise(job.id, prompt, activeGenProvider, {
        generation: { media: isVideo ? "video" : "image", videoOptions: isVideo ? videoOptions : null, videoChannel },
        rawPrompt,
        references,
        ratio,
        exactReferences: exactRefs,
        referenceNodeIds: (exactRefs ?? references.map(a => a.store_path)).map(path => { const index = references.findIndex(a => a.store_path === path); return index >= 0 ? referenceNodeIds[index] ?? null : preloadTurn?.referenceNodeIds?.[preloadTurn.refs?.indexOf(path!) ?? -1] ?? null; }),
        parentNodeId: parent.nodeId,
        parentAssetPath: parent.storePath,
        creativeRelation: preloadTurn ? "branch" : "continued",
      }).catch((error) => notifyError(error, "未能发起生成"));
    } else {
      // 归入同一会话：conversationId 传源会话 → 新版本分支可与会话内 ←/→ 切换；
      // anchorSessionId = 源会话 session（旧版生成 / 回看历史的根 session 补映射用）。
      // 纯新构图：不带上一轮产出（回退只留给「继续对话」续轮路径）。
      const first = job.turns[0];
      const parent = generationParentLocator(
        job.id,
        job.turns,
        assets,
        first ? { atTurnId: first.id } : {},
      );
      void startGeneration(
        prompt,
        references,
        ratio,
        activeGenProvider,
        rawPrompt,
        job.conversationId ?? job.id,
        job.sessionId ?? undefined,
        dimensionSources,
        job.visualProfileId ?? job.visualProfile?.profileId ?? null,
        job.projectId && job.threadId
          ? {
              projectId: job.projectId,
              threadId: job.threadId,
              parentNodeId: parent.nodeId,
              parentAssetPath: parent.storePath,
              relation: "branch",
              referenceNodeIds,
            }
          : undefined,
        false,
        { media: isVideo ? "video" : "image", videoOptions: isVideo ? videoOptions : null, videoChannel },
      ).catch((error) => notifyError(error, "未能发起生成"));
    }
    // Store 通过预校验后同步写入新任务或轮次。生成在后台继续，校验失败时保留草稿。
    if (submissionCount() > beforeSubmission) {
      setBoardActive(false);
      onExit();
    }
  }

  const sendDisabled = !finalPrompt || !targetReady || agentBusy || (!isRevise && !canStart);
  const hasAnnotationDimension = graphSources.some((source) =>
    source.dimensions.some((title) => title === "标注" || title === "标记")
  );
  const annotationWarning =
    hasAnnotationDimension && !supportsAnnotationCoordinates(activeGenProvider);
  const sendTitle = issue
    ? issue.message
    : !isRevise && !canStart
      ? "已达当前档位的并行生成上限"
      : isRevise
        ? agentMode !== "off"
          ? `先由 Agent（${agentMode === "a" ? "方案A" : "方案B"}）整理意图，再生成图像（接在会话下方）`
          : "发送生成（图片接在会话下方，续接同一会话）"
        : agentMode !== "off"
          ? `先由 Agent（${agentMode === "a" ? "方案A" : "方案B"}）整理意图，再生成图像（新版本归入同一会话）`
          : "发送生成（新版本归入同一会话）";

  // 会话指示器标题：与面板头部同源（首轮原文第一个非空行）。
  const firstUserText = job.turns[0]?.promptRaw || job.turns[0]?.prompt || "";
  const sessionTitle = generationSessionTitle(firstUserText);

  return (
    // 浮动卡片本体：与创作板 creation-dock 同款形态（底部浮动、上方两角圆角、毛玻璃），
    // 配色深灰蓝（.session-dock）区分会话上下文。高度随内容收缩；dockRef 高度经
    // ResizeObserver 写入 --gen-dock-h，瀑布流据此留底部空隙。
    <div ref={dockRef} data-generation-composer={inline ? "inline" : "floating"} className={inline ? "w-full" : "gen-dock-in session-dock w-full rounded-t-2xl p-2.5 pb-2"}>
      {textWorkspace.workspace}
      <div className="flex items-start gap-2.5">
        {/* 左侧「上次结果」缩略图：露瀑布流选图的同时对照会话最近产出编辑/续写；点击放大。 */}
        {recentImages.length > 0 && (
          <div className="flex w-[104px] shrink-0 flex-col gap-1.5">
            <span className="text-[10px] text-muted">上次结果</span>
            {recentImages.slice(0, 4).map((p, k) => (
              <button
                key={p}
                type="button"
                onClick={() => onOpenRecent(k)}
                className="block w-fit cursor-zoom-in"
                aria-label={`放大上次结果 ${k + 1}`}
              >
                <MediaPreview
                  src={convertFileSrc(p)} videoPath={p}
                  alt=""
                  draggable={false}
                  className="w-full rounded border border-edge hover:border-accent/60"
                />
              </button>
            ))}
            {recentImages.length > 4 && (
              <span className="text-[10px] text-muted">+{recentImages.length - 4} 张</span>
            )}
          </div>
        )}
        <div className="min-w-0 flex-1 space-y-2">
      {/* 顶部指示器：会话名截断（悬停看全名），「…… 任务中，新的生成会纳为该任务的结果」
          后缀固定贴在关闭按钮左侧——长会话名被截断也不会把提示字样挤掉。 */}
      {!inline && <div className="flex items-center gap-2">
        <span className="h-2 w-2 shrink-0 rounded-full bg-[#7c9cff]" aria-hidden="true" />
        <strong className="shrink-0 text-xs font-semibold text-ink">
          {isRevise ? "继续对话" : "重新编辑"}
        </strong>
        <span
          className="min-w-0 flex-1 truncate text-[11px] text-muted"
          title={`当前在「${sessionTitle}」任务中，新的生成会纳为该任务的结果`}
        >
          当前在「{sessionTitle}」
        </span>
        <span className="shrink-0 text-[11px] text-muted">
          任务中，新的生成会纳为该任务的结果
        </span>
        <button
          type="button"
          onClick={onExit}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-white/10 hover:text-ink"
          title="取消编辑，回到会话"
          aria-label="取消编辑"
        >
          <X size={14} />
        </button>
      </div>}
      <div className="generation-text-editor-shell">
      <button type="button" className="composer-text-expand" aria-label="放大编辑文本" title="放大编辑文本" onMouseDown={event => event.preventDefault()} onClick={textWorkspace.openEditor}><Maximize2 size={16}/></button>
      <div
        ref={hostRef}
        onClick={(event) => {
          // 同 CreationBoard：正文点击交给 ProseMirror 原生定位，冒泡 focus() 会用
          // 旧选区覆盖点击落点（光标跳行）；仅内容区外的宿主空白手动聚焦。
          if (!(event.target instanceof Element && event.target.closest(".ProseMirror"))) focus();
        }}
        data-tour="creation-editor"
        className="creation-editor generation-input min-h-16 max-h-56 cursor-text overflow-y-auto px-3 py-2 text-sm leading-8 text-ink"
      />
      </div>
      {/* 编辑框内 chip 的交互浮层（hover 放大图/维度正文 + 点击定位瀑布流） */}
      <BoardChipPreview hostRef={hostRef} />
      {referenceError && <p role="alert" className="px-3 py-1 text-xs text-[var(--bb-danger-strong)]">{referenceError}</p>}
      <div className="generation-toolbar flex flex-wrap items-center gap-2">
          {isVideo ? <VideoControls channel={videoChannel} options={videoOptions} onChange={(options, channel) => { if (channel) setVideoChannel(channel); setVideoOptions(options); }} ratio={ratio} onRatioChange={setRatio} /> : <>
          <RatioSelect value={ratio} onChange={setRatio} />
          <ProviderSelect hasReferences={references.length > 0 || (isRevise && !!job.sessionId)}
            value={activeGenProvider}
            onChange={isRevise ? setReviseProvider : setActiveGenProvider}
            codexHealth={codexHealth}
            dreaminaHealth={dreaminaHealth}
            cloudAuth={cloudAuth}
            cloudEntitlement={cloudEntitlement}
            defaultProvider={defaultProvider}
            onSetDefaultProvider={setDefaultProvider}
          />
          </>}
          {/* Agent 方案开关（A/B 互斥，与创作板同款）：本机 Agent 可用且「开发者选项」
              未关闭时渲染——release 包中 health 命令被后端门控拒绝，开关不出现。 */}
          {agentAvailable && (agentAOn || agentBOn) && (
            <>
              {agentAOn && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={agentMode === "a"}
                  disabled={agentBusy}
                  onClick={() => setAgentMode((mode) => (mode === "a" ? "off" : "a"))}
                  title="方案A（子句挑选）：Agent 按你的意图从参考图维度原文中挑选子句，确定性拼合后再发送"
                  className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                    agentMode === "a" ? "" : "is-off"
                  }`}
                >
                  <span className="generation-button-content gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${agentMode === "a" ? "bg-lime" : "bg-muted/50"}`} />
                    Agent A
                  </span>
                </button>
              )}
              {agentBOn && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={agentMode === "b"}
                  disabled={agentBusy}
                  onClick={() => setAgentMode((mode) => (mode === "b" ? "off" : "b"))}
                  title="方案B（skill 审查）：Agent 按官方 skill 审查并修复展开后的完整 prompt，再发送"
                  className={`generation-mode-button flex h-7 items-center rounded-[3px] px-2.5 text-xs font-medium disabled:opacity-40 ${
                    agentMode === "b" ? "" : "is-off"
                  }`}
                >
                  <span className="generation-button-content gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${agentMode === "b" ? "bg-lime" : "bg-muted/50"}`} />
                    Agent B
                  </span>
                </button>
              )}
            </>
          )}
          {!inline && <span className="hidden text-[10px] text-muted md:inline">
            点画板图片插入参考图，或输入 @图名
          </span>}
          <div className="ml-auto flex items-center gap-1.5">
            {issue && <ProviderIssueNotice issue={issue} className="max-w-52 text-xs text-muted" />}
            {annotationWarning && (
              <span className="flex shrink-0 items-center text-[var(--bb-warning)]" title="该模型不支持标注参数，标注图可以被发送，但控制效果可能不及预期。">
                <Info size={14} aria-label="该模型不支持标注参数，标注图可以被发送，但控制效果可能不及预期。" />
              </span>
            )}
            <button
              type="button"
              onClick={onExit}
              className="rounded bg-panel2 px-3 py-1.5 text-xs text-ink hover:bg-edge"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void send()}
              disabled={sendDisabled || referenceError !== null}
              title={referenceError ?? sendTitle}
              className="generation-send-button"
            >
              <Send size={12} />
              {agentBusy ? "Agent 整理中…" : "发送"}
            </button>
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
