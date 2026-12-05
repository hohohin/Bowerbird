// A fresh, restricted session on the user's DSH host for each app turn.
// The host owns its credentials/model selection; this bridge owns its preset and tools.
use super::*;
use crate::core::local_chat::RestoredChatOutcome;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
#[path = "local_chat_dsh_questions.rs"]
pub(super) mod questions;

/// DSH 0.2+ 把 preset 声明固定在 profile 里：注册表不扫描目录，也不接受 preset 路径。
/// 因此本机建卡工具作为一条 profile 补丁安装一次，每轮只登记会话级连接。
const PRESET_ROW: &str = "preset-bowerbird-chat";
const PRESET_BEGIN: &str = "# >>> bowerbird-chat (managed by Bowerbird; rewritten on connect)";
const PRESET_END: &str = "# <<< bowerbird-chat";
const TOOL_PREFIX: &str = "bowerbird-chat-";
const HANDSHAKE: &str = ".bowerbird/current.json";

/// DSH 0.2 网关把每个 Remote 方法挂在 `/api/<resource>/<action>`，方法名必须与端点一致。
const ROUTE_PRESETS: &str = "agentPresets/list";
const ROUTE_CREATE: &str = "session/create";
const ROUTE_PROMPT: &str = "session/prompt";
const ROUTE_EVENTS: &str = "session/events";
const ROUTE_CANCEL: &str = "session/cancel";

#[derive(Clone, Serialize, Deserialize)]
struct Pending {
    version: u8,
    base: String,
    session: String,
    rpc_id: String,
    after: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    questions_enabled: bool,
}

fn session_id(turn: &str) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "session-bowerbird-chat-{:x}",
        Sha256::digest(turn.as_bytes())
    )
}

fn local_base(base: &str) -> AppResult<String> {
    dsh::validate_connection(base, None)
}

/// Which gateway generation the host speaks. `Live` sessions own no per-turn preset, so the
/// card tool depends on the profile installation; `Legacy` handlers keep the per-turn preset.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Health {
    pub(super) live: bool,
    pub(super) preset: bool,
}

#[derive(Clone)]
pub(super) struct Host {
    client: reqwest::Client,
    base: String,
    cookie: Option<reqwest::header::HeaderValue>,
}
impl Host {
    pub(super) async fn connect(base: &str, auth: Option<&str>) -> AppResult<Self> {
        let base = local_base(base)?;
        let (client, cookie) = super::super::agent_ds::dsh_client_with_cookie(&base, auth)
            .await
            .map_err(|_| error("无法连接本机 DSH，请检查服务与登录链接"))?;
        Ok(Self { client, base, cookie })
    }

    async fn call(&self, method: &str, payload: Value, rpc_id: &str) -> AppResult<Value> {
        let mut response = self
            .client
            .post(format!("{}/api/{method}", self.base))
            .json(
                &json!({"type":"client-request","rpcId":rpc_id,"method":method,"payload":payload}),
            )
            .send()
            .await
            .map_err(|_| error("本机 DSH 连接中断；未自动重发，请取回原回复"))?;
        // A missing route is the only safe retry. An uncertain prompt may already be running.
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            let endpoint = method.replace('.', "/");
            let mut request = payload;
            if method == "session.prompt" {
                request["requestId"] = json!(rpc_id);
            }
            let args = if matches!(method, "session.list" | "agentPreset.list") {
                json!({"_request":request})
            } else {
                json!({"request":request})
            };
            response = self.client.post(format!("{}/api/{endpoint}", self.base))
                .json(&json!({"type":"client-request","rpcId":rpc_id,"method":endpoint,"payload":{"args":args}}))
                .send().await.map_err(|_| error("本机 DSH 连接中断；未自动重发，请取回原回复"))?;
        }
        finish(response).await
    }

    /// DSH 0.2 gateway call: the endpoint names the method and `payload` carries exactly one
    /// plain-object `args`. No dotted fallback — an unknown route is a version mismatch.
    pub(super) async fn rpc(&self, route: &str, args: Value) -> AppResult<Value> {
        let rpc_id = uuid::Uuid::new_v4().to_string();
        let response = self
            .client
            .post(format!("{}/api/{route}", self.base))
            .json(&json!({"type":"client-request","rpcId":rpc_id,"method":route,"payload":{"args":args}}))
            .send()
            .await
            .map_err(|_| error("本机 DSH 连接中断；未自动重发，请取回原回复"))?;
        finish(response).await
    }

    async fn history(&self, pending: &Pending) -> AppResult<Vec<Value>> {
        let mut entries = BTreeMap::new();
        let mut before = None;
        for _ in 0..64 {
            let mut request = json!({"sessionId":pending.session,"maxMessages":30});
            if let Some(seq) = before {
                request["beforeSeq"] = json!(seq);
            }
            let page = self
                .call(
                    "session.history",
                    request,
                    &uuid::Uuid::new_v4().to_string(),
                )
                .await?;
            let events = page["events"]
                .as_array()
                .ok_or_else(|| error("本机 DSH 历史格式无效"))?;
            let mut earliest = before.unwrap_or(i64::MAX);
            for entry in events {
                let seq = entry["event"]["seq"]
                    .as_i64()
                    .ok_or_else(|| error("本机 DSH 历史缺少顺序编号"))?;
                earliest = earliest.min(seq);
                if seq > pending.after && !entries.contains_key(&seq) {
                    entries.insert(seq, entry.clone());
                }
            }
            if page["hasMore"] != true || earliest <= pending.after {
                return Ok(entries.into_values().collect());
            }
            if events.is_empty() || before.is_some_and(|seq| earliest >= seq) {
                return Err(error("本机 DSH 历史分页无效"));
            }
            before = Some(earliest);
        }
        Err(error("本机 DSH 本轮记录超过分页限制"))
    }

    /// DSH 0.2 history: `session/events` pages backwards from the log end through `throughSeq`.
    async fn continuation_cursor(&self, session: &str) -> AppResult<i64> {
        let state = self.rpc("session/state", json!({"request":{"sessionId":session}})).await?;
        if state["running"] != false
            || state["queue"].as_array().is_some_and(|queue| !queue.is_empty())
            || state["pendingInput"].as_array().is_some_and(|pending| !pending.is_empty())
        {
            return Err(error("本机 DSH 的上一轮尚未结束，请先取回原回复"));
        }
        state["cursor"].as_i64().ok_or_else(|| error("无法确认本机 DSH 会话进度，本轮未发送"))
    }

    async fn has_pending_questions(&self, session: &str, reply: &Reply) -> AppResult<bool> {
        if reply.question_calls.is_empty() {
            return Ok(false);
        }
        Ok(self.question_projection(session).await?.0.iter()
            .any(|item| item["callId"].as_str().is_some_and(|id| reply.question_calls.contains(id))))
    }

    async fn question_projection(&self, session: &str) -> AppResult<(Vec<Value>, HashSet<String>)> {
        let mut snapshot = self.rpc("session/projections", json!({"request":{"sessionId":session}})).await?;
        let Value::Array(active) = snapshot["values"]["userQuestions"]["active"].take() else {
            return Err(error("本机 DSH 未返回此轮的问题状态，暂不能确认任务完成"));
        };
        let inbox = &snapshot["values"]["inbox"];
        let queued = ["next-step", "next-turn"].iter().filter_map(|key| inbox[*key].as_array())
            .flatten().filter_map(|message| {
                let source = &message["source"];
                (source["kind"] == "user-question-reply").then(|| source["callId"].as_str()).flatten().map(str::to_owned)
            }).collect();
        Ok((active, queued))
    }

    async fn events(&self, pending: &Pending) -> AppResult<Vec<Value>> {
        let mut entries = BTreeMap::new();
        let mut through = None;
        for _ in 0..64 {
            let mut request = json!({
                "address": {"kind": "session", "sessionId": pending.session},
                "maxMessages": 30,
            });
            if let Some(seq) = through {
                request["throughSeq"] = json!(seq);
            }
            let page = self.rpc(ROUTE_EVENTS, json!({"request": request})).await?;
            let records = page["records"]
                .as_array()
                .ok_or_else(|| error("本机 DSH 历史格式无效"))?;
            let mut earliest = i64::MAX;
            for entry in records {
                let seq = entry["event"]["seq"]
                    .as_i64()
                    .ok_or_else(|| error("本机 DSH 历史缺少顺序编号"))?;
                earliest = earliest.min(seq);
                if seq > pending.after {
                    entries.insert(seq, entry.clone());
                }
            }
            let next = earliest.saturating_sub(1);
            if page["hasMore"] != true
                || earliest == i64::MAX
                || next <= pending.after
                || through.is_some_and(|seq| next >= seq)
            {
                return Ok(entries.into_values().collect());
            }
            through = Some(next);
        }
        Err(error("本机 DSH 本轮记录超过分页限制"))
    }
}

async fn finish(response: reqwest::Response) -> AppResult<Value> {
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err(error("本机 DSH 登录已失效，请更新登录链接后重试"));
    }
    if !response.status().is_success() {
        return Err(error("本机 DSH 请求未完成，请检查服务后取回原回复"));
    }
    let mut bytes = Vec::new();
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| error("本机 DSH 响应读取中断，请取回原回复"))?
    {
        bytes.extend_from_slice(&chunk);
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| error("本机 DSH 响应格式无效"))?;
    if value["result"]["ok"] != true {
        return Err(error(
            "本机 DSH 未接受请求，请检查模型配置与服务版本；未自动重发",
        ));
    }
    Ok(value["result"]["value"].clone())
}

async fn inspect_host(host: &Host) -> AppResult<Health> {
    if let Ok(value) = host.rpc(ROUTE_PRESETS, json!({})).await {
        let presets = value["presets"]
            .as_array()
            .ok_or_else(|| error("本机 DSH 未返回可用的 Agent preset"))?;
        return Ok(Health {
            live: true,
            preset: {
                let id = current_preset_id()?;
                presets.iter().any(|row| row["id"] == id)
            },
        });
    }
    let value = host
        .call(
            "agentPreset.list",
            json!({}),
            &uuid::Uuid::new_v4().to_string(),
        )
        .await?;
    if value["authorable"] != true || !value["presets"].is_array() {
        return Err(error("本机 DSH 尚不支持独立对话工具，请更新 DSH 后重试"));
    }
    Ok(Health {
        live: false,
        preset: true,
    })
}

pub(super) async fn inspect(base: &str, auth: Option<&str>) -> AppResult<Health> {
    let host = Host::connect(base, auth).await?;
    inspect_host(&host).await
}

/// DSH 0.2 只从 profile 声明里读取 preset。写入一次补丁与内容寻址的工具模块后，运行中的
/// 宿主会重载补丁（`web` 模板）或需要重启（桌面 profile）。
pub(super) enum Install {
    Active,
    RestartRequired,
}

fn profiles_root() -> AppResult<PathBuf> {
    let root = preset_root()?;
    let home = root.parent().ok_or_else(|| error("本机 DSH 目录无效"))?;
    Ok(home.join("profiles"))
}

fn handshake_path() -> AppResult<PathBuf> {
    let root = preset_root()?;
    Ok(root
        .parent()
        .ok_or_else(|| error("本机 DSH 目录无效"))?
        .join(HANDSHAKE))
}

fn preset_source(handshake: &Path) -> String {
    include_str!("local_chat_dsh_profile_tool.mjs")
        .replace("__STATE__", &json!(handshake.to_string_lossy()).to_string())
        .replace("__TOOL__", &card_tool_spec().to_string())
        .replace("__CANVAS_TOOLS__", &json!(super::canvas_tools::specs()).to_string())
        .replace("__SEQUENCES__", &json!(super::sequence::specs()).to_string())
}

fn module_name(source: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = format!("{:x}", Sha256::digest(source.as_bytes()));
    format!("{TOOL_PREFIX}{}.mjs", &digest[..12])
}

// Hash the complete managed block, including the content-addressed tool/schema and persona.
fn preset_id(module: &str) -> String {
    use sha2::{Digest, Sha256};
    let contract = preset_block_template(module, "bowerbird-chat");
    let digest = format!("{:x}", Sha256::digest(contract.as_bytes()));
    format!("bowerbird-chat-{}", &digest[..16])
}

fn current_preset_id() -> AppResult<String> {
    Ok(preset_id(&module_name(&preset_source(&handshake_path()?))))
}

fn preset_block(module: &str) -> String {
    preset_block_template(module, &preset_id(module))
}

fn preset_block_template(module: &str, id: &str) -> String {
    let mut text = format!(
        "{PRESET_BEGIN}\n- insert:\n    - id: {PRESET_ROW}\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: {id}\n        order: 99\n        plugins:\n          - id: persona\n            name: '@deepseek-ai/dsh-persona'\n            config:\n              prefix: |-\n"
    );
    for line in skill_instructions().trim_end().lines() {
        if line.trim().is_empty() {
            text.push('\n');
        } else {
            text.push_str("                ");
            text.push_str(line);
            text.push('\n');
        }
    }
    text.push_str(&format!(
        "          - id: skill-filesystem\n            name: '@deepseek-ai/dsh-skill-filesystem'\n          - id: tool-skill\n            name: '@deepseek-ai/dsh-tool-skill'\n          - id: tool-ask-user\n            name: '@deepseek-ai/dsh-tool-ask-user'\n            config: {{ mode: timed, timeout: -1 }}\n          - id: bowerbird-cards\n            name: ./{module}\n{PRESET_END}\n"
    ));
    text
}

fn skill_instructions() -> String {
    format!(
        "{}\n{}",
        CHAT_INSTRUCTIONS.replace(
            "不得执行命令、读写用户文件、调用其他工具或请求权限。",
            "可使用 skill 加载本机技能目录中适用的技能，并按其正文完成本轮任务。只在用户要求建卡时使用 create_canvas_cards。只有缺少完成任务所必需的信息时才调用 ask_user_question，请省略 timeout，收到答复后继续原任务。不得执行命令、读写其他用户文件或请求权限。"
        ),
        "当前 Agent 卡片仅开放了显式导入卡片的作用域，不支持扫描全画布。需要了解或复用导入的配方卡片、其直连上游参考卡或接入当前 Agent 的输入卡片时，调用 read_canvas_cards（可省略 cardIds 一次读取全部已导入配方及直连上游参考；本机 DSH 只接收文本与素材元数据，不接收图片像素）。若尚未导入任何配方卡片，可提醒用户框选工作流卡片后从「+」拖到当前 Agent 卡片并选择「导入生成卡片」。禁止修改或覆盖已有卡片；当用户要求基于已导入配方调整主体、产品、服装、文案或提示词时，调用 clone_canvas_cards 为 clonable=true 的配方卡片生成修改后的副本，并通过 replaceInputs 替换输入连线、通过 overrides 更新提示词或内容（若沿用原卡片的行内引用，请保留对应的 @[refId] 占位符）。仅在用户明确要求创建或修改副本时才调用 create_canvas_cards 或 clone_canvas_cards。"
    )
}

/// Replace our own marker block in place, otherwise append it to the user patch list.
fn merge_patch(original: &str, block: &str) -> String {
    // The official first-run file has comments above its empty top-level sequence.
    // Earlier builds appended a managed block beneath that sequence; repair only
    // the empty sequence when it is the entire unmanaged YAML document.
    if let Some(at) = empty_sequence_offset(original) {
        let mut clean = original.to_owned();
        clean.replace_range(at..at + 2, "");
        return merge_patch(&clean, block);
    }
    let prepared;
    let original = if let Some(id) = managed_preset_id(block) {
        let begin = format!("# >>> bowerbird-chat retained {id}\n");
        let end = format!("# <<< bowerbird-chat retained {id}\n");
        if let Some((from, to)) = original.find(&begin).and_then(|start| {
            original[start + begin.len()..].find(&end).map(|after| (start, start + begin.len() + after + end.len()))
        }) {
            prepared = format!("{}{}", &original[..from], &original[to..]);
            prepared.as_str()
        } else { original }
    } else { original };
    if let Some(start) = original.find(PRESET_BEGIN) {
        let end = original[start..]
            .find(PRESET_END)
            .map(|offset| start + offset + PRESET_END.len());
        return match end {
            Some(end) => {
                let mut next = format!("{}{}{}", &original[..start], block.trim_end(), &original[end..]);
                let old = &original[start..end];
                if let Some(id) = managed_preset_id(old).filter(|id| Some(*id) != managed_preset_id(block)) {
                    let prior = old.trim_start_matches(PRESET_BEGIN).trim_end_matches(PRESET_END).trim()
                        .replacen(&format!("- id: {PRESET_ROW}"), &format!("- id: preset-{id}"), 1);
                    next.push_str(&format!("\n\n# >>> bowerbird-chat retained {id}\n{prior}\n# <<< bowerbird-chat retained {id}\n"));
                }
                next
            }
            None => format!("{}{}", &original[..start], block),
        };
    }
    let trimmed = original.trim();
    if trimmed.is_empty() {
        return block.to_string();
    }
    let mut text = original.trim_end().to_string();
    text.push_str("\n\n");
    text.push_str(block);
    text
}

fn managed_preset_id(block: &str) -> Option<&str> {
    block.lines().find_map(|line| {
        let id = line.strip_prefix("        id: ")?;
        let hash = id.strip_prefix("bowerbird-chat-")?;
        (hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(id)
    })
}

fn empty_sequence_offset(patch: &str) -> Option<usize> {
    let mut offset = 0;
    let mut sequence = None;
    let mut managed = false;
    for line in patch.split_inclusive('\n') {
        let text = line.trim();
        match text {
            PRESET_BEGIN => managed = true,
            PRESET_END => managed = false,
            _ if managed || text.is_empty() || text.starts_with('#') => (),
            _ => {
                let suffix = text.strip_prefix("[]")?.trim_start();
                if sequence.is_some() || (!suffix.is_empty() && !suffix.starts_with('#')) {
                    return None;
                }
                sequence = Some(offset + line.find("[]")?);
            }
        }
        offset += line.len();
    }
    sequence
}

pub(super) fn write_private(path: &Path, content: &str) -> AppResult<()> {
    use std::io::Write;
    std::fs::create_dir_all(path.parent().ok_or_else(|| error("DSH 配置目录无效"))?)?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> std::io::Result<()> {
        let mut file = options.open(&temp)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|_| error("DSH 配置写入失败，请检查目录权限"))
}

/// Only profile directories the DSH launcher owns: a loader root plus its manifest.
fn profile_dirs() -> AppResult<Vec<PathBuf>> {
    let root = profiles_root()?;
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.join("cordis.yml").is_file() && path.join("package.json").is_file() {
            found.push(path);
        }
    }
    found.sort();
    Ok(found)
}

/// The managed block currently written in a profile patch, if any.
fn managed_block(patch: &str) -> Option<&str> {
    let start = patch.find(PRESET_BEGIN)?;
    let end = patch[start..].find(PRESET_END)? + start + PRESET_END.len();
    Some(&patch[start..end])
}

fn preset_files_current(profiles: &[PathBuf], module: &str, source: &str, block: &str) -> bool {
    let managed = block.trim_end();
    !profiles.is_empty()
        && profiles.iter().all(|profile| {
            std::fs::read(profile.join(module)).is_ok_and(|bytes| bytes == source.as_bytes())
                && std::fs::read_to_string(profile.join("cordis.patch.yml"))
                    .ok()
                    .and_then(|text| {
                        managed_block(&text).map(|current| current.trim_end() == managed)
                    })
                    .unwrap_or(false)
        })
}

/// Whether the profiles on disk already point at the module this build ships.
pub(super) fn installed_current() -> bool {
    let Ok(profiles) = profile_dirs() else {
        return false;
    };
    let Ok(handshake) = handshake_path() else {
        return false;
    };
    let source = preset_source(&handshake);
    let module = module_name(&source);
    let block = preset_block(&module);
    preset_files_current(&profiles, &module, &source, &block)
}

async fn preset_listed(host: &Host, id: &str) -> AppResult<bool> {
    let value = host.rpc(ROUTE_PRESETS, json!({})).await?;
    let rows = value["presets"].as_array()
        .ok_or_else(|| error("本机 DSH 未返回可用的 Agent preset"))?;
    Ok(rows.iter().any(|row| row["id"] == id))
}

fn write_preset(profiles: &[PathBuf], module: &str, source: &str, block: &str) -> AppResult<()> {
    for profile in profiles {
        let patch = profile.join("cordis.patch.yml");
        let original = match std::fs::read_to_string(&patch) {
            Ok(text) => text,
            Err(detail) if detail.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return Err(error("本机 DSH 配置读取失败，请检查文件和目录权限")),
        };
        if (original.contains(PRESET_BEGIN) || original.contains(PRESET_END))
            && (managed_block(&original).is_none() || original.matches(PRESET_BEGIN).count() != 1
                || original.matches(PRESET_END).count() != 1)
        {
            return Err(error("本机 DSH 配置中的建卡组件标记不完整，请检查配置"));
        }
        let next = merge_patch(&original, block);
        let path = profile.join(module);
        if std::fs::read(&path).ok().as_deref() != Some(source.as_bytes()) {
            write_private(&path, source)?;
        }
        if next != original {
            write_private(&patch, &next)?;
        }
        // Prior sessions may still resolve their content-addressed modules.
    }
    Ok(())
}

/// Recover an existing web profile before the CLI parses it. A fresh home
/// is initialized by the official launcher, then installed via the normal RPC path.
pub(super) fn prepare_auto_profile() -> AppResult<()> {
    let web = profiles_root()?.join("web");
    if web.join("cordis.yml").is_file() && web.join("package.json").is_file() {
        let source = preset_source(&handshake_path()?);
        let module = module_name(&source);
        write_preset(&[web], &module, &source, &preset_block(&module))?;
    }
    Ok(())
}

/// Keeps the profile contract in sync: a newer build must replace an older managed preset, and
/// only a host that actually lists the preset again is reported as active.
pub(super) async fn install(base: &str, auth: Option<&str>) -> AppResult<Install> {
    let host = Host::connect(base, auth).await?;
    install_profile(&host, &profile_dirs()?, &handshake_path()?).await
}

async fn install_profile(host: &Host, profiles: &[PathBuf], handshake: &Path) -> AppResult<Install> {
    if profiles.is_empty() {
        return Err(error("找不到本机 DSH profile，请先启动一次 DSH"));
    }
    let source = preset_source(handshake);
    let module = module_name(&source);
    let block = preset_block(&module);
    let id = preset_id(&module);
    if preset_files_current(profiles, &module, &source, &block) {
        return Ok(if preset_listed(host, &id).await? {
            Install::Active
        } else {
            Install::RestartRequired
        });
    }
    write_preset(profiles, &module, &source, &block)?;
    for _ in 0..30 {
        if preset_listed(host, &id).await? {
            return Ok(Install::Active);
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Ok(Install::RestartRequired)
}

fn handshake_update(session: &str, endpoint: Option<(&str, &str)>) -> AppResult<()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = handshake_path()?;
    let mut all: Value = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({})),
        Err(detail) if detail.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(_) => return Err(error("本机 DSH 工具连接无法读取，请重新连接")),
    };
    match endpoint {
        Some((endpoint, token)) => {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as i64)
                .unwrap_or_default();
            all[session] = json!({"endpoint":endpoint,"token":token,"at":now});
            // A turn that never finished leaves a dead endpoint behind; keep the file small.
            if let Some(map) = all.as_object_mut() {
                map.retain(|_, entry| {
                    entry["at"]
                        .as_i64()
                        .is_some_and(|at| now - at < 86_400_000)
                });
            }
        }
        None => {
            if let Some(map) = all.as_object_mut() {
                map.remove(session);
            }
        }
    }
    write_private(&path, &all.to_string())
}

/// One entry per running turn: the profile preset is shared, the tool resolves its own session.
fn handshake_add(session: &str, endpoint: &str, token: &str) -> AppResult<()> {
    handshake_update(session, Some((endpoint, token)))
}

fn handshake_remove(session: &str) {
    let _ = handshake_update(session, None);
}

#[derive(Default)]
struct Reply {
    text: String,
    target: Option<i64>,
    latest: Option<i64>,
    reason: Option<String>,
    /// Host-reported failure code and message for an `error` turn ending.
    failure: Option<(String, String)>,
    question_calls: HashSet<String>,
}
impl Reply {
    fn failure_code(&self) -> Option<&str> {
        self.failure.as_ref().map(|(code, _)| code.as_str()).filter(|code| {
            !code.is_empty() && code.len() <= 64
                && code.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        })
    }

    fn observed_status(&self, db: &Database, turn: &str, pending: &Pending) -> AppResult<Option<&'static str>> {
        let status = self.status();
        if let Err(detail) = &status {
            let mut checkpoint = serde_json::to_value(pending)?;
            checkpoint["terminalError"] = json!(detail.to_string());
            checkpoint["failureCode"] = json!(self.failure_code());
            db.set_local_chat_provider_turn(turn, &checkpoint.to_string())?;
        }
        status
    }

    fn status(&self) -> AppResult<Option<&'static str>> {
        match self.reason.as_deref() {
            None => Ok(None),
            Some("completed") => Ok(Some("done")),
            Some("aborted") => Ok(Some("stopped")),
            Some("interrupted") => Ok(Some("interrupted")),
            Some("max-tokens") => Err(error("本机 DSH 回复达到长度上限，已保留收到的内容")),
            Some("blocked") => Err(error("本机 DSH 本轮被阻止，请检查 DSH 后继续")),
            Some("error") => Err(error(&self.failed())),
            _ => Err(error(
                "本机 DSH 本轮未完成，已保留收到的内容；可重跑这张卡片，重跑前请确认本轮已创建的卡片",
            )),
        }
    }

    /// Turn a host failure into an actionable line without echoing host internals or error codes:
    /// the desktop filters messages that carry underscore tokens, which used to replace this text
    /// with a generic fallback.
    fn failed(&self) -> String {
        let (code, detail) = match &self.failure {
            Some((code, detail)) => (code.as_str(), detail.as_str()),
            None => ("", ""),
        };
        let kept = if self.text.trim().is_empty() {
            ""
        } else {
            "，已保留收到的内容"
        };
        // The card tool is the usual culprit: the model streams broken tool arguments and DSH
        // rejects the turn before Bowerbird ever sees the call. An earlier batch of the same turn
        // may already be committed, so the retry hint never promises a clean rerun.
        if code == "AUTH" {
            return format!("本机 DSH 的模型授权未通过，请打开 DSH 检查登录状态和模型使用权限后重试{kept}。");
        }
        if detail.contains("tool input is invalid JSON") {
            return format!(
                "本机 DSH 本轮失败：模型返回的卡片工具参数不是合法 JSON；可重跑这张卡片，重跑前请确认本轮已创建的卡片{kept}"
            );
        }
        if code == "MALFORMED_RESPONSE" {
            return format!(
                "本机 DSH 本轮失败：模型回复格式异常；可重跑这张卡片，重跑前请确认本轮已创建的卡片{kept}"
            );
        }
        format!("本机 DSH 本轮失败；可重跑这张卡片，重跑前请确认本轮已创建的卡片{kept}")
    }
}

fn failure_detail(reason: &Value) -> Option<(String, String)> {
    let error = reason["error"].as_object()?;
    let code = error
        .get("code")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let message = error
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let message = if message.chars().count() > 240 {
        format!("{}…", message.chars().take(240).collect::<String>())
    } else {
        message
    };
    Some((code, message))
}

fn fold_history(entries: &[Value], rpc_id: &str, after: i64) -> AppResult<Reply> {
    let mut reply = Reply::default();
    let mut parts: BTreeMap<i64, String> = BTreeMap::new();
    // DSH 0.2 queues the turn as an inbox splice first; the matching user message may only
    // appear after `turn/start`, so remember the correlation until its turn is known.
    let mut armed = false;
    for entry in entries {
        let event = &entry["event"];
        if event["seq"]
            .as_i64()
            .ok_or_else(|| error("本机 DSH 历史编号无效"))?
            <= after
        {
            continue;
        }
        let data = &event["data"];
        match event["type"].as_str() {
            Some("turn/start") => {
                reply.latest = data["turn"].as_i64();
                if armed && reply.target.is_none() {
                    parts.clear(); // Discard provisional output from the preceding turn.
                    reply.target = reply.latest;
                    armed = false;
                }
            }
            Some("agent/inbox/spliced") => {
                let ours = data["inserted"].as_array().is_some_and(|items| {
                    items.iter().any(|item| {
                        item["source"]["rpcId"] == rpc_id || item["source"]["requestId"] == rpc_id
                    })
                });
                if ours {
                    armed = true;
                }
            }
            Some("user/message")
                if data["source"]["rpcId"] == rpc_id || data["source"]["requestId"] == rpc_id =>
            {
                reply.target = reply.latest;
            }
            Some("tool/call")
                if reply.target.is_some() && reply.target == reply.latest && data["name"] == "ask_user_question" =>
            {
                if let Some(call) = data["callId"].as_str() {
                    reply.question_calls.insert(call.to_owned());
                }
            }
            // After cold recovery, the native answer can enter a new turn. Follow only
            // replies explicitly attached to a tool call from this request's turn(s).
            Some("user/message")
                if data["source"]["kind"] == "user-question-reply" && reply.latest.is_some()
                    && data["source"]["callId"].as_str().is_some_and(|id| reply.question_calls.contains(id)) =>
            {
                if reply.target != reply.latest {
                    parts.clear();
                    reply.target = reply.latest;
                    reply.reason = None;
                    reply.failure = None;
                }
            }
            Some("assistant/chunk")
                if (reply.target.is_some() && data["turn"].as_i64() == reply.target)
                    || (armed && reply.target.is_none() && reply.latest.is_some() && data["turn"].as_i64() == reply.latest) =>
            {
                if data["chunk"]["type"] == "text-delta" {
                    let step = data["step"]
                        .as_i64()
                        .ok_or_else(|| error("本机 DSH 回复步骤无效"))?;
                    parts
                        .entry(step)
                        .or_default()
                        .push_str(data["chunk"]["text"].as_str().unwrap_or(""));
                }
            }
            Some("assistant/message")
                if (reply.target.is_some() && data["turn"].as_i64() == reply.target)
                    || (armed && reply.target.is_none() && reply.latest.is_some() && data["turn"].as_i64() == reply.latest) =>
            {
                // Replacement surface messages are context compaction, not new public replies.
                if event["surfaceOp"].is_object() {
                    continue;
                }
                let step = data["step"]
                    .as_i64()
                    .ok_or_else(|| error("本机 DSH 回复步骤无效"))?;
                let content = data["message"]["content"]
                    .as_array()
                    .ok_or_else(|| error("本机 DSH 回复内容无效"))?;
                let text = content
                    .iter()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("");
                parts.insert(step, text);
            }
            Some("turn/end") if reply.latest.is_some() && data["turn"].as_i64() == reply.latest => {
                if reply.target.is_none() && armed {
                    reply.target = reply.latest;
                    armed = false;
                }
                if reply.target == reply.latest {
                    let reason = &data["reason"];
                    reply.reason = Some(reason["kind"].as_str().unwrap_or("unknown").into());
                    reply.failure = failure_detail(reason);
                }
            }
            _ => {}
        }
    }
    if reply.target.is_none() { parts.clear(); }
    reply.text = parts
        .into_values()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(reply)
}

#[derive(Clone)]
struct GatewayState {
    app: AppHandle,
    db: Arc<Database>,
    id: String,
    turn: String,
    session: String,
    token: String,
    active: Arc<std::sync::atomic::AtomicBool>,
}

fn authorized(state: &GatewayState, headers: &axum::http::HeaderMap, body: &Value) -> bool {
    state.active.load(std::sync::atomic::Ordering::Acquire)
        && !headers.contains_key(axum::http::header::ORIGIN)
        && headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            == Some(format!("Bearer {}", state.token).as_str())
        && body["sessionId"] == state.session
        && body["callId"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && id.len() <= 200)
}

async fn tool_call(
    axum::extract::State(state): axum::extract::State<GatewayState>,
    headers: axum::http::HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    if !authorized(&state, &headers, &body) {
        return (
            axum::http::StatusCode::FORBIDDEN,
            axum::Json(json!({"error":"当前对话工具授权已失效"})),
        );
    }
    if let Some(tool) = body["name"].as_str().filter(|n| *n != "create_canvas_cards") {
        let call_id = body["callId"].as_str().unwrap();
        let result = if super::canvas_tools::supported(tool) {
            super::canvas_tools::perform_for_dsh(
                &state.app,
                &state.db,
                &state.id,
                &state.turn,
                call_id,
                tool,
                &body["arguments"],
            )
            .await
        } else {
            super::sequence::perform(
                &state.app,
                &state.db,
                &state.id,
                &state.turn,
                call_id,
                tool,
                &body["arguments"],
                None,
            )
            .await
        };
        return (axum::http::StatusCode::OK, axum::Json(result.unwrap_or_else(|e| json!({"success":false,"error":e.to_string()}))));
    }
    let auth = state.app.state::<AuthClient>();
    let entitlement = state.app.state::<EntitlementService>();
    let result = super::super::local_chat_cards::create_cards(
        &state.app,
        &state.db,
        &auth,
        &entitlement,
        &state.id,
        &state.turn,
        body["callId"].as_str().unwrap(),
        &body["arguments"],
    )
    .await;
    let value = match result {
        Ok(action) => json!({"success":true,"action":action}),
        Err(detail) => json!({"success":false,"error":detail.to_string()}),
    };
    (axum::http::StatusCode::OK, axum::Json(value))
}

struct Gateway {
    endpoint: String,
    token: String,
    active: Arc<std::sync::atomic::AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
impl Gateway {
    async fn start(
        app: &AppHandle,
        db: &Arc<Database>,
        id: &str,
        turn: &str,
        session: &str,
        mut cancel: watch::Receiver<bool>,
    ) -> AppResult<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let route=if super::sequence::granted(db,id,turn)?.is_some(){"/sequence-tools"}else{"/cards"};
        let endpoint = format!("http://{}{route}", listener.local_addr()?);
        let token = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let active = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let state = GatewayState {
            app: app.clone(),
            db: db.clone(),
            id: id.into(),
            turn: turn.into(),
            session: session.into(),
            token: token.clone(),
            active: active.clone(),
        };
        let router = axum::Router::new()
            .route(route, axum::routing::post(tool_call))
            .layer(axum::extract::DefaultBodyLimit::max(512_000))
            .with_state(state);
        let cancellation = active.clone();
        let task = tokio::spawn(async move {
            let shutdown = async move {
                let _ = cancel.wait_for(|stop| *stop).await;
                cancellation.store(false, std::sync::atomic::Ordering::Release);
            };
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(shutdown)
                .await;
        });
        Ok(Self {
            endpoint,
            token,
            active,
            task,
        })
    }
}
impl Drop for Gateway {
    fn drop(&mut self) {
        self.active
            .store(false, std::sync::atomic::Ordering::Release);
        self.task.abort();
    }
}

fn preset_source_for_turn(endpoint: &str, token: &str, session: &str) -> String {
    format!(
        "const connection = {};\nconst cardTool = {};\nconst canvasTools = {};\nconst sequenceTools = {};\n{}",
        json!({"endpoint":endpoint,"token":token,"session":session}),
        card_tool_spec(),
        json!(super::canvas_tools::specs()),
        json!(if endpoint.ends_with("/sequence-tools"){super::sequence::specs()}else{vec![]}),
        include_str!("local_chat_dsh_tool.mjs")
    )
}

struct Preset {
    id: String,
    directory: PathBuf,
}
impl Drop for Preset {
    fn drop(&mut self) {
        // Only the files exclusively created by this turn; preserve any unexpected contents.
        for name in ["agent.cordis.yml", "bowerbird-tools.mjs"] {
            let _ = std::fs::remove_file(self.directory.join(name));
        }
        let _ = std::fs::remove_dir(&self.directory);
    }
}

fn prepare_preset(
    root: &std::path::Path,
    turn: &str,
    endpoint: &str,
    token: &str,
    session: &str,
) -> AppResult<Preset> {
    // A unique directory is never overwritten, including after interrupted installation.
    ulid::Ulid::from_string(turn).map_err(|_| error("对话轮次编号无效"))?;
    let id = format!("bowerbird-chat-{turn}");
    std::fs::create_dir_all(root)?;
    let directory = root.join(&id);
    std::fs::create_dir(&directory)?;
    let preset = Preset { id, directory };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&preset.directory, std::fs::Permissions::from_mode(0o700))?;
    }
    let rows = json!([
        {"id":"persona","name":"@deepseek-ai/dsh-persona","config":{"text":skill_instructions(),"complete":true,"includeRuntimeContext":false}},
        {"id":"skill-filesystem","name":"@deepseek-ai/dsh-skill-filesystem"},
        {"id":"tool-skill","name":"@deepseek-ai/dsh-tool-skill"},
        {"id":"bowerbird-cards","name":"./bowerbird-tools.mjs"}
    ]);
    std::fs::write(
        preset.directory.join("bowerbird-tools.mjs"),
        preset_source_for_turn(endpoint, token, session),
    )?;
    // JSON is a strict subset of YAML. Publish the discoverable composition last.
    std::fs::write(
        preset.directory.join("agent.cordis.yml"),
        serde_json::to_vec(&rows)?,
    )?;
    Ok(preset)
}

fn preset_root() -> AppResult<PathBuf> {
    if let Some(home) = std::env::var_os("DSH_HOME").filter(|value| !value.is_empty()) {
        let home = PathBuf::from(home);
        if !home.is_absolute() {
            return Err(error("DSH_HOME 须为本机绝对目录"));
        }
        return Ok(home.join(".agent-presets"));
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .ok_or_else(|| error("无法定位本机 DSH 用户目录"))?;
    Ok(PathBuf::from(home).join(".dsh/.agent-presets"))
}

pub(super) async fn run(
    app: &AppHandle,
    db: &Arc<Database>,
    id: &str,
    turn: &str,
    base: &str,
    auth: Option<&str>,
    cancel: watch::Receiver<bool>,
) -> AppResult<&'static str> {
    let host = Host::connect(base, auth).await?;
    let health = inspect_host(&host).await?;
    if health.live {
        if (!health.preset || !installed_current())
            && matches!(install(base, auth).await?, Install::RestartRequired)
        {
            return Err(error("本机 DSH 建卡组件尚未加载，请重启 DSH 后重跑这张卡片"));
        }
        run_live(app, db, id, turn, &host, cancel).await
    } else {
        run_legacy(app, db, id, turn, &host, cancel).await
    }
}

/// DSH 0.2 session bound to this build's managed preset.
async fn run_live(
    app: &AppHandle,
    db: &Arc<Database>,
    id: &str,
    turn: &str,
    host: &Host,
    cancel: watch::Receiver<bool>,
) -> AppResult<&'static str> {
    if *cancel.borrow() {
        return Ok("stopped");
    }
    let interactive = db.local_chat_turn_uses_history(turn)?;
    let saved = if interactive { db.local_chat_provider_thread(id)? } else { None };
    let session = if interactive { session_id(&format!("conversation:{id}")) } else { session_id(turn) };
    let after = if let Some(saved) = saved.as_ref() {
        if saved != &session {
            return Err(error("本机 DSH 对话编号不匹配，本轮未发送"));
        }
        host.continuation_cursor(&session).await?
    } else { -1 };
    let gateway = Gateway::start(app, db, id, turn, &session, cancel.clone()).await?;
    handshake_add(&session, &gateway.endpoint, &gateway.token)?;
    let result = async {
        // The preset checks the handshake when the agent is created to restrict inherited tools.
        if saved.is_none() {
            let preset = current_preset_id()?;
            let create = json!({"sessionId":session,"cwd":preset_root()?.parent(),"agentPreset":preset});
            let created = host.rpc(ROUTE_CREATE, json!({"request": create})).await?;
            if created["sessionId"] != session || created["agentPreset"] != preset {
                return Err(error("本机 DSH 未确认对话编号和建卡组件，本轮未发送"));
            }
            if interactive {
                db.set_local_chat_provider_thread(id, &session)?;
            }
        }
        live_turn(app, db, id, turn, host, &session, after, &gateway, cancel).await
    }.await;
    handshake_remove(&session);
    result
}

#[allow(clippy::too_many_arguments)]
async fn live_turn(
    app: &AppHandle,
    db: &Arc<Database>,
    id: &str,
    turn: &str,
    host: &Host,
    session: &str,
    after: i64,
    gateway: &Gateway,
    cancel: watch::Receiver<bool>,
) -> AppResult<&'static str> {
    let chat = db
        .get_local_chat(id)?
        .ok_or_else(|| error("对话记录不存在"))?;
    if let Some(options) = db.local_chat_turn_options(turn)? {
        let catalog = host.rpc("session/modelCatalog", json!({})).await?;
        let group = catalog["groups"].as_array().and_then(|groups| groups.iter()
            .filter(|group| group["models"].as_array().is_some_and(|models| models.iter().any(|m| m["id"].as_str() == options.model.as_deref())))
            .max_by_key(|group| group["id"] == catalog["default"]["provider"]))
            .and_then(|group| group["id"].as_str()).ok_or_else(|| error("当前 DSH 服务未提供所选模型"))?;
        let request = json!({"sessionId":session,"provider":group,"model":options.model,"reasoningEffort":options.reasoning_effort});
        let reply = host.rpc("session/selectModel", json!({"request": request})).await?;
        if reply["selected"]["model"] != request["model"] || reply["selected"]["reasoningEffort"] != request["reasoningEffort"] || reply["selected"]["provider"] != request["provider"] {
            return Err(error("本机 DSH 没有确认所选模型和思考程度，请重新选择"));
        }
    }
    let prompt = dsh::prompt(&chat, turn)?;
    let pending = Pending {
        version: 1,
        base: host.base.clone(),
        session: session.to_string(),
        rpc_id: uuid::Uuid::new_v4().to_string(),
        after,
        questions_enabled: true,
    };
    // Save before dispatch: a lost acknowledgement must never create a second model turn.
    db.set_local_chat_provider_turn(turn, &serde_json::to_string(&pending)?)?;
    if *cancel.borrow() {
        return Ok("stopped");
    }
    let accepted = host
        .rpc(
            ROUTE_PROMPT,
            json!({"request": {
                "sessionId": session,
                "mode": "queue",
                "requestId": pending.rpc_id,
                "content": [{"type":"text","text":prompt}],
            }}),
        )
        .await?;
    if accepted["accepted"] != true {
        return Err(error("本机 DSH 未确认接收，请取回原回复；未自动重发"));
    }
    observe_live(app, db, id, turn, host, &pending, gateway, cancel).await
}

#[allow(clippy::too_many_arguments)]
async fn observe_live(
    app: &AppHandle, db: &Database, id: &str, turn: &str, host: &Host,
    pending: &Pending, gateway: &Gateway, cancel: watch::Receiver<bool>,
) -> AppResult<&'static str> {
    let session = &pending.session;
    let mut last_active = Instant::now();
    let mut cancellation = None;
    let mut cancel_sent = false;
    let mut saved = db.get_local_chat(id)?.and_then(|chat| chat.messages.into_iter()
        .find(|message| message.turn_id == turn && message.role == "assistant")).map(|message| message.text).unwrap_or_default();
    loop {
        let reply = fold_history(&host.events(pending).await?, &pending.rpc_id, pending.after)?;
        if reply.text != saved {
            save_stream_text(app, db, id, turn, &saved, &reply.text)?;
            saved = reply.text.clone();
        }
        let pending_question = host.has_pending_questions(session, &reply).await?;
        if pending_question {
            last_active = Instant::now();
        }
        if !pending_question || !matches!(reply.reason.as_deref(), Some("completed" | "interrupted")) {
            if let Some(status) = reply.observed_status(db, turn, pending)? {
                return Ok(status);
            }
        }
        if *cancel.borrow() {
            gateway
                .active
                .store(false, std::sync::atomic::Ordering::Release);
            cancellation.get_or_insert_with(Instant::now);
            if pending_question && matches!(reply.reason.as_deref(), Some("completed" | "interrupted")) {
                return Ok("stopped");
            }
            if !cancel_sent && reply.target.is_some() {
                if reply.latest != reply.target {
                    return Err(error(
                        "本机 DSH 会话已发生变化，未中断其他轮次；请取回原回复",
                    ));
                }
                host.rpc(ROUTE_CANCEL, json!({"request": {"sessionId": session}}))
                    .await?;
                cancel_sent = true;
            }
        }
        if cancellation.is_some_and(|sent| sent.elapsed() > Duration::from_secs(20)) {
            return Err(error(
                "本机 DSH 尚未确认停止，工具通道已关闭；请稍后取回原回复",
            ));
        }
        if last_active.elapsed() > Duration::from_secs(1800) {
            return Err(error("本机 DSH 回复等待超时，未自动重发；请取回原回复"));
        }
        tokio::time::sleep(Duration::from_millis(750)).await;
    }
}

/// DSH 0.1 session: one throwaway preset directory per turn carries the card tool.
async fn run_legacy(
    app: &AppHandle,
    db: &Arc<Database>,
    id: &str,
    turn: &str,
    host: &Host,
    cancel: watch::Receiver<bool>,
) -> AppResult<&'static str> {
    if *cancel.borrow() {
        return Ok("stopped");
    }
    if db.local_chat_turn_options(turn)?.is_some() {
        return Err(error("当前本机 DSH 版本不支持选择模型，请升级 DSH 或使用服务配置"));
    }
    let session = session_id(turn);
    let gateway = Gateway::start(app, db, id, turn, &session, cancel.clone()).await?;
    let root = preset_root()?;
    let preset = prepare_preset(&root, turn, &gateway.endpoint, &gateway.token, &session)?;
    let cwd = root.parent().ok_or_else(|| error("本机 DSH 目录无效"))?;
    let created = host
        .call(
            "session.create",
            json!({"sessionId":session,"cwd":cwd,"agentPreset":preset.id}),
            &uuid::Uuid::new_v4().to_string(),
        )
        .await?;
    if created["sessionId"] != session || created["agentPreset"] != preset.id {
        return Err(error("本机 DSH 未启用本轮独立工具，未发送对话"));
    }
    let chat = db
        .get_local_chat(id)?
        .ok_or_else(|| error("对话记录不存在"))?;
    let prompt = dsh::prompt(&chat, turn)?;
    let pending = Pending {
        version: 1,
        base: host.base.clone(),
        session,
        rpc_id: uuid::Uuid::new_v4().to_string(),
        after: -1,
        questions_enabled: false,
    };
    // Save before dispatch: a lost acknowledgement must never create a second model turn.
    db.set_local_chat_provider_turn(turn, &serde_json::to_string(&pending)?)?;
    if *cancel.borrow() {
        return Ok("stopped");
    }
    let accepted=host.call("session.prompt",json!({"sessionId":pending.session,"mode":"queue","content":[{"type":"text","text":prompt}]}),&pending.rpc_id).await?;
    if accepted["accepted"] != true {
        return Err(error("本机 DSH 未确认接收，请取回原回复；未自动重发"));
    }
    let start = Instant::now();
    let mut cancellation = None;
    let mut cancel_sent = false;
    let mut saved = String::new();
    loop {
        let reply = fold_history(
            &host.history(&pending).await?,
            &pending.rpc_id,
            pending.after,
        )?;
        if reply.text != saved {
            save_stream_text(app, db, id, turn, &saved, &reply.text)?;
            saved = reply.text.clone();
        }
        if let Some(status) = reply.observed_status(db, turn, &pending)? {
            return Ok(status);
        }
        if *cancel.borrow() {
            gateway
                .active
                .store(false, std::sync::atomic::Ordering::Release);
            cancellation.get_or_insert_with(Instant::now);
            if !cancel_sent && reply.target.is_some() {
                if reply.latest != reply.target {
                    return Err(error(
                        "本机 DSH 会话已发生变化，未中断其他轮次；请取回原回复",
                    ));
                }
                host.call(
                    "session.cancel",
                    json!({"sessionId":pending.session}),
                    &uuid::Uuid::new_v4().to_string(),
                )
                .await?;
                cancel_sent = true;
            }
        }
        if cancellation.is_some_and(|sent| sent.elapsed() > Duration::from_secs(20)) {
            return Err(error(
                "本机 DSH 尚未确认停止，工具通道已关闭；请稍后取回原回复",
            ));
        }
        if start.elapsed() > Duration::from_secs(1800) {
            return Err(error("本机 DSH 回复等待超时，未自动重发；请取回原回复"));
        }
        tokio::time::sleep(Duration::from_millis(750)).await;
    }
}

pub(super) async fn recover(
    db: &Database,
    id: &str,
    base: &str,
    auth: Option<&str>,
) -> AppResult<()> {
    let (turn, saved) = db.local_chat_recovery(id)?;
    let pending: Pending =
        serde_json::from_str(&saved).map_err(|_| error("原本机 DSH 任务记录不完整"))?;
    if pending.version != 1
        || pending.base != local_base(base)?
        || (pending.session != session_id(&turn)
            && db.local_chat_provider_thread(id)?.as_deref() != Some(pending.session.as_str()))
    {
        return Err(error("本机 DSH 服务已改变，请连接原服务后取回回复"));
    }
    let host = Host::connect(base, auth).await?;
    let health = inspect_host(&host).await?;
    let reply = if health.live {
        fold_history(&host.events(&pending).await?, &pending.rpc_id, pending.after)?
    } else {
        fold_history(
            &host.history(&pending).await?,
            &pending.rpc_id,
            pending.after,
        )?
    };
    let message;
    if matches!(reply.reason.as_deref(), Some("completed" | "interrupted"))
        && host.has_pending_questions(&pending.session, &reply).await?
    {
        return Err(error("本机 DSH 仍在等待此任务的问题答复"));
    }
    let outcome = match reply.status() {
        Ok(Some("done")) => RestoredChatOutcome::Done,
        Ok(Some(_)) => RestoredChatOutcome::Interrupted,
        Err(detail) => {
            message = detail.to_string();
            RestoredChatOutcome::DshFailed { message: &message, code: reply.failure_code() }
        }
        Ok(None) => return Err(error("原本机 DSH 任务尚未结束或无法确认；未重新发送")),
    };
    db.restore_local_chat_reply(id, &turn, &saved, &reply.text, outcome)
}

#[cfg(test)]
#[path = "local_chat_dsh_local_tests.rs"]
mod tests;
