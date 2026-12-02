//! Local MiniMax-H3-Image API graphs derived from Comfy-Org's image_minimax_h3_image templates.
use super::{
    types::{Capabilities, Chunk, CodexRequest, CodexResult, GenOutcome},
    GenProvider,
};
use crate::{
    cloud::{AuthClient, EntitlementService},
    commands::{
        colab_runtime::{self, Activity, ColabState, ComputeTarget, TaskAccess},
        comfy_memory,
    },
    db::Database,
    commands::comfy_video::{client, endpoint, json_response, upload_image_path},
    error::{AppError, AppResult},
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{io::AsyncWriteExt, sync::mpsc};
use tauri::{AppHandle, Manager};

pub const KEY: &str = "minimax-h3-image";
const UNET: &str = "minimax_h3_image_pruned_int8_convrot.safetensors";
const CLIP: &str = "qwen3vl_32b_minimax_h3_int8_convrot.safetensors";
const VAE: &str = "minimax_h3_image_vae_fp16.safetensors";
pub fn models(_: bool) -> &'static [&'static str] {
    &[UNET, CLIP, VAE]
}

/// Bind the editor's explicit mentions to H3's actual, unchanged upload order.
pub fn reference_prompt(prompt: &str, names: &[Option<String>]) -> String {
    if names.is_empty() { return prompt.to_owned(); }
    let mut aliases = Vec::new();
    for (i, name) in names.iter().enumerate() {
        if let Some(name) = name.as_deref().filter(|name| !name.is_empty()) {
            aliases.push((format!("@{name}"), format!("<Picture {}>", i + 1)));
        }
    }
    // Match once, longest first: a replacement must not become another mention.
    aliases.sort_by_key(|(alias, _)| std::cmp::Reverse(alias.len()));
    let mut patterns = aliases.iter().map(|(alias, _)| regex::escape(alias)).collect::<Vec<_>>();
    patterns.push("@(?:图片|图|image)(?P<index>[1-9][0-9]*)".into());
    let pattern = patterns.join("|");
    regex::Regex::new(&pattern).unwrap().replace_all(prompt, |caps: &regex::Captures<'_>| {
        if let Some(index) = caps.name("index").and_then(|m| m.as_str().parse::<usize>().ok()).filter(|index| *index <= names.len()) {
            return format!("<Picture {index}>");
        }
        aliases.iter().find(|(alias, _)| alias == &caps[0]).map(|(_, label)| label.clone()).unwrap_or_else(|| caps[0].into())
    }).into_owned()
}
fn err(message: impl Into<String>) -> AppError {
    AppError::Other(message.into())
}

fn dimensions(ratio: Option<&str>, reference: Option<(u32, u32)>) -> AppResult<(u32, u32)> {
    let (w, h) = match ratio {
        None | Some("auto" | "") => reference.unwrap_or((1, 1)),
        Some("1:1") => (1, 1),
        Some("3:4") => (3, 4),
        Some("4:3") => (4, 3),
        Some("2:3") => (2, 3),
        Some("3:2") => (3, 2),
        Some("16:9") => (16, 9),
        Some("9:16") => (9, 16),
        _ => return Err(err("请选择支持的画面比例")),
    };
    let scale = (4.0 * 1024.0 * 1024.0 / (f64::from(w) * f64::from(h))).sqrt();
    let align = |x| ((f64::from(x) * scale / 32.).round() as u32).saturating_mul(32);
    let size = (align(w), align(h));
    if size.0 == 0 || size.1 == 0 || size.0.max(size.1) > 16384 {
        return Err(err("参考图比例过于极端，请指定画面比例"));
    }
    Ok(size)
}

fn graph(
    prompt: &str,
    refs: &[String],
    size: (u32, u32),
    seed: u64,
    request: &str,
) -> AppResult<Value> {
    let mut graph = json!({
        "1":{"class_type":"UNETLoader","inputs":{"unet_name":UNET,"weight_dtype":"default"}},
        "2":{"class_type":"CLIPLoader","inputs":{"clip_name":CLIP,"type":"minimax","device":"default"}},
        "3":{"class_type":"VAELoader","inputs":{"vae_name":VAE}},
        "5":{"class_type":"MiniMaxH3ImageConditioning","inputs":{"clip":["2",0],"vae":["3",0],"prompt":prompt,"width":size.0,"height":size.1}},
        "6":{"class_type":"ConditioningZeroOut","inputs":{"conditioning":["5",0]}},
        "7":{"class_type":"KSampler","inputs":{"seed":seed,"steps":6,"cfg":1.0,"sampler_name":"euler","scheduler":"simple","denoise":1.0,"model":["1",0],"positive":["5",0],"negative":["6",0],"latent_image":["5",1]}},
        "8":{"class_type":"VAEDecode","inputs":{"samples":["7",0],"vae":["3",0]}},
        "9":{"class_type":"SaveImage","inputs":{"images":["8",0],"filename_prefix":format!("Bowerbird/{request}")}}
    });
    if !refs.is_empty() {
        for (index, name) in refs.iter().enumerate() {
            let id = format!("load{}", index + 1);
            graph[&id] = json!({"class_type":"LoadImage","inputs":{"image":name}});
            let source = if index == 0 {
                graph["resize"] = json!({"class_type":"ResizeImageMaskNode","inputs":{"input":[id,0],"resize_type":"scale total pixels","resize_type.megapixels":4.0,"scale_method":"area"}});
                graph["align"] = json!({"class_type":"ResizeImageMaskNode","inputs":{"input":["resize",0],"resize_type":"scale to multiple","resize_type.multiple":32,"scale_method":"area"}});
                "align"
            } else {
                &id
            };
            graph["5"]["inputs"][format!("images.image_{}", index + 1)] = json!([source, 0]);
        }
    }
    Ok(graph)
}

pub async fn check(http: &reqwest::Client, base: &str, edit: bool) -> AppResult<()> {
    let info = json_response(http.get(format!("{base}/object_info"))).await?;
    let refs = if edit {
        vec!["check.png".into()]
    } else {
        vec![]
    };
    for node in graph("", &refs, (2048, 2048), 0, "check")?
        .as_object()
        .unwrap()
        .values()
    {
        let class = node["class_type"].as_str().unwrap();
        if !info[class].is_object() {
            return Err(err(format!(
                "缺少节点 {class}，请准备支持 H3 图片的 ComfyUI 0.45.0 或更新版"
            )));
        }
        for field in ["unet_name", "clip_name", "vae_name"] {
            if let Some(name) = node["inputs"][field].as_str() {
                let field = &info[class]["input"]["required"][field];
                let choices = field[0]
                    .as_array()
                    .or_else(|| field[1]["options"].as_array());
                if !choices.is_some_and(|list| list.iter().any(|v| v == name)) {
                    return Err(err(format!("本机 ComfyUI 缺少模型 {name}")));
                }
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubmissionPhase {
    Planned,
    Armed,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Ticket {
    endpoint: String,
    owner: String,
    id: uuid::Uuid,
    #[serde(default)]
    compute_target: ComputeTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    colab_runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    submission: Option<SubmissionPhase>,
}
impl Ticket {
    pub fn new(endpoint: String, owner: String) -> Self {
        Self {
            endpoint,
            owner,
            id: uuid::Uuid::new_v4(),
            compute_target: ComputeTarget::Local,
            colab_runtime_id: None,
            submission: None,
        }
    }
    pub(crate) fn new_colab(owner: String, colab: &ColabState) -> AppResult<Self> {
        let (access, _activity) = colab.new_task(&owner).map_err(colab_runtime::task_error)?;
        let mut ticket = Self::new(String::new(), owner);
        ticket.compute_target = ComputeTarget::Colab;
        ticket.colab_runtime_id = Some(access.attempt.runtime_id);
        ticket.submission = Some(SubmissionPhase::Planned);
        Ok(ticket)
    }

    pub fn encode(&self) -> AppResult<String> {
        Ok(serde_json::to_string(self)?)
    }
    async fn original_connection(&self, colab: &ColabState)
        -> AppResult<(String, reqwest::Client, Option<Activity>)>
    {
        match self.compute_target {
            ComputeTarget::Local => Ok((endpoint(&self.endpoint)?, client()?, None)),
            ComputeTarget::Colab => match colab.original_task(&self.owner, self.colab_runtime_id.as_deref()).await? {
                TaskAccess::Ready(access, activity) => {
                    Ok((endpoint(&access.endpoint)?, colab_runtime::bridge_client(&access)?, Some(activity)))
                }
                TaskAccess::Released => Err(err(colab_runtime::RUNTIME_RELEASED)),
            },
        }
    }

    fn check_owner(&self, auth: &AuthClient) -> AppResult<()> {
        if auth.snapshot().user_id.as_deref() != Some(self.owner.as_str()) {
            return Err(err("请使用提交任务时的账号取回 H3 图片"));
        }
        Ok(())
    }
}

pub struct Provider {
    pub ticket: Ticket,
    pub auth: AuthClient,
    pub colab: ColabState,
    pub(crate) colab_app: Option<AppHandle>,
    pub(crate) submission_job: Option<(Arc<Database>, String)>,
}

impl Provider {
    fn require_colab_enabled(&self) -> AppResult<()> {
        let app = self.colab_app.as_ref().ok_or_else(|| colab_runtime::task_error(
            crate::commands::colab_api::ColabError::Disabled,
        ))?;
        self.colab.require_enabled(&self.auth, &app.state::<EntitlementService>())
            .map_err(colab_runtime::task_error)
    }

    fn arm_submission(&self) -> AppResult<()> {
        let (db, job_id) = self.submission_job.as_ref()
            .ok_or_else(|| err("未找到 Colab 任务的持久化记录。"))?;
        if self.ticket.submission != Some(SubmissionPhase::Planned) {
            return Err(err("Colab 任务可能已提交，请取回原任务。"));
        }
        let mut armed = self.ticket.clone();
        armed.submission = Some(SubmissionPhase::Armed);
        let updated = db.conn.lock().unwrap().execute(
            "UPDATE task_queue SET payload=json_set(payload,'$.submit_id',?1)
             WHERE id=?2 AND kind='generation' AND status='running' AND provider=?3
             AND json_extract(payload,'$.submit_id')=?4",
            rusqlite::params![armed.encode()?, job_id, KEY, self.ticket.encode()?],
        )?;
        if updated != 1 {
            return Err(err("Colab 任务可能已提交或已停止，请查看原任务。"));
        }
        Ok(())
    }
}
#[async_trait]
impl GenProvider for Provider {
    fn name(&self) -> &str {
        KEY
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            chat: false,
            caption: false,
            generate: true,
        }
    }
    async fn run(&self, _: CodexRequest) -> AppResult<CodexResult> {
        Err(err("MiniMax-H3-Image 仅用于生成图片"))
    }
    async fn generate_image(
        &self,
        req: CodexRequest,
        tx: &mpsc::Sender<Chunk>,
        _: Option<String>,
    ) -> AppResult<GenOutcome> {
        let started = Instant::now();
        let remote = self.ticket.compute_target == ComputeTarget::Colab;
        self.ticket.check_owner(&self.auth)?;
        let (base, http, _activity) = if remote {
            self.require_colab_enabled()?;
            let (access, activity) = self.colab.new_task(&self.ticket.owner).map_err(colab_runtime::task_error)?;
            if self.ticket.colab_runtime_id.as_deref() != Some(access.attempt.runtime_id.as_str()) {
                return Err(err("Colab 实例已切换，请重新提交生成。"));
            }
            if self.ticket.submission != Some(SubmissionPhase::Planned) {
                return Err(err("Colab 任务可能已提交，请取回原任务。"));
            }
            (endpoint(&access.endpoint)?, colab_runtime::bridge_client(&access)?, Some(activity))
        } else {
            (endpoint(&self.ticket.endpoint)?, client()?, None)
        };
        let id = self.ticket.id.to_string();
        if req.reference_images.len() > 50 {
            return Err(err("图片编辑最多支持 50 张参考图"));
        }
        if remote {
            check(&http, &base, !req.reference_images.is_empty()).await
                .map_err(|_| err("Colab 当前环境缺少图片节点或模型，请释放显卡后从 H3 图片重新启动。"))?;
        }
        let mut refs = Vec::new();
        let mut first = None;
        for (i, path) in req.reference_images.into_iter().enumerate() {
            self.ticket.check_owner(&self.auth)?;
            let (name, size) =
                upload_image_path(&http, &base, path, &id, &format!("ref{}", i + 1)).await?;
            first.get_or_insert(size);
            refs.push(name);
        }
        let size = dimensions(req.ratio.as_deref(), first)?;
        let seed = u64::from_le_bytes(self.ticket.id.as_bytes()[..8].try_into().unwrap()) >> 11;
        let graph = graph(&req.instruction, &refs, size, seed, &id)?;
        self.ticket.check_owner(&self.auth)?;
        let mut cache = if remote { None } else { Some(comfy_memory::before_submit(&http, &base, UNET).await) };
        self.ticket.check_owner(&self.auth)?;
        if remote {
            self.require_colab_enabled()?;
            self.arm_submission()?;
        }
        if let Some(cache) = &mut cache { cache.submitted(UNET); }
        let response = json_response(
            http.post(format!("{base}/prompt"))
                .timeout(Duration::from_secs(25))
                .json(&json!({"prompt_id":id,"prompt":graph,"client_id":id})),
        )
        .await;
        drop(cache);
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                if remote { return Err(err("Colab 图片提交结果待核对，请继续取回原任务。")); }
                if let Some(guidance) = comfy_memory::host_buffer_guidance(&base, &error.to_string()).await {
                    return Err(err(guidance));
                }
                return Err(error);
            }
        };
        if response["prompt_id"] != id {
            return Err(err("服务未确认指定的任务编号，请检查 ComfyUI 版本"));
        }
        let _ = tx.send(Chunk::Submit { submit_id: id.clone() }).await;
        let (source_images, temp_dir) = retrieve(&self.ticket, &self.auth, &http, &base).await?;
        Ok(GenOutcome {
            text: String::new(),
            session_id: Some(id.clone()),
            submit_id: Some(id.clone()),
            elapsed_ms: started.elapsed().as_millis() as u64,
            source_images,
            temp_dir: Some(temp_dir),
        })
    }
}
pub fn verify_owner(encoded: &str, auth: &AuthClient) -> AppResult<()> {
    serde_json::from_str::<Ticket>(encoded)?.check_owner(auth)
}
pub async fn recover(encoded: &str, auth: &AuthClient, colab: &ColabState) -> AppResult<(Vec<PathBuf>, PathBuf)> {
    let ticket: Ticket = serde_json::from_str(encoded)?;
    ticket.check_owner(auth)?;
    if ticket.compute_target == ComputeTarget::Colab && ticket.submission != Some(SubmissionPhase::Armed) {
        return Err(err("重启前尚未提交到 Colab，可以重新生成。"));
    }
    let (base, http, _activity) = ticket.original_connection(colab).await?;
    retrieve(&ticket, auth, &http, &base).await
}
pub fn session(encoded: &str) -> Option<String> {
    serde_json::from_str::<Ticket>(encoded)
        .ok()
        .map(|t| t.id.to_string())
}
pub async fn cancel(encoded: &str, auth: &AuthClient, colab: &ColabState) -> AppResult<()> {
    let ticket: Ticket = serde_json::from_str(encoded)?;
    ticket.check_owner(auth)?;
    let remote = ticket.compute_target == ComputeTarget::Colab;
    if remote && ticket.submission == Some(SubmissionPhase::Planned) { return Ok(()); }
    let (base, http, _activity) = ticket.original_connection(colab).await?;
    ticket.check_owner(auth)?;
    let response = json_response(http.post(format!("{base}/api/jobs/{}/cancel", ticket.id))
        .timeout(Duration::from_secs(8))).await?;
    if response["cancelled"] != true {
        return Err(err("原 H3 图片任务已离开队列或尚未提交，可取回原任务检查结果"));
    }
    let id = ticket.id.to_string();
    for _ in 0..30 {
        ticket.check_owner(auth)?;
        let queue = json_response(http.get(format!("{base}/queue")).timeout(Duration::from_secs(5))).await?;
        let queued = ["queue_running", "queue_pending"].iter().any(|key| {
            queue[*key].as_array().is_some_and(|rows| rows.iter().any(|row| row[1] == id))
        });
        if !queued { return Ok(()); }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Err(err(if remote {
        "Colab 图片任务仍在停止中，请稍后检查原任务状态。"
    } else {
        "本机图片任务仍在停止中，尚未确认停止，请稍后检查原任务状态"
    }))
}
async fn query_status(http: &reqwest::Client, url: String) -> AppResult<Value> {
    for attempt in 1..=3 {
        match json_response(http.get(&url).timeout(Duration::from_secs(30))).await {
            Err(e) if attempt < 3 && (e.to_string().starts_with("无法连接本机 ComfyUI") || e.to_string().contains("本机服务查询暂时中断")) => tokio::time::sleep(Duration::from_secs(2)).await,
            result => return result,
        }
    }
    unreachable!()
}
async fn retrieve(ticket: &Ticket, auth: &AuthClient, http: &reqwest::Client, base: &str) -> AppResult<(Vec<PathBuf>, PathBuf)> {
    let remote = ticket.compute_target == ComputeTarget::Colab;
    let id = ticket.id.to_string();
    let mut misses = 0;
    loop {
        ticket.check_owner(auth)?;
        let history = query_status(http, format!("{base}/history/{id}")).await?;
        let result = &history[&id];
        if result["status"]["status_str"] == "error" {
            let reason = result["status"]["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .find_map(|m| m[1]["exception_message"].as_str())
                .unwrap_or("任务中断");
            if remote { return Err(err(format!("Colab H3 图片生成失败：{reason}"))); }
            if let Some(guidance) = comfy_memory::host_buffer_guidance(base, reason).await {
                return Err(err(guidance));
            }
            return Err(err(format!("本机 H3 图片生成失败：{reason}")));
        }
        if result["status"]["completed"] == true {
            let images = result["outputs"]["9"]["images"]
                .as_array()
                .filter(|v| v.len() == 1)
                .ok_or_else(|| err("工作流未返回一张成品图"))?;
            let out = &images[0];
            let filename = out["filename"]
                .as_str()
                .filter(|n| n.ends_with(".png") && !n.contains(['/', '\\']))
                .ok_or_else(|| err("生成图片文件名无效"))?;
            if out["type"] != "output" {
                return Err(err("工作流未返回成品文件"));
            }
            let response = http
                .get(format!("{base}/view"))
                .query(&[
                    ("filename", filename),
                    ("type", "output"),
                    ("subfolder", out["subfolder"].as_str().unwrap_or("")),
                ])
                .send()
                .await
                .map_err(|e| err(e.to_string()))?
                .error_for_status()
                .map_err(|e| err(e.to_string()))?;
            let temp = tempfile::tempdir()?;
            let path = temp.path().join("h3-image.png");
            let mut file = tokio::fs::File::create(&path).await?;
            let mut response = response;
            let mut bytes = 0;
            while let Some(chunk) = response.chunk().await.map_err(|e| err(e.to_string()))? {
                bytes += chunk.len();
                if bytes > 256 * 1024 * 1024 {
                    return Err(err("生成图片超过 256 MiB"));
                }
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
            ticket.check_owner(auth)?;
            return Ok((vec![path], temp.keep()));
        }
        let queue = query_status(http, format!("{base}/queue")).await?;
        if ["queue_running", "queue_pending"].iter().any(|key| {
            queue[*key]
                .as_array()
                .is_some_and(|q| q.iter().any(|row| row[1] == id))
        }) {
            misses = 0;
        } else {
            misses += 1;
        }
        if misses >= 3 {
            return Err(err(if remote {
                "原 Colab 实例暂未找到这项图片任务，请核对原任务状态后再决定是否重新生成。"
            } else {
                "未找到原 H3 图片任务，请确认 ComfyUI 仍保留该任务记录"
            }));
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        routing::{get, post},
        Json, Router,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[tokio::test]
    async fn legacy_ticket_is_local_and_colab_recovery_never_uses_saved_port() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let id = uuid::Uuid::new_v4();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let mut ticket: Ticket = serde_json::from_value(json!({"endpoint":endpoint,"id":id,"owner":"test-user"})).unwrap();
        assert_eq!(ticket.compute_target, ComputeTarget::Local);
        assert_eq!(ticket.colab_runtime_id, None);
        ticket.compute_target = ComputeTarget::Colab;
        ticket.colab_runtime_id = Some("bb-colab-fixture-id".into());
        ticket.submission = Some(SubmissionPhase::Armed);
        ticket.owner = uuid::Uuid::new_v4().to_string();
        let auth = AuthClient::with_test_session(crate::cloud::CloudClient::new(crate::cloud::config::CloudConfig::default()).unwrap());
        auth.set_test_user(&ticket.owner);
        let state = ColabState::default();
        let encoded = ticket.encode().unwrap();
        for failure in [recover(&encoded, &auth, &state).await.err(), cancel(&encoded, &auth, &state).await.err()] {
            assert!(failure.unwrap().to_string().contains(colab_runtime::RUNTIME_RELEASED));
        }
        assert!(tokio::time::timeout(Duration::from_millis(100), listener.accept()).await.is_err());
    }

    #[test]
    fn colab_image_submission_can_be_armed_only_once() {
        let db = Arc::new(Database::open_in_memory().unwrap());
        db.migrate().unwrap();
        let mut ticket = Ticket::new(String::new(), "test-user".into());
        ticket.compute_target = ComputeTarget::Colab;
        ticket.colab_runtime_id = Some("bb-colab-fixture-id".into());
        ticket.submission = Some(SubmissionPhase::Planned);
        let encoded = ticket.encode().unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO task_queue(id,kind,payload,status,created_at,provider) VALUES ('fixture','generation',?1,'running',0,?2)",
            rusqlite::params![json!({"submit_id":encoded}).to_string(), KEY],
        ).unwrap();
        let auth = AuthClient::with_test_session(crate::cloud::CloudClient::new(crate::cloud::config::CloudConfig::default()).unwrap());
        let provider = Provider { ticket, auth, colab: ColabState::default(), colab_app: None, submission_job: Some((db.clone(), "fixture".into())) };
        provider.arm_submission().unwrap();
        assert!(provider.arm_submission().is_err());
        let armed: String = db.conn.lock().unwrap().query_row("SELECT json_extract(payload,'$.submit_id') FROM task_queue WHERE id='fixture'", [], |row| row.get(0)).unwrap();
        let armed: Ticket = serde_json::from_str(&armed).unwrap();
        assert!(armed.submission == Some(SubmissionPhase::Armed));
        assert_eq!(armed.id, provider.ticket.id);
        assert_eq!(armed.colab_runtime_id, provider.ticket.colab_runtime_id);
    }

    #[test]
    fn official_graph_preserves_order_and_edit_defaults() {
        let text = graph("draw", &[], dimensions(None, None).unwrap(), 42, "test").unwrap();
        assert_eq!(text["5"]["inputs"]["width"], 2048);
        assert_eq!(text["7"]["inputs"]["steps"], 6);
        assert_eq!(text["7"]["inputs"]["cfg"], 1.0);
        assert_eq!(text["5"]["inputs"]["prompt"], "draw");
        assert!(text.get("10").is_none());
        let edit = graph(
            "把鸟改成白色",
            &["a.png".into(), "b.png".into()],
            dimensions(None, Some((300, 500))).unwrap(),
            42,
            "test",
        )
        .unwrap();
        assert_eq!(edit["5"]["inputs"]["images.image_1"], json!(["align", 0]));
        assert_eq!(edit["5"]["inputs"]["images.image_2"], json!(["load2", 0]));
        assert_eq!(edit["load2"]["inputs"]["image"], "b.png");
        assert_eq!(edit["5"]["inputs"]["prompt"], "把鸟改成白色");
        assert!(edit.as_object().unwrap().values().all(|node| node["class_type"] != "TextGenerateV2" && node["class_type"] != "JsonExtractString"));
        assert!(edit["5"]["inputs"]["height"].as_u64() > edit["5"]["inputs"]["width"].as_u64());
    }

    #[test]
    fn direct_prompt_binds_mentions_without_rewriting_the_edit_or_reordering_images() {
        let names = vec![Some("主持人.png".into()), Some("舞台.png".into())];
        assert_eq!(reference_prompt("保留@主持人.png特写，仅将背景换为@舞台.png，保持景深。", &names),
            "保留<Picture 1>特写，仅将背景换为<Picture 2>，保持景深。");
        assert_eq!(reference_prompt("Edit <Picture 1>. 背景参考@图片2，@图1保持特写。@image2 @图片10", &names),
            "Edit <Picture 1>. 背景参考<Picture 2>，<Picture 1>保持特写。<Picture 2> @图片10");
        assert_eq!(reference_prompt("@a.png @a.png.large", &[Some("a.png".into()), Some("a.png.large".into())]), "<Picture 1> <Picture 2>");
        assert_eq!(reference_prompt("画一只白鸟", &[]), "画一只白鸟");
    }

    #[tokio::test]
    async fn h3_cancel_waits_for_its_own_queue_exit_and_keeps_other_jobs() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ticket = Ticket::new(format!("http://{}", listener.local_addr().unwrap()), "test-user".into());
        let encoded = ticket.encode().unwrap(); let id = ticket.id.to_string();
        let polls = Arc::new(AtomicUsize::new(0)); let count = polls.clone();
        let server = Router::new()
            .route(&format!("/api/jobs/{id}/cancel"), post(|| async { Json(json!({"cancelled":true})) }))
            .route("/queue", get(move || { let (id, count) = (id.clone(), count.clone()); async move {
                let pending = if count.fetch_add(1, Ordering::SeqCst) < 2 { json!([[0,id]]) } else { json!([]) };
                Json(json!({"queue_running":[[1,"other-job"]],"queue_pending":pending}))
            }}));
        let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let auth = AuthClient::with_test_session(crate::cloud::CloudClient::new(crate::cloud::config::CloudConfig::default()).unwrap());
        cancel(&encoded, &auth, &ColabState::default()).await.unwrap();
        assert_eq!(polls.load(Ordering::SeqCst), 3);
        server.abort();
    }

    #[tokio::test]
    async fn local_provider_uploads_then_recovers_only_its_original_png() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("in.png");
        image::RgbImage::new(2, 3).save(&path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ticket = Ticket::new(
            format!("http://{}", listener.local_addr().unwrap()),
            "test-user".into(),
        );
        let encoded = ticket.encode().unwrap();
        let id = ticket.id.to_string();
        let expected = id.clone();
        let submissions = Arc::new(AtomicUsize::new(0));
        let count = submissions.clone();
        let server=Router::new().route("/upload/image",post(||async{Json(json!({"name":"bird.png","subfolder":"bowerbird"}))}))
            .route("/prompt",post(move|Json(body):Json<Value>|{let id=expected.clone();let count=count.clone();async move{
                assert_eq!(body["prompt_id"],id); assert_eq!(body["prompt"]["load1"]["inputs"]["image"],"bowerbird/bird.png");
                count.fetch_add(1,Ordering::SeqCst);Json(json!({"prompt_id":id}))
            }}))
            .route(&format!("/history/{id}"),get(move||{let id=id.clone();async move{
                Json(json!({(id):{"status":{"completed":true},"outputs":{"9":{"images":[{"type":"output","filename":"bb.png","subfolder":"Bowerbird"}]}}}}))
            }}))
            .route("/view",get(move||{let bytes=bytes.clone();async move{bytes}}));
        let task = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let auth = AuthClient::with_test_session(
            crate::cloud::CloudClient::new(crate::cloud::config::CloudConfig::default()).unwrap(),
        );
        let provider = Provider {
            ticket,
            auth: auth.clone(),
            colab: ColabState::default(),
            colab_app: None,
            submission_job: None,
        };
        let (tx, _rx) = mpsc::channel(8);
        let req = CodexRequest {
            instruction: "编辑".into(),
            reference_images: vec![path],
            context_prompts: vec![],
            ratio: None,
            job_id: None,
            generate_num: None,
            transparent_background: None,
        };
        let got = provider.generate_image(req, &tx, None).await.unwrap();
        assert_eq!(
            image::image_dimensions(&got.source_images[0]).unwrap(),
            (2, 3)
        );
        std::fs::remove_dir_all(got.temp_dir.unwrap()).unwrap();
        let (paths, dir) = recover(&encoded, &auth, &ColabState::default()).await.unwrap();
        assert_eq!(image::image_dimensions(&paths[0]).unwrap(), (2, 3));
        std::fs::remove_dir_all(dir).unwrap();
        auth.set_test_user("other");
        assert!(recover(&encoded, &auth, &ColabState::default()).await.is_err());
        assert_eq!(submissions.load(Ordering::SeqCst), 1);
        task.abort();
    }
}
