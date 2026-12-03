import { Channel, invoke } from "@tauri-apps/api/core";
import { requireMediaTools } from "./mediaTools";
import type { ProjectDeleteScanProgress } from "./types";
import { invokeGenerationWithDiagnostics } from "./generationDiagnostics";
import type { ComputeTarget } from "./comfyVideo";
import type { LibraryView } from "./libraryView";
import type { CatalogFilter } from "./materialCatalog";
import type { WorkflowTemplate } from "./workflowTemplates";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  Analysis,
  AgentPromptInput,
  AgentPromptResult,
  AppSettings,
  SettingsSaveReceipt,
  AuthSnapshot,
  Asset,
  AssetDeleteMode,
  AssetDeleteResult,
  AssetTag,
  CaptionSection,
  CloudAgentPreview,
  CloudAgentRunRecord,
  CodeRedemption,
  CheckoutRequest,
  CheckoutOrder,
  ColorBucket,
  CodexHealth,
  CreationPack,
  DreaminaDeviceFlow,
  DreaminaHealth,
  EntitlementSnapshot,
  VisualProfileDetail,
  VisualProfileRuleEdit,
  VisualProfileScopePreview,
  VisualProfileSummary,
  Folder,
  GenerationHistory,
  HtmlLayoutOptions,
  GenJobSummary,
  LocalAgentRun,
  Preset,
  Project,
  ProjectCreateResult,
  ProjectDeleteMode,
  ProjectDeleteImpact,
  ProjectDeleteResult,
  ProjectRefreshResult,
  CanvasEdge,
  CanvasGroup,
  CanvasGroupItem,
  CanvasNode,
  CanvasNodeRemoval,
  CanvasNodeLayoutUpdate,
  CanvasView,
  CanvasViewInput,
  CreativeThread,
  NewCanvasEdge,
  NewCanvasGroup,
  NewCanvasNode,
  NewCreativeThread,
  ProjectCanvas,
  ProjectCanvasLocation,
  ProjectCanvasMaterializeInput,
  ProjectCanvasSnapshot,
  PromptedAsset,
  PreferenceCapsule,
  RecentGenSession,
  TagCount,
} from "./types";

export type ExtensionVersion = { reported: string | null; expected: string; update_required: boolean };

const extensionConnection = () => invoke<{ connected: boolean; version: ExtensionVersion | null }>("extension_status");

const IMAGE_EXT = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "tiff", "tif", "heic", "heif"];

export interface SourceBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  overlay?: { x: number; y: number; width: number; height: number; cut?: number; side?: "left" | "right" };
}

export interface CanvasFrequentAssetsResult {
  threshold: number;
  frequent: Asset[];
  pinned: Asset[];
}

export const api = {
  exportAssetsZip: (assetIds: string[], path: string) => invoke<number>("export_assets_zip", { assetIds, path }),
  exportAssetsToDirectory: (assetIds: string[], path: string) => invoke<number>("export_assets_to_directory", { assetIds, path }),
  videoPoster: (sourcePath: string) => invoke<string | null>("video_poster", { sourcePath }),
  canvasImagePreview: (path: string, maxSize: number) => invoke<string>("canvas_image_preview", { path, maxSize }),
  trimVideo: async (request: import("./videoTrim").VideoTrimRequest, projectId?: string) => {
    await requireMediaTools("视频裁剪");
    return invoke<Asset>("trim_video", { ...request, projectId: projectId ?? null });
  },
  trimAudio: async (request: import("./videoTrim").VideoTrimRequest, projectId?: string) => {
    await requireMediaTools("音频裁剪");
    return invoke<Asset>("trim_audio", { ...request, projectId: projectId ?? null });
  },
  extractVideoAudio: async (sourcePath: string, operationId: string, projectId?: string) => {
    await requireMediaTools("提取音轨");
    return invoke<Asset>("extract_video_audio", { sourcePath, operationId, projectId: projectId ?? null });
  },
  canvasWorkflowGet: (projectId: string) => invoke<import("./canvasWorkflow").WorkflowSnapshot>("canvas_workflow_get", { projectId }),
  workflowTemplatesList: () => invoke<WorkflowTemplate[]>("workflow_templates_list"),
  workflowEncapsulate: (projectId: string, revision: number, name: string, members: string[], bounds: { id: string; x: number; y: number; width: number; height: number }[], template: WorkflowTemplate | null) =>
    invoke<import("./canvasWorkflow").WorkflowSnapshot & { containerId: string; bounds: { x: number; y: number; width: number; height: number }; template: WorkflowTemplate | null }>("workflow_encapsulate", { projectId, revision, name, members, bounds, template }),
  workflowTemplateSave: (document: WorkflowTemplate) => invoke<WorkflowTemplate>("workflow_template_save", { document, expectedRevision: document.revision }),
  workflowTemplateDelete: (id: string, expectedRevision: number) => invoke<void>("workflow_template_delete", { id, expectedRevision }),
  workflowTemplateExport: (id: string, path: string) => invoke<void>("workflow_template_export", { id, path }),
  workflowTemplateExportDocument: (document: WorkflowTemplate, path: string) => invoke<void>("workflow_template_export", { document, path }),
  canvasWorkflowSave: (projectId: string, revision: number, document: import("./canvasWorkflow").CanvasWorkflow, createdContent?: NewCanvasNode) => invoke<number>("canvas_workflow_save", { projectId, revision, document, ...(createdContent ? { createdContent } : {}) }),
  // 健康检查
  ping: (name: string) => invoke<string>("ping", { name }),
  dbHealth: () => invoke<string>("db_health"),
  localAgentHealth: () => invoke<boolean>("local_agent_health"),
  localAgentStart: (assetId: string, goal: string, projectId?: string | null, visualProfileId?: string | null) =>
    invoke<LocalAgentRun>("local_agent_start", { assetId, goal, projectId: projectId ?? null, visualProfileId: visualProfileId ?? null }),
  localAgentCompilePrompt: (input: AgentPromptInput) =>
    invoke<AgentPromptResult>("local_agent_compile_prompt", { input }),
  localAgentLatest: (assetId: string) =>
    invoke<LocalAgentRun | null>("local_agent_latest", { assetId }),
  localAgentResume: (
    runId: string,
    options: { approval?: boolean; toolResult?: { callId: string; result: unknown } }
  ) =>
    invoke<LocalAgentRun>("local_agent_resume", {
      runId,
      approval: options.approval,
      toolResult: options.toolResult,
    }),
  localAgentFindAssetId: (storePath: string) =>
    invoke<string | null>("local_agent_find_asset_id", { storePath }),
  cloudAgentStart: (input: {
    intentPrompt: string;
    textRewrite?: { source: string };
    references: Array<{ assetId: string; nodeId?: string | null; promptToken?: string | null }>;
    ratio?: string | null;
    projectId?: string | null;
    imageProvider?: "cloud" | "jimeng" | "codex" | null;
    preferenceCapsule?: PreferenceCapsule | null;
    visualProfileId?: string | null;
    skillId?: "bowerbird-unified-agent";
    agentRuntime?: "dsh";
    htmlOptions?: HtmlLayoutOptions | null;
    threadId?: string | null;
    creativeSessionId?: string | null;
    parentNodeId?: string | null;
    parentAssetId?: string | null;
  }) => invoke<CloudAgentRunRecord>("cloud_agent_start", input),
  cloudAgentLatest: () => invoke<CloudAgentRunRecord | null>("cloud_agent_latest"),
  cloudAgentList: () => invoke<CloudAgentRunRecord[]>("cloud_agent_list"),
  cloudAgentGet: (runId: string) => invoke<CloudAgentRunRecord>("cloud_agent_get", { runId }),
  cloudAgentDecideApproval: (runId: string, approvalId: string, approve: boolean) =>
    invoke<CloudAgentRunRecord>("cloud_agent_decide_approval", { runId, approvalId, approve }),
  cloudAgentAnswerClarification: (runId: string, clarificationId: string, contextHash: string, answer: string) =>
    invoke<CloudAgentRunRecord>("cloud_agent_answer_clarification", { runId, clarificationId, contextHash, answer }),
  cloudAgentCancel: (runId: string) =>
    invoke<CloudAgentRunRecord>("cloud_agent_cancel", { runId }),
  cloudAgentFeedback: (runId: string, feedbackAction: "accept" | "retry", text?: string) =>
    invoke<CloudAgentRunRecord>("cloud_agent_feedback", { runId, feedbackAction, text: text ?? null }),
  cloudAgentPreviewFinal: (runId: string, artifactId: string) =>
    invoke<CloudAgentPreview>("cloud_agent_preview_final", { runId, artifactId }),
  cloudAgentPreviewArtifact: (runId: string, artifactId: string) =>
    invoke<CloudAgentPreview>("cloud_agent_preview_artifact", { runId, artifactId }),
  cloudAgentIngestFinal: (runId: string, artifactId: string) =>
    invoke<Asset>("cloud_agent_ingest_final", { runId, artifactId }),
  cloudAgentIngestArtifacts: (runId: string) =>
    invoke<Asset[]>("cloud_agent_ingest_artifacts", { runId }),
  cloudAgentExecuteLocalTask: (runId: string) =>
    invoke<CloudAgentRunRecord>("cloud_agent_execute_local_task", { runId }),

  // Agent Z/G（dev-only）：创作板消息投递到 Claude Code（z）/ codex（g）TUI 终端
  agentZHealth: () =>
    invoke<{ ok: boolean; needsLogin: boolean }>("agent_z_health"),
  agentZSend: (text: string, images: string[], imageNames?: string[], engine?: "z" | "g", visualProfileId?: string | null) =>
    invoke<void>("agent_z_send", { text, images, imageNames, engine, visualProfileId }),

  // Agent DS（dev-only）：把创作板内容投递到本机 DSH 队列（.agent-z/ds-inbox/pending/），并自动
  // 送达 cwd 为本仓库的活 DSH 会话（POST /api/session.prompt，host 复用活 Agent）；返回投递路径、
  // 目标会话与送达结果。文件是权威，HTTP 那一腿失败只降级为「留在队列等人工 drain」。
  agentDsChat: (text: string, images: string[], imageNames?: string[], visualProfileId?: string | null) =>
    invoke<{
      path: string;
      sessionId?: string | null;
      sessionTitle?: string | null;
      autoDelivered: boolean;
      notice?: string | null;
    }>("agent_ds_chat", { text, images, imageNames, visualProfileId }),
  agentDsWorkflowStart: (requestId: string, instruction: string, source: string, purpose?: "planning" | "planning-v2" | "agent-text" | "agent-video" | "text-editor", images?: string[], sessionScope?: { projectId: string; nodeId: string }, imageProvider?: string, transport?: "local-ds" | "codex-cli", isolatedSession?: boolean, sessionGeneration?: boolean, visualProfile?: { profileId: string; version: number }) =>
    invoke<{ path: string; sessionId?: string | null; sessionTitle?: string | null; autoDelivered: boolean; notice?: string | null }>("agent_ds_workflow_start", { requestId, instruction, source, purpose, images, sessionScope, imageProvider, transport, isolatedSession, sessionGeneration, visualProfile }),
  agentDsWorkflowCancel: (requestId: string) => invoke<void>("agent_ds_workflow_cancel", { requestId }),
  agentVideoStudioOpen: (requestId: string, editorSessionId: string, bounds: { x: number; y: number; width: number; height: number }) => invoke<void>("agent_video_studio_open", { requestId, editorSessionId, bounds }),
  agentVideoStudioResize: (requestId: string, editorSessionId: string, bounds: { x: number; y: number; width: number; height: number }, visible: boolean) => invoke<void>("agent_video_studio_resize", { requestId, editorSessionId, bounds, visible }),
  agentVideoStudioClose: (requestId: string, editorSessionId: string) => invoke<void>("agent_video_studio_close", { requestId, editorSessionId }),
  agentDsWorkflowGenerationRequest: (requestId: string) =>
    invoke<import("./canvasWorkflow").WorkflowAgentGenerationRequest | null>("agent_ds_workflow_generation_request", { requestId }),
  agentDsWorkflowGenerationResponse: (requestId: string, generation: import("./canvasWorkflow").WorkflowAgentGenerationRequest, response: import("./canvasWorkflow").WorkflowAgentGenerationResponse) =>
    invoke<void>("agent_ds_workflow_generation_response", { requestId, generation, response }),
  agentDsWorkflowGenerationJob: (jobId: string, turnKey: string) =>
    invoke<{ status: string; images: string[]; error?: string | null } | null>("agent_ds_workflow_generation_job", { jobId, turnKey }),
  agentDsWorkflowProgress: (requestId: string) => invoke<import("./canvasWorkflow").WorkflowAgentEvent[]>("agent_ds_workflow_progress", { requestId }),
  agentDsWorkflowResult: (requestId: string) =>
    invoke<{ schemaVersion: 1 | 2; requestId: string; text?: string; images?: string[]; videos?: string[]; projectPath?: string; error?: string; submissionUnknown?: boolean; phase?: "proposal" | "commit"; revision?: number; digest?: string } | null>("agent_ds_workflow_result", { requestId }),
  agentDsWorkflowIngestImages: (requestId: string) =>
    invoke<Asset[]>("agent_ds_workflow_ingest_images", { requestId }),
  agentDsWorkflowFeedback: (requestId: string, revision: number, text: string, error?: string) =>
    invoke<string>("agent_ds_workflow_feedback", { requestId, revision, text, error }),

  // 项目 workspace
  createProject: (workspacePath: string) =>
    invoke<ProjectCreateResult>("create_project", { workspacePath }),
  createBlankProject: (name: string) =>
    invoke<ProjectCreateResult>("create_blank_project", { name }),
  prepareLibraryGenerationProject: (projectId?: string | null) =>
    invoke<Project>("prepare_library_generation_project", { projectId: projectId ?? null }),
  listProjects: () => invoke<Project[]>("list_projects"),
  projectCovers: () => invoke<Record<string, { asset_count: number; paths: string[] }>>("project_covers"),
  setActiveProject: (projectId?: string | null) =>
    invoke<void>("set_active_project", { projectId: projectId ?? null }),
  addAssetsToProject: (projectId: string, assetIds: string[]) =>
    invoke<number>("add_assets_to_project", { projectId, assetIds }),
  moveAssetsToProject: (sourceProjectId: string | null, targetProjectId: string, assetIds: string[]) =>
    invoke<{ changed: number }>("move_assets_to_project", { sourceProjectId, targetProjectId, assetIds }),
  removeAssetsFromProject: (projectId: string, assetIds: string[], removeCanvasInstances = false) =>
    invoke<number>("remove_assets_from_project", { projectId, assetIds, ...(removeCanvasInstances && { removeCanvasInstances }) }),
  deleteProject: (projectId: string, mode: ProjectDeleteMode, confirmation?: string, discardPendingResults?: string[]) =>
    invoke<ProjectDeleteResult>("delete_project", { projectId, mode, confirmation: confirmation ?? null, ...(discardPendingResults ? { discardPendingResults } : {}) }),
  projectDeleteImpact: (projectId: string, includePhysical = true) =>
    invoke<ProjectDeleteImpact>("project_delete_impact", { projectId, includePhysical }),
  projectExclusiveScan: (projectId: string, requestId: string, onProgress: (progress: ProjectDeleteScanProgress) => void) =>
    invoke<ProjectDeleteImpact["physical"] | null>("project_exclusive_scan", { projectId, requestId, onProgress: new Channel(onProgress) }),
  cancelProjectExclusiveScan: (requestId: string) => invoke<void>("cancel_project_exclusive_scan", { requestId }),
  // 「更新项目文件」：重新扫描 workspace 文件夹，新增图片入库进项目（手动同步）。
  refreshProject: (projectId: string) =>
    invoke<ProjectRefreshResult>("refresh_project", { projectId }),

  // 项目即画板（PROJECT-CANVAS-PLAN PB2）；所有新写入只走 project + thread 身份。
  projectCanvasMaterialize: (
    value: ProjectCanvasMaterializeInput,
    initialThreads: NewCreativeThread[] = [],
    initialNodes: NewCanvasNode[] = [],
    initialView: CanvasViewInput | null = null,
  ) => invoke<ProjectCanvas>("project_canvas_materialize", {
    value,
    initialThreads,
    initialNodes,
    initialView,
  }),
  projectCanvasEnsure: (projectId: string) =>
    invoke<ProjectCanvas>("project_canvas_ensure", { projectId }),
  projectCanvasGet: (projectId: string) =>
    invoke<ProjectCanvasSnapshot>("project_canvas_get", { projectId }),
  projectCanvasHasAsset: (projectId: string, assetId: string) =>
    invoke<boolean>("project_canvas_has_asset", { projectId, assetId }),
  projectCanvasVisibleNodes: (projectId: string, nodeIds: string[]) =>
    invoke<CanvasNode[]>("project_canvas_visible_nodes", { projectId, nodeIds }),
  projectCanvasRename: (projectId: string, title: string) =>
    invoke<boolean>("project_canvas_rename", { projectId, title }),
  projectCanvasTitleFromFirstPrompt: (projectId: string, title: string) =>
    invoke<boolean>("project_canvas_title_from_first_prompt", { projectId, title }),
  projectCanvasUpdateDraft: (projectId: string, draftJson: string) =>
    invoke<boolean>("project_canvas_update_draft", { projectId, draftJson }),
  projectThreadCreate: (value: NewCreativeThread) =>
    invoke<CreativeThread>("project_thread_create", { value }),
  projectThreadArchive: (threadId: string) =>
    invoke<boolean>("project_thread_archive", { threadId }),
  projectThreadRestore: (threadId: string) =>
    invoke<boolean>("project_thread_restore", { threadId }),
  projectCanvasNodeCreate: (value: NewCanvasNode) =>
    invoke<CanvasNode>("project_canvas_node_create", { value }),
  projectCanvasNodeUpdate: (nodeId: string, value: CanvasNodeLayoutUpdate) =>
    invoke<CanvasNode | null>("project_canvas_node_update", { nodeId, value }),
  projectCanvasNodesBatchCreate: (projectId: string, values: NewCanvasNode[], groups?: { value: NewCanvasGroup; nodeIds: string[] }[]) =>
    invoke<{ nodes: CanvasNode[]; groups: CanvasGroup[] }>("project_canvas_nodes_batch_create", { projectId, values, groups }),
  projectCanvasNodesBatchUpdate: (projectId: string, updates: { nodeId: string; value: CanvasNodeLayoutUpdate }[], groups?: CanvasGroup[]) =>
    invoke<void>("project_canvas_nodes_batch_update", { projectId, updates, groups }),
  projectCanvasNoteUpdate: (nodeId: string, payloadJson: string) =>
    invoke<CanvasNode>("project_canvas_note_update", { nodeId, payloadJson }),
  projectCanvasNodeRemove: (nodeId: string) =>
    invoke<CanvasNodeRemoval | null>("project_canvas_node_remove", { nodeId }),
  projectCanvasNodeRestore: (projectId: string, nodeId: string) =>
    invoke<CanvasNode | null>("project_canvas_node_restore", { projectId, nodeId }),
  projectCanvasGroupCreate: (value: NewCanvasGroup, nodeIds: string[]) =>
    invoke<CanvasGroup>("project_canvas_group_create", { value, nodeIds }),
  projectCanvasGroupSetItems: (groupId: string, nodeIds: string[]) =>
    invoke<CanvasGroupItem[]>("project_canvas_group_set_items", { groupId, nodeIds }),
  projectCanvasGroupUpdate: (value: CanvasGroup) =>
    invoke<boolean>("project_canvas_group_update", { value }),
  projectCanvasGroupDelete: (groupId: string) =>
    invoke<boolean>("project_canvas_group_delete", { groupId }),
  projectCanvasEdgeCreate: (value: NewCanvasEdge) =>
    invoke<CanvasEdge>("project_canvas_edge_create", { value }),
  projectCanvasEdgeDelete: (edgeId: string) =>
    invoke<boolean>("project_canvas_edge_delete", { edgeId }),
  projectCanvasViewUpsert: (value: CanvasViewInput) =>
    invoke<CanvasView>("project_canvas_view_upsert", { value }),
  projectCanvasViewFlush: (value: CanvasViewInput) =>
    invoke<CanvasView>("project_canvas_view_flush", { value }),
  projectCanvasForAsset: (assetId: string) =>
    invoke<ProjectCanvasLocation | null>("project_canvas_for_asset", { assetId }),
  projectCanvasForNode: (projectId: string, threadId: string, nodeId: string) =>
    invoke<ProjectCanvasLocation>("project_canvas_for_node", { projectId, threadId, nodeId }),

  // 导入
  importFiles: (sources: string[], projectId?: string | null, collect = false) =>
    invoke<Asset[]>("import_files", { sources, projectId: projectId ?? null, ...(collect ? { collect: true } : {}) }),
  importFolder: (path: string, projectId?: string | null) =>
    invoke<number>("import_folder", { path, projectId: projectId ?? null }),
  // 拖拽（source=imported）/ 剪切板粘贴（source=clipboard）图片入库：data URL（base64）传后端解码。
  importImageBytes: (req: {
    dataUrl: string;
    fileName?: string | null;
    projectId?: string | null;
    source: string;
    videoFrame?: { sourcePath: string; time: number };
  }) =>
    invoke<Asset>("import_image_bytes", {
      dataUrl: req.dataUrl,
      fileName: req.fileName ?? null,
      projectId: req.projectId ?? null,
      source: req.source,
      videoFrame: req.videoFrame ?? null,
    }),
  // 图片标注「保存到素材库」：入库 + 坐标元数据落 analyses(kind=annotation)，跳过 auto-analyze。
  saveAnnotatedImage: (req: {
    dataUrl: string;
    fileName: string;
    projectId?: string | null;
    annotationJson: string;
    overwrite?: { assetId: string; sourceHash: string; annotationId?: string };
  }) =>
    invoke<Asset>("save_annotated_image", {
      dataUrl: req.dataUrl,
      fileName: req.fileName,
      projectId: req.projectId ?? null,
      annotationJson: req.annotationJson,
      overwrite: req.overwrite ?? null,
    }),
  // 图片标注「插入创作板（不入库）」：落 <库根>/annotations/ 临时文件 + sidecar（name/ext/
  // annotation），返回 Asset 形对象（无 DB 行）；sidecar 供 generation_history 反查兜底合成，
  // 复用提示词时参考图与「标注」维度不丢。
  saveAnnotationTemp: (req: { dataUrl: string; fileName: string; annotationJson?: string | null }) =>
    invoke<Asset>("save_annotation_temp", {
      dataUrl: req.dataUrl,
      fileName: req.fileName,
      annotationJson: req.annotationJson ?? null,
    }),
  // 读本地图片为 data URL（标注面板 canvas 导出用，规避 asset 协议跨域污染画布）。
  readImageDataUrl: (path: string) => invoke<string>("read_image_data_url", { path }),
  draftWorkspaceLoad: (assetId: string) => invoke<import("./draftDocument").DraftDocument | null>("draft_workspace_load", { assetId }),
  saveDraftWorkspace: (request: { document: import("./draftDocument").DraftDocument; dataUrl: string; projectId: string | null; saveId: string }) =>
    invoke<Asset>("draft_workspace_save", request),
  draftWorkspaceAssetIds: () => invoke<string[]>("draft_workspace_asset_ids"),
  draftWorkspaceCanvasUpsert: (request: { projectId: string; documentId: string; assetId: string; sourceNodeId: string | null; newNode: NewCanvasNode }) =>
    invoke<CanvasNode>("draft_workspace_canvas_upsert", request),
  readAnnotationImageWithHash: (path: string) => invoke<{ url: string; sha256: string }>("read_image_data_url", { path, withHash: true }),
  layerWorkspaceAssetIds: () => invoke<string[]>("layer_workspace_asset_ids"),
  layerExportPsd: (path: string, base64: string) => invoke<void>("layer_export_psd", { path, base64 }),
  layerExportFontNames: (fonts: string[]) => invoke<Record<string, string>>("layer_export_font_names", { fonts }),
  layerExportAi: (path: string, document: import("./layerDocument").LayerDocument) => invoke<string>("layer_export_ai", { path, document }),
  layerWorkspaceLoad: (assetId: string) => invoke<import("./layerDocument").LayerWorkspace | null>("layer_workspace_load", { assetId }),
  layerFonts: () => invoke<string[]>("layer_fonts"),
  layerTextRequest: (request: { action: "get_by_key" | "create"; idempotency_key: string; image?: import("./layerDocument").TextRecognitionPending["image"] }) => invoke<{ status: string; text?: string; error?: { message?: string } }>("layer_text_request", { request }),
  layerWorkspaceSave: (assetId: string, workspace: import("./layerDocument").LayerWorkspace) => invoke<void>("layer_workspace_save", { assetId, workspace }),
  layerExport: (assetId: string, document: import("./layerDocument").LayerDocument, dataUrl: string, projectId: string | null, workflow = false) => invoke<Asset>("layer_export", { assetId, document, dataUrl, projectId, workflow }),
  layerCloudRequest: (request: import("./layerDocument").LayerRequest | { action: string; idempotency_key?: string; job_id?: string } | { action: "layer_quote"; size?: import("./layerDocument").LayerRequest["layer_options"]["size"]; max_images?: number; edit_reference_count?: number }) => invoke<{ status: string; progress?: number; layer_protocol?: number; services?: { service: string; available: boolean; credits: number | null; input_credits?: number; max_images?: number; small_layer_cost?: number; large_layer_cost?: number }[]; error?: { message: string }; layer_result?: { document?: import("./layerDocument").LayerDocument; image?: string } }>("layer_cloud_request", { request }),

  // 浏览
  canvasFrequentAssets: (projectId?: string | null) => invoke<CanvasFrequentAssetsResult>("canvas_frequent_assets", { projectId: projectId ?? null }),
  refreshCanvasFrequentAssets: (projectId?: string | null) => invoke<CanvasFrequentAssetsResult>("canvas_frequent_assets_refresh", { projectId: projectId ?? null }),
  setCanvasFrequentAssetsThreshold: (threshold: number, projectId?: string | null) => invoke<CanvasFrequentAssetsResult>("canvas_frequent_assets_set_threshold", { threshold, projectId: projectId ?? null }),
  pinCanvasFrequentAssets: (assetIds: string[], projectId?: string | null) => invoke<CanvasFrequentAssetsResult>("canvas_frequent_assets_pin", { assetIds, projectId: projectId ?? null }),
  removeCanvasFrequentAsset: (assetId: string, row: "frequent" | "pinned", projectId?: string | null) =>
    invoke<CanvasFrequentAssetsResult>("canvas_frequent_assets_remove", { assetId, row, projectId: projectId ?? null }),
  listLibraryView: (filter: { search?: string; smart?: string | null; folderId?: string | null; collectionId?: string | null; color?: string | null }) =>
    invoke<LibraryView>("list_library_view", { filter }),
  listAssets: (folderId?: string, projectId?: string | null, limit = 500, offset = 0) =>
    invoke<Asset[]>("list_assets", { folderId, projectId: projectId ?? null, limit, offset }),
  /** Exact canvas hydration; no browsing pagination or generation-session collapse. */
  getAssetsByIds: (assetIds: string[]) =>
    invoke<Asset[]>("get_assets_by_ids", { assetIds }),
  searchAssets: (query: string, projectId?: string | null, limit = 500) =>
    invoke<Asset[]>("search_assets", { query, projectId: projectId ?? null, limit }),
  listAssetsSmart: (query: string, projectId?: string | null) =>
    invoke<Asset[]>("list_assets_smart", { query, projectId: projectId ?? null }),
  countAssets: (projectId?: string | null) =>
    invoke<number>("count_assets", { projectId: projectId ?? null }),
  deleteAsset: (id: string) => invoke<void>("delete_asset", { id }),
  setCanvasAssetLibraryVisibility: (projectId: string, assetId: string, visible: boolean) =>
    invoke<void>("set_canvas_asset_library_visibility", { projectId, assetId, visible }),
  /** 单素材三模式：keep=仅移出当前项目；move_out=保留原文件并移出园丁鸟；delete=全局物理删除。 */
  deleteAssetWithMode: (
    id: string,
    mode: AssetDeleteMode,
    projectId?: string | null
  ) => invoke<AssetDeleteResult>("delete_asset_with_mode", { id, mode, projectId: projectId ?? null }),
  /** 右键「打开所在文件夹」：原始位置优先，失效回退素材库内位置。 */
  revealAssetFolder: (id: string) => invoke<void>("reveal_asset_folder", { id }),
  moveAssetsToFolder: (assetIds: string[], folderId: string) =>
    invoke<void>("move_assets_to_folder", { assetIds, folderId }),
  // 右键菜单：在资源管理器中定位 / 用默认程序打开（store_path 由前端传，后端直接 spawn，不经 shell scope）。
  revealInFolder: (path: string) => invoke<void>("reveal_path_in_explorer", { path }),
  openWithSystem: (path: string) => invoke<void>("open_path_with_system", { path }),

  // 整理
  listFolders: () => invoke<Folder[]>("list_folders"),
  createFolder: (name: string, parentId?: string) =>
    invoke<string>("create_folder", { name, parentId }),
  createSmartFolder: (name: string, smartQuery: string) =>
    invoke<string>("create_smart_folder", { name, smartQuery }),
  createCollection: (name: string) =>
    invoke<string>("create_collection", { name }),
  listCollections: () => invoke<Folder[]>("list_collections"),
  listAssetCollections: (assetId: string) =>
    invoke<Folder[]>("list_asset_collections", { assetId }),
  addAssetToCollection: (assetId: string, collectionId: string) =>
    invoke<void>("add_asset_to_collection", { assetId, collectionId }),
  removeAssetFromCollection: (assetId: string, collectionId: string) =>
    invoke<void>("remove_asset_from_collection", { assetId, collectionId }),
  listAssetsByCollection: (
    collectionId: string,
    projectId?: string | null,
    limit = 500,
    offset = 0
  ) =>
    invoke<Asset[]>("list_assets_by_collection", {
      collectionId,
      projectId: projectId ?? null,
      limit,
      offset,
    }),
  renameFolder: (id: string, name: string) =>
    invoke<void>("rename_folder", { id, name }),
  deleteFolder: (id: string) => invoke<void>("delete_folder", { id }),

  // 创作板「用途」（preset）：命名 prompt 片段，发送时作为基底注入（类 CLAUDE.md 上下文）。
  createPreset: (name: string, body: string) =>
    invoke<string>("create_preset", { name, body }),
  listPresets: () => invoke<Preset[]>("list_presets"),
  updatePreset: (id: string, name: string, body: string) =>
    invoke<void>("update_preset", { id, name, body }),
  deletePreset: (id: string) => invoke<void>("delete_preset", { id }),

  // 文件选择对话框
  pickMediaFiles: async (): Promise<string[]> => {
    const videos = ["mp4", "mov", "webm", "mkv", "avi", "m4v"];
    const r = await open({ multiple: true, filters: [
      { name: "图片与视频", extensions: [...IMAGE_EXT, ...videos] },
      { name: "视频", extensions: videos }, { name: "图片", extensions: IMAGE_EXT },
    ] });
    return r ? Array.isArray(r) ? r : [r] : [];
  },
  pickImageFiles: async (): Promise<string[]> => {
    const r = await open({
      multiple: true,
      filters: [{ name: "Images", extensions: IMAGE_EXT }],
    });
    if (!r) return [];
    return Array.isArray(r) ? r : [r];
  },
  pickFolder: async (defaultPath?: string, title?: string): Promise<string | null> => {
    const r = await open({ directory: true, defaultPath, title });
    return (r as string | null) ?? null;
  },
  releasePresetPack: () => invoke<string>("release_preset_pack"),
  createOnboardingProject: (projectId: string) => invoke<ProjectCreateResult>("create_onboarding_project", { projectId }),

  // 创作板（统一走 codex CLI）
  listPromptedAssets: (projectId?: string | null) =>
    invoke<PromptedAsset[]>("list_prompted_assets", { projectId: projectId ?? null }),
  // 按 id 取单个 PromptedAsset：编辑器挑图查表 miss 时补拉（瀑布流 collapse 折叠掉的同会话过程图）。
  getPromptedAsset: (assetId: string) =>
    invoke<PromptedAsset | null>("get_prompted_asset", { assetId }),
  // 有反推（caption）的资产 id 集合（轻量，瀑布流标 🏷️ 用，不带 caption 正文）。
  listCaptionedAssetIds: (projectId?: string | null) =>
    invoke<string[]>("list_captioned_asset_ids", { projectId: projectId ?? null }),
  // 手动重命名素材：同步重命名磁盘文件（store/thumb）+ DB name/store_path/thumb_path。
  renameAsset: (id: string, newName: string) =>
    invoke<void>("rename_asset", { id, newName }),
  // 生成图同流程合并：取某资产的整组过程图（详情轮播 / 批量取可见组）
  listGenerationGroup: (assetId: string, projectId?: string | null) =>
    invoke<Asset[]>("list_generation_group", { assetId, projectId: projectId ?? null }),
  dissolveGenerationGroup: (target: { assetId?: string; groupKey?: string }) =>
    invoke<void>("dissolve_generation_group", target),
  previousGalleryGeneration: (projectId: string | null) => invoke<string | null>("previous_gallery_generation", { projectId }),
  mergeGenerationGalleries: (input: { assetIds?: string[]; jobIds?: string[]; nodeIds?: string[]; projectId?: string | null }) =>
    invoke<import("./generationGallery").GalleryMerge>("merge_generation_galleries", { input }),
  undoGenerationGalleryMerge: (edit: import("./generationGallery").GalleryMerge) => invoke<void>("undo_generation_gallery_merge", { edit }),
  listGenerationGroups: (assetIds: string[], projectId?: string | null, filter?: CatalogFilter) =>
    invoke<Record<string, Asset[]>>("list_generation_groups", {
      assetIds,
      projectId: projectId ?? null,
      filter: filter ?? null,
    }),
  // 「回看生成对话」：取某生成图所在会话的完整生成时间线（各轮 prompt + 产出图 store_path）。
  generationHistory: (assetId: string, projectId?: string | null, includeLocalVideo?: boolean) =>
    invoke<GenerationHistory>("generation_history", { assetId, projectId: projectId ?? null, includeLocalVideo }),

  // 标签 / 自动归类（P2）
  listTags: (source?: string, projectId?: string | null) =>
    invoke<TagCount[]>("list_tags", { source: source ?? null, projectId: projectId ?? null }),
  listAssetTags: (assetId: string) =>
    invoke<AssetTag[]>("list_asset_tags", { assetId }),
  setAssetTags: (assetId: string, names: string[], source: string) =>
    invoke<void>("set_asset_tags", { assetId, names, source }),
  reclassifyAll: () => invoke<void>("reclassify_all"),

  // 颜色量化（P3）
  paletteOverview: (projectId?: string | null) =>
    invoke<ColorBucket[]>("palette_overview", { projectId: projectId ?? null }),
  listAssetsByColor: (bucket: string, folderId?: string, projectId?: string | null) =>
    invoke<Asset[]>("list_assets_by_color", {
      bucket,
      folderId: folderId ?? null,
      projectId: projectId ?? null,
    }),
  recomputeColors: () => invoke<void>("recompute_colors"),  assemblePack: (assetIds: string[]) =>
    invoke<CreationPack>("assemble_pack", { assetIds }),
  openSourceBrowser: (url: string, bounds: SourceBrowserBounds) =>
    invoke<void>("open_source_browser", { url, bounds }),
  startPinterestImageSearch: (assetId: string, requestId: string) =>
    invoke<void>("start_pinterest_image_search", { assetId, requestId }),
  cancelPinterestImageSearch: (requestId: string) =>
    invoke<void>("cancel_pinterest_image_search", { requestId }),
  resizeSourceBrowser: (bounds: SourceBrowserBounds, visible?: boolean, dimmed?: boolean) =>
    invoke<void>("resize_source_browser", { bounds, visible, dimmed }),
  authorizeSourceBrowserCapture: (imageUrl: string, pageUrl: string, dragId: string, mediaKind?: "image" | "video") =>
    invoke<string | null>("authorize_source_browser_capture", { imageUrl, pageUrl, dragId, ...(mediaKind ? { mediaKind } : {}) }),
  captureSourceBrowserImage: (imageUrl: string, pageUrl: string, projectId: string | null, dragId?: string, mediaKind?: "image" | "video", captureId?: string, skipClassification?: boolean, admission?: string) =>
    invoke<Asset>("capture_source_browser_image", { imageUrl, pageUrl, projectId, ...(dragId ? { dragId } : {}), ...(mediaKind ? { mediaKind } : {}), ...(captureId ? { captureId } : {}), ...(skipClassification ? { skipClassification } : {}), ...(admission ? { admission } : {}) }),
  cancelSourceBrowserCapture: (captureId: string) => invoke<boolean>("cancel_source_browser_capture", { captureId }),
  claimSourceBrowserAnalysis: (dragId: string, imageUrl: string, pageUrl: string) =>
    invoke<boolean>("claim_source_browser_analysis", { dragId, imageUrl, pageUrl }),
  releaseSourceBrowserAnalysis: (dragId: string) => invoke<void>("release_source_browser_analysis", { dragId }),
  finishSourceBrowserAnalysis: (dragId: string, assetId: string) =>
    invoke<string[]>("finish_source_browser_analysis", { dragId, assetId }),
  navigateSourceBrowser: (url: string) => invoke<void>("navigate_source_browser", { url }),
  sourceBrowserBack: () => invoke<void>("source_browser_back"),
  sourceBrowserForward: () => invoke<void>("source_browser_forward"),
  reloadSourceBrowser: () => invoke<void>("reload_source_browser"),
  hideSourceBrowser: () => invoke<void>("hide_source_browser"),
  codexGeneratePromptForAsset: (assetId: string, role: string) =>
    invoke<string>("codex_generate_prompt_for_asset", { assetId, role }),
  // Phase 5：反推（codex CLI 描述图片）+ 分析结果
  describeAsset: (assetId: string, instruction?: string, provider?: string, jobId?: string) =>
    invoke<string>("codex_describe_asset", { assetId, instruction, provider: provider ?? null, jobId }),
  listAnalysesByAsset: (assetId: string) =>
    invoke<Analysis[]>("list_analyses_by_asset", { assetId }),
  openCodexSession: (sessionId: string) =>
    invoke<void>("open_codex_session", { sessionId }),
  deleteAnalysis: (id: string) => invoke<void>("delete_analysis", { id }),
  /** 反推面板 P2：把 caption 正文登记为这张图的提示词（desc 角色，asset_prompts 遗留链路）。 */
  createPrompt: (body: string, title?: string, kind?: string) =>
    invoke<string>("create_prompt", { title: title ?? null, body, kind: kind ?? null }),
  linkPrompt: (assetId: string, promptId: string, role: string) =>
    invoke<void>("link_prompt", { assetId, promptId, role }),
  /** 编辑反推维度内容：sections 整体替换，后端重算 text/dimensions 落库并广播 analyses://changed。 */
  updateCaptionSections: (id: string, sections: CaptionSection[]) =>
    invoke<void>("update_caption_sections", { id, sections }),
  cancelCodexDescribe: (jobId?: string) => invoke<void>("cancel_codex_describe", { jobId }),
  codexHealth: () => invoke<CodexHealth>("codex_health"),
  // 一键安装 codex CLI / OAuth 登录（让 CLI 对用户隐形，B 升级）。
  // 进度经 codex://setup-progress {stage:"install"|"login", line} 推；成功后端 emit codex://health-changed。
  codexInstall: () => invoke<CodexHealth>("codex_install"),
  codexLogin: () => invoke<CodexHealth>("codex_login"),
  codexLogout: () => invoke<CodexHealth>("codex_logout"),
  cancelCodexSetup: () => invoke<void>("cancel_codex_setup"),
  // force=true 跳过后端 120s TTL 缓存强制重检（重新检测 / 安装 / 登录 / 登出后）。
  dreaminaCreditBalance: () => invoke<number>("dreamina_credit_balance"),
  dreaminaTaskCredit: (submitId: string) => invoke<number | null>("dreamina_task_credit", { submitId }),
  dreaminaTaskDiagnostics: (submitId: string) => invoke<Record<string, unknown>>("dreamina_task_diagnostics", { submitId }),
  dreaminaVideoModels: (kind: string) => invoke<import("./videoGeneration").VideoModelCapability[]>("dreamina_video_models", { kind }),
  dreaminaHealth: (force = false) => invoke<DreaminaHealth>("dreamina_health", { force }),
  dreaminaLogin: () => invoke<void>("dreamina_login"),
  dreaminaCheckLogin: (deviceCode: string) =>
    invoke<DreaminaHealth>("dreamina_check_login", { deviceCode }),
  // 拉起系统终端跑 `dreamina login`（真 TTY；app 内 spawn 非 TTY 不写 token，见后端命令注释）。
  openDreaminaLogin: () => invoke<void>("open_dreamina_login"),
  // 一键安装 dreamina CLI（app 内 reqwest 下载二进制，绕过 curl|bash 在 Windows 的坑）。
  // 进度经 dreamina://setup-progress {stage:"install", line} 推；成功后端 emit dreamina://health-changed。
  dreaminaInstall: () => invoke<CodexHealth>("dreamina_install"),
  cancelDreaminaSetup: () => invoke<void>("cancel_dreamina_setup"),
  dreaminaLogout: () => invoke<void>("dreamina_logout"),
  // app 内自动登录（方案 B）：spawn `login --headless` 返回 device flow 字段，前端自动开浏览器 + 展示授权码 + checklogin 补完。
  dreaminaLoginHeadless: () => invoke<DreaminaDeviceFlow | null>("dreamina_login_headless"),
  // 创作板「生成」：把最终 prompt + 参考图发 codex（codex exec --image，同反推机制）出图。
  // 流式文本经 codex://chunk（Delta）回；生成图 copy 进 library/generations 后随 Done.images 回。
  // sessionId 非空 → codex exec resume 续接同一会话（多轮迭代修改，codex 记得上一张图）。
  // jobId 由前端 crypto.randomUUID 生成：多 job 路由 + per-job 取消引用；续轮复用同 id（后端 upsert）。
  // conversationId：会话级分组（「重新编辑 / 重试」版本分支归组），后端 done 入库时落
  // generation_conversations；anchorSessionId：源会话 session（根 session 补映射用）。
  codexCreateImage: (req: {
    internalAgent?: boolean;
    computeTarget?: ComputeTarget;
    media?: import("./videoGeneration").GenerationMedia;
    videoOptions?: import("./videoGeneration").VideoOptions | null;
    /** 图片生成张数（1–4）；仅即梦 / Cloud 生图引擎支持。 */
    count?: number;
    /** 透明图层（background: transparent）；仅即梦 / Cloud 生图引擎支持。 */
    transparent?: boolean;
    prompt: string;
    referenceImages: string[];
    referenceNodeIds?: Array<string | null>;
    /** 参考图列表已完整（轮级重试/编辑精确重放）：后端跳过续轮自动合并上一轮产出图。 */
    exactReferences?: boolean;
    sessionId?: string | null;
    ratio?: string | null;
    provider?: string | null;
    /** 即梦图片模型快照；不参与 Cloud / Codex / 视频路由。 */
    dreaminaModelVersion?: string | null;
    projectId?: string | null;
    visualProfileId?: string | null;
    jobId: string;
    promptRaw?: string | null;
    /** 借用维度源图 id（图 chip 被删、只借维度）：随 generation_meta 落库，复用时回绑车牌。 */
    dimensionSources?: string[];
    conversationId?: string | null;
    anchorSessionId?: string | null;
    threadId?: string | null;
    creativeSessionId?: string | null;
    turnKey?: string | null;
    parentNodeId?: string | null;
    parentAssetPath?: string | null;
    creativeRelation?: "continued" | "retry" | "branch" | null;
    /** 失败重试叠放锚点：被重试失败轮的 prompt 节点 id，新卡原样落它的位置。 */
    retryAnchorNodeId?: string | null;
  }) =>
    invokeGenerationWithDiagnostics({
      internalAgent: req.internalAgent ?? false,
      ...(req.computeTarget !== undefined ? { computeTarget: req.computeTarget } : {}),
      media: req.media ?? "image",
      videoOptions: req.videoOptions ?? null,
      count: req.count ?? 1,
      transparent: req.transparent ?? false,
      prompt: req.prompt,
      referenceImages: req.referenceImages,
      referenceNodeIds: req.referenceNodeIds ?? [],
      exactReferences: req.exactReferences ?? false,
      sessionId: req.sessionId ?? null,
      ratio: req.ratio ?? null,
      provider: req.provider ?? null,
      dreaminaModelVersion: req.dreaminaModelVersion ?? null,
      projectId: req.projectId ?? null,
      visualProfileId: req.visualProfileId ?? null,
      jobId: req.jobId,
      promptRaw: req.promptRaw ?? null,
      dimensionSources: req.dimensionSources ?? [],
      conversationId: req.conversationId ?? null,
      anchorSessionId: req.anchorSessionId ?? null,
      threadId: req.threadId ?? null,
      turnKey: req.turnKey ?? null,
      parentNodeId: req.parentNodeId ?? null,
      parentAssetPath: req.parentAssetPath ?? null,
      creativeRelation: req.creativeRelation ?? null,
      retryAnchorNodeId: req.retryAnchorNodeId ?? null,
    }, invoke),
  generationDiagnostics: (jobId: string) => invoke<{ schemaVersion: number; jobId: string;
    attempts: { turnKey: string | null; status: string; error: string | null }[]; task: unknown }>("generation_diagnostics", { jobId }),
  cancelCodexCreate: (jobId: string, turnKey?: string | null) => invoke<void>("cancel_codex_create", { jobId, turnKey }),
  // 启动恢复（Task 5）：列出未完成生成 job，前端挂载时拉取重建 genJobs（恢复中 job 可见）。
  listGenJobs: (jobId?: string) => invoke<GenJobSummary[]>("list_gen_jobs", { jobId }),
  // 会话面板跨重启：最近终态（done/failed）生成会话 + meta 重建时间线，与 listGenJobs 一起重建 genJobs。
  recentGenSessions: (limit = 30, jobId?: string) => invoke<RecentGenSession[]>("recent_gen_sessions", { limit, jobId }),
  // 移除已完成会话的持久记录（删 task_queue 终态行；重启恢复不再出现该会话）。
  dismissGenJob: (jobId: string) => invoke<void>("dismiss_gen_job", { jobId }),
  // 即梦孤儿任务取回（约定 23 阶段 3）：远端在跑/已完成但本地无记录的任务，用户显式取回。
  jimengRetrieveOrphan: (submitId: string, prompt: string, jobId?: string) =>
    invoke<void>("jimeng_retrieve_orphan", { submitId, prompt, jobId: jobId ?? null }),
  recoverH3Image: (jobId: string) => invoke<void>("recover_h3_image", { jobId }),
  recoverCloudVideo: (jobId: string) => invoke<void>("recover_cloud_video", { jobId }),
  // 扩展小白化：连接状态 + 扩展文件夹路径（引导「一键复制」用，不自动打开——Windows 上不稳）。
  pairExtension: (code: string) => invoke<void>("pair_extension", { code }),
  extensionStatus: async () => (await extensionConnection()).connected,
  extensionConnection,
  extensionFolderPath: () => invoke<string>("extension_folder_path"),
  // 设置
  getSettings: () => invoke<AppSettings>("get_settings"),
  setH3AutoOptimize: (enabled: boolean) => invoke<void>("set_h3_auto_optimize", { enabled }),
  updateSettings: (settings: AppSettings, applyScreenshotShortcuts = false) =>
    invoke<SettingsSaveReceipt | null | void>("update_settings", { settings, applyScreenshotShortcuts }),
  libraryRoot: () => invoke<string>("library_root"),
  migrateLibraryRoot: (newRoot: string) =>
    invoke<void>("migrate_library_root", { newRoot }),
  restartApp: () => invoke<void>("restart_app"),
  // Bowerbird 账号（token 只留 Rust/keychain，前端仅看脱敏 snapshot）。
  cloudAuthSnapshot: () => invoke<AuthSnapshot>("cloud_auth_snapshot"),
  cloudStartEmailLogin: (email: string) =>
    invoke<void>("cloud_start_email_login", { email }),
  cloudStartWechatLogin: () => invoke<string>("cloud_start_wechat_login"),
  cloudRestoreSession: () => invoke<AuthSnapshot>("cloud_restore_session"),
  cloudLogout: () => invoke<AuthSnapshot>("cloud_logout"),
  cloudEntitlement: () => invoke<EntitlementSnapshot>("cloud_entitlement"),
  cloudCheckoutCapability: (userId: string) => invoke<{ enabled: boolean; provider: "wechatpay"; custom_max_yuan?: number }>("cloud_checkout_capability", { userId }),
  cloudCreateCheckout: (userId: string, request: CheckoutRequest) => invoke<{ order: CheckoutOrder }>("cloud_create_checkout", { userId, request }),
  cloudCheckoutStatus: (userId: string, orderId?: string) => invoke<{ order: CheckoutOrder | null }>("cloud_checkout_status", { userId, orderId }),
  cloudSyncEntitlement: () =>
    invoke<EntitlementSnapshot>("cloud_sync_entitlement"),
  cloudStartProTrial: (userId: string) => invoke<EntitlementSnapshot>("cloud_start_pro_trial", { userId }),
  canvasWorkflowAuthorize: () => invoke<void>("canvas_workflow_authorize"),
  cloudRedeemCode: (code: string) =>
    invoke<CodeRedemption>("cloud_redeem_code", { code }),
  visualProfilePreview: (folderId: string) =>
    invoke<VisualProfileScopePreview>("visual_profile_preview", { folderId }),
  visualProfileExtract: (folderId: string) =>
    invoke<VisualProfileDetail>("visual_profile_extract", { folderId }),
  visualProfileConfirm: (profileId: string) =>
    invoke<VisualProfileDetail>("visual_profile_confirm", { profileId }),
  visualProfileGet: (profileId: string) =>
    invoke<VisualProfileDetail>("visual_profile_get", { profileId }),
  visualProfileDelete: (profileId: string) =>
    invoke<void>("visual_profile_delete", { profileId }),
  visualProfileList: (folderId: string | null) =>
    invoke<VisualProfileSummary[]>("visual_profile_list", { folderId: folderId ?? null }),
  visualProfileCloudExtract: (folderId: string, expectedAssetIds?: string[]) =>
    invoke<VisualProfileDetail>("visual_profile_cloud_extract", { folderId, expectedAssetIds: expectedAssetIds ?? null }),
  visualProfileInputPreview: (assetIds: string[], requirements = "") => invoke<string[]>("visual_profile_input_preview", { assetIds, requirements }),
  visualProfileExtractInputs: (scopeKey: string, name: string, assetIds: string[], requirements: string) =>
    invoke<VisualProfileDetail>("visual_profile_extract_inputs", { scopeKey, name, assetIds, requirements }),
  visualProfileExport: (profileId: string, path: string) => invoke<void>("visual_profile_export", { profileId, path }),
  visualProfileImport: (content: string) => invoke<VisualProfileDetail>("visual_profile_import", { content }),
  visualProfileUpdateDraft: (profileId: string, rules: VisualProfileRuleEdit[]) =>
    invoke<VisualProfileDetail>("visual_profile_update_draft", { profileId, rules }),
  visualProfileGenerateValidation: (profileId: string, theme: string) =>
    invoke<{ imagePath: string; prompt: string; service: string; credits: number }>(
      "visual_profile_generate_validation", { profileId, theme }),
  visualProfileConfirmValidation: (profileId: string, imagePath: string) =>
    invoke<{ assetId: string; name: string }>("visual_profile_confirm_validation", { profileId, imagePath }),
  visualProfileDiscardValidation: (imagePath: string) =>
    invoke<void>("visual_profile_discard_validation", { imagePath }),
};
