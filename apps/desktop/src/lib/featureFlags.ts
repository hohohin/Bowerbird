/** 功能开关：未完成的功能在此关闭 UI，完成后改回 true 恢复。 */
// 「用途」（preset）：功能尚未开发完成，隐藏创作板「用途」栏与生成会话面板「登记为用途」入口。
export const PRESET_FEATURE_ENABLED = false;
// 暂时隐藏入门引导及学习提示，保留进度与素材。
export const ONBOARDING_FEATURE_ENABLED = false;
// 暂时隐藏集合入口，保留已有集合数据与关系。
export const COLLECTIONS_FEATURE_ENABLED = false;
// 「智能精修」（LocalAgentPanel）：功能尚未开发完成，隐藏详情页「再创作」tab 下的卡片。
export const SMART_REFINE_ENABLED = false;
// codex 引导弹窗入口：设置「模型设置」的「查看引导」按钮暂隐，改为卡内「登录授权」一键流程；恢复入口改回 true。
export const CODEX_ONBOARDING_ENABLED = false;
// dreamina 引导弹窗入口：同 codex，设置「模型设置」的「查看引导」按钮暂隐；恢复入口改回 true。
export const DREAMINA_ONBOARDING_ENABLED = false;
// 旧版本功能：浏览器扩展状态/引导、Shift 引入与隐藏项目素材设置不再显示；保留旧配置兼容。
export const LEGACY_SETTINGS_ENABLED = false;
// 素材视频文本打标签入口按 Cloud 报价决定是否可用。
export const VIDEO_TEXT_TAGGING_ENABLED = true;
// Agent Z（创作板 × Claude Code TUI 互通，dev 测试）：仅 debug 构建且本机能找到 claude CLI 时生效。
export const AGENT_Z_ENABLED = true;
// Agent DS（创作板 × DeepSeek 对话 harness，dev 测试）：对话发生在创作板内（回复追加进编辑器），
// 生图/反推经 .agent-z/rpc 文件契约回桌面端执行；依赖 agent-worker + apps/cloud/.env（与 Agent A/B 同源）。
export const AGENT_DS_ENABLED = true;
// CS6/CS7：只显示尚未回填到 creative session 的旧会话，并强制只读。真实用户库副本
// 迁移与真机验收通过后改为 false；不得再允许这条回退路径产生平行会话写入。
export const LEGACY_CREATIVE_SESSION_FALLBACK_ENABLED = true;

// 暂时隐藏画板技能卡片、工作流助手和模板库入口，保留已有数据与数据包交换。
export const WORKFLOW_SKILL_ENABLED = false;
export const WORKFLOW_PLANNER_ENABLED = false;
export const WORKFLOW_TEMPLATE_LIBRARY_ENABLED = false;

// 前端总紧急开关。账号准入由 Rust 在线核验 entitlement.is_test_account 和 OAuth 客户端配置，并由前端账号态共同把关。
export const COLAB_COMPUTE_ENABLED = true;
