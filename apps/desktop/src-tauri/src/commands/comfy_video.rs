//! Fixed local H3 adapter. No Cloud generation, arbitrary graph execution or global interrupt.
use std::{collections::HashMap, fs, io::{Read, Write}, path::{Path, PathBuf}, sync::{Arc, LazyLock, Mutex, Weak}, time::Duration};
use tokio::sync::{Mutex as AsyncMutex, watch};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use rusqlite::OptionalExtension;
use tauri::{AppHandle, Emitter, Manager, State};
use crate::{cloud::{AuthClient, EntitlementService}, core::{ingest, library::Asset, paths::LibraryPaths}, db::Database, error::{AppError, AppResult}, media::audio};
use crate::core::library::{GenerationHistory, GenerationHistoryTurn};
use super::{colab_runtime::{self, ColabState, ComputeTarget, TaskAccess}, comfy_memory};
#[path = "comfy_progress.rs"]
mod comfy_progress;
#[path = "comfy_video_r2v.rs"]
mod r2v;

struct RequestIo {
    account: String,
    project: String,
    lock: AsyncMutex<()>,
    stop: watch::Sender<()>,
}
static REQUESTS: LazyLock<Mutex<HashMap<String, Weak<RequestIo>>>> = LazyLock::new(Default::default);

fn request_io(request: &str, account: &str, project: &str) -> AppResult<Arc<RequestIo>> {
    let mut requests = REQUESTS.lock().unwrap();
    requests.retain(|_, io| io.strong_count() > 0);
    if let Some(io) = requests.get(request).and_then(Weak::upgrade) {
        if io.account != account || io.project != project { return Err(error("任务归属不匹配")); }
        return Ok(io);
    }
    let io = Arc::new(RequestIo { account: account.into(), project: project.into(), lock: AsyncMutex::new(()), stop: watch::channel(()).0 });
    requests.insert(request.into(), Arc::downgrade(&io));
    Ok(io)
}
const WORKFLOW: &str = "10_H3_768p_Turbo8_Review_First";
const UNET: &str = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const REFERENCE_UNET: &str = "minimax_h3_ref2va_pruned_int8_convrot.safetensors";
const CLIP: &str = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const VAE: &str = "minimax_h3_video_vae_int8_convrot.safetensors";
const AUDIO: &str = "minimax_h3_audio_vae_fp32.safetensors";
const LORA: &str = "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors";
pub(super) fn model_names() -> [&'static str; 5] { [UNET, CLIP, VAE, AUDIO, LORA] }
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode { #[default] Frames, Reference, Text, R2v }
impl Mode {
    fn workflow(self) -> &'static str {
        match self { Self::Frames => WORKFLOW, Self::Reference => "13_H3_R2V_768p_Base20_Review_First", Self::Text => "12_H3_T2V_768p_Turbo8_Review_First", Self::R2v => "video_minimax_h3_r2v" }
    }
}
pub(super) fn model_names_for_mode(mode: Mode) -> &'static [&'static str] {
    match mode { Mode::Reference | Mode::R2v => &[REFERENCE_UNET, CLIP, VAE, AUDIO], _ => &[UNET, CLIP, VAE, AUDIO, LORA] }
}

fn error(message: impl Into<String>) -> AppError { AppError::Other(message.into()) }
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    endpoint: String, seconds: f64, ratio: String, resolution: f64,
    #[serde(default)]
    compute_target: ComputeTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    colab_runtime_id: Option<String>,
    #[serde(default)] mode: Mode,
    #[serde(default)] first_frame: String,
    last_frame: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    audio_asset_id: Option<String>,
    #[serde(flatten)]
    references: r2v::References,
    prompt: String,
}
#[derive(Deserialize, Serialize)]
struct Record {
    #[serde(default)]
    compute_target: ComputeTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    colab_runtime_id: Option<String>,
    #[serde(skip)]
    bridge_endpoint: Option<String>,
    #[serde(default)] installation: Option<PathBuf>, account: String, project: String, input: Input, prompt_id: Option<String>, submitted: bool, asset_id: Option<String>, failure: Option<String>, #[serde(default)] cancelled: bool, #[serde(default)] cancel_acknowledged: bool, #[serde(default)] elapsed_ms: Option<u64> }
impl Record {
    fn base(&self) -> AppResult<String> {
        match self.compute_target {
            ComputeTarget::Local => endpoint(&self.input.endpoint),
            ComputeTarget::Colab => endpoint(self.bridge_endpoint.as_deref()
                .ok_or_else(|| error("原 Colab 任务需要原实例的桥接，请打开环境设置核对。"))?),
        }
    }

    fn message(&self, local: &'static str, colab: &'static str) -> &'static str {
        if self.compute_target == ComputeTarget::Colab { colab } else { local }
    }
}

#[derive(Serialize)]
pub struct Status { #[serde(rename="originalService", skip_serializing_if="Option::is_none")] original_service: Option<(String, Mode, Option<PathBuf>)>, status: &'static str, message: String, asset: Option<Asset>, progress: Option<comfy_progress::Progress>, #[serde(rename = "elapsedMs")] elapsed_ms: Option<u64> }
fn status(state: &'static str, message: &str) -> Status { Status { original_service: None, status: state, message: message.into(), asset: None, progress: None, elapsed_ms: None } }

/// Old local videos predate generation_meta. Recover the frozen request by its
/// generated source identity and only expose it for the exact completed asset.
pub(super) fn generation_history(root: &Path, db: &Database, asset_id: &str) -> AppResult<Option<GenerationHistory>> {
    let Some(asset) = db.get_asset(asset_id)?.filter(|asset| asset.source.as_deref() == Some("comfy-h3")) else {
        return Ok(None);
    };
    let (Some(origin), Some(output)) = (asset.origin_path.as_deref(), asset.store_path) else {
        return Ok(None);
    };
    let directory = root.join("comfy-video");
    let Some(request) = Path::new(origin).file_stem().and_then(|stem| stem.to_str())
        .and_then(|stem| uuid::Uuid::parse_str(stem).ok()) else {
        return Ok(None);
    };
    if Path::new(origin) != directory.join(format!("{request}.mp4")) {
        return Ok(None);
    }
    let bytes = match fs::read(directory.join(format!("{request}.json"))) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let record: Record = serde_json::from_slice(&bytes)?;
    if record.asset_id.as_deref() != Some(asset_id) {
        return Ok(None);
    }
    let input = record.input;
    let references = [Some(input.first_frame.as_str()), input.last_frame.as_deref(), input.audio_asset_id.as_deref()].into_iter().flatten()
        .chain(input.references.ids().map(String::as_str)).filter(|id| !id.is_empty())
        .map(|id| db.get_prompted_asset(id))
        .collect::<AppResult<Vec<_>>>()?.into_iter().flatten().collect::<Vec<_>>();
    let turn = GenerationHistoryTurn {
        error: None,
        submit_id: None,
        project_id: Some(record.project),
        provider: Some("comfy-h3".into()),
        reference_node_ids: Vec::new(),
        prompt: input.prompt.clone(),
        media: "video".into(),
        video_options: None,
        ratio: Some(input.ratio.clone()),
        turn_key: Some(request.to_string()),
        applied_prompt: Some(input.prompt),
        prompt_raw: None,
        images: vec![output],
        references: references.iter().filter_map(|asset| asset.asset.store_path.clone()).collect(),
        references_resolved: None,
        ref_assets: references.clone(),
    };
    Ok(Some(GenerationHistory {
        session_id: None,
        media: "video".into(),
        video_options: None,
        ratio: Some(input.ratio),
        turns: vec![turn],
        references,
        dimension_assets: Vec::new(),
        provider: Some("comfy-h3".into()),
        visual_profile: None,
    }))
}

pub(crate) fn endpoint(value: &str) -> AppResult<String> {
    let url = reqwest::Url::parse(value).map_err(|_| error("请输入本机 ComfyUI 地址，例如 http://127.0.0.1:8000"))?;
    if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
        || !url.username().is_empty() || url.password().is_some() || url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(error("ComfyUI 仅支持本机 HTTP 地址（127.0.0.1、localhost 或 [::1]），不能包含路径或凭据"));
    }
    Ok(url.as_str().trim_end_matches('/').into())
}
pub(crate) fn client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(120)).build().map_err(|e| error(e.to_string()))
}
pub(crate) async fn json_response(request: reqwest::RequestBuilder) -> AppResult<Value> {
    let response = request.send().await.map_err(|e| error(format!("无法连接本机 ComfyUI：{e}")))?;
    parse_json_response(response).await
}
async fn parse_json_response(response: reqwest::Response) -> AppResult<Value> {
    let code = response.status();
    let body: Value = response.json().await.map_err(|e| if e.is_timeout() || e.is_body() { error("本机服务查询暂时中断") } else { error("ComfyUI 返回了无法识别的响应") })?;
    if !code.is_success() { return Err(error(format!("ComfyUI 请求失败（{code}）：{}", body.to_string().chars().take(1500).collect::<String>()))); }
    Ok(body)
}
fn validate_options(input: &Input) -> AppResult<()> {
    if !matches!(input.ratio.as_str(), "9:16" | "16:9" | "4:3" | "3:4" | "1:1" | "auto") { return Err(error("不支持的宽高比")); }
    if ![0.6,0.8,0.98,1.0].contains(&input.resolution)
        || !input.seconds.is_finite() || input.seconds.fract() != 0.0 || !(1.0..=15.0).contains(&input.seconds) {
        return Err(error("请选择当前模式支持的分辨率，时长需为 1–15 秒的整数"));
    }
    if input.mode == Mode::Text && input.ratio == "auto" { return Err(error("文生视频没有参考图，请指定视频比例")); }
    Ok(())
}
fn validate_input(input: &Input) -> AppResult<()> {
    validate_options(input)?;
    if input.prompt.trim().is_empty() || input.prompt.chars().count() > 16000 { return Err(error("请填写 1–16000 字提示词")); }
    if input.audio_asset_id.as_deref().is_some_and(|id| id.trim().is_empty()) { return Err(error("请选择有效的参考音频素材")); }
    input.references.validate(input.mode, !input.first_frame.is_empty() || input.last_frame.is_some() || input.audio_asset_id.is_some())?;
    match input.mode {
        Mode::Text if !input.first_frame.is_empty() || input.last_frame.is_some() => return Err(error("文生视频不接收图片，请移除图片或切换模式")),
        Mode::Reference if input.first_frame.is_empty() || input.last_frame.is_some() => return Err(error("单图模式需要一张参考图，不接收尾帧")),
        Mode::Frames if input.first_frame.is_empty() => return Err(error("请提供首帧图片")),
        _ => (),
    }
    Ok(())
}
fn dimensions(input: &Input, first_size: Option<(u32,u32)>) -> AppResult<(u32, u32, u32)> {
    validate_options(input)?;
    let (w, h) = match input.ratio.as_str() {
        "auto" => first_size.filter(|(w,h)| *w > 0 && *h > 0).ok_or_else(|| error("无法识别首帧尺寸，请重新选择图片或指定比例"))?,
        "9:16" => (9,16), "16:9" => (16,9), "4:3" => (4,3), "3:4" => (3,4), "1:1" => (1,1), _ => unreachable!(),
    };
    let (w,h) = (w as f64,h as f64);
    let scale = (input.resolution * 1024.0 * 1024.0 / (w*h)).sqrt();
    let (width,height) = (((w*scale/32.0).round()*32.0) as u32, ((h*scale/32.0).round()*32.0) as u32);
    if width == 0 || height == 0 { return Err(error("首帧比例过于极端，请指定视频比例")); }
    Ok((width, height, (((input.seconds*24.0-5.0)/17.0).ceil()*17.0+5.0).max(5.0) as u32))
}
fn graph(input: &Input, first: &str, last: Option<&str>, audio: Option<&str>, seed: u64, request: &str, first_size: Option<(u32,u32)>) -> AppResult<Value> {
    let (width,height,length) = dimensions(input, first_size)?;
    let mut graph = json!({
        "1":{"class_type":"UNETLoader","inputs":{"unet_name":UNET,"weight_dtype":"default"}},
        "2":{"class_type":"CLIPLoader","inputs":{"clip_name":CLIP,"type":"minimax","device":"default"}},
        "3":{"class_type":"VAELoader","inputs":{"vae_name":VAE}},
        "4":{"class_type":"VAELoader","inputs":{"vae_name":AUDIO}},
        "5":{"class_type":"LoadImage","inputs":{"image":first}},
        "7":{"class_type":"LoraLoaderModelOnly","inputs":{"model":["1",0],"lora_name":LORA,"strength_model":1.0}},
        "8":{"class_type":"MiniMaxH3SigmaShift","inputs":{"model":["7",0],"shift_video":6.0,"shift_audio":3.0}},
        "9":{"class_type":"MiniMaxH3ImageToVideo","inputs":{"clip":["2",0],"vae":["3",0],"first_frame":["5",0],"width":width,"height":height,"length":length,"prompt":input.prompt}},
        "10":{"class_type":"RandomNoise","inputs":{"noise_seed":seed}},
        "11":{"class_type":"BasicGuider","inputs":{"model":["8",0],"conditioning":["9",0]}},
        "12":{"class_type":"KSamplerSelect","inputs":{"sampler_name":"euler"}},
        "13":{"class_type":"BasicScheduler","inputs":{"model":["8",0],"scheduler":"simple","steps":8,"denoise":1.0}},
        "14":{"class_type":"SamplerCustomAdvanced","inputs":{"noise":["10",0],"guider":["11",0],"sampler":["12",0],"sigmas":["13",0],"latent_image":["9",1]}},
        "15":{"class_type":"VAEDecode","inputs":{"samples":["14",0],"vae":["3",0]}},
        "16":{"class_type":"VAEDecodeAudio","inputs":{"samples":["14",0],"vae":["4",0]}},
        "26":{"class_type":"CreateVideo","inputs":{"images":["15",0],"audio":["16",0],"fps":24.0,"bit_depth":8,"color_space":"sRGB","codec":"none"}},
        "27":{"class_type":"SaveVideo","inputs":{"video":["26",0],"filename_prefix":format!("video/Bowerbird/{request}"),"format":"mp4","format.codec":"auto"}}
    });
    match input.mode {
        Mode::Frames => if let Some(last) = last { graph["30"] = json!({"class_type":"LoadImage","inputs":{"image":last}}); graph["9"]["inputs"]["last_frame"] = json!(["30",0]); },
        Mode::Text => { graph.as_object_mut().unwrap().remove("5"); graph["9"]["inputs"].as_object_mut().unwrap().remove("first_frame"); },
        Mode::Reference | Mode::R2v => {
            graph["1"]["inputs"]["unet_name"] = json!(REFERENCE_UNET);
            graph.as_object_mut().unwrap().remove("7");
            graph["9"] = json!({"class_type":"MiniMaxH3ReferenceToVideo","inputs":{"clip":["2",0],"vae":["3",0],"audio_vae":["4",0],"ref_image_size":"match","width":width,"height":height,"length":length,"prompt":input.prompt}});
            graph["12"]["inputs"]["sampler_name"] = json!("res_multistep");
            graph["13"]["inputs"]["steps"] = json!(20);
            if input.mode == Mode::Reference {
                graph["8"]["inputs"]["model"] = json!(["1",0]);
                graph["8"]["inputs"]["shift_video"] = json!(12.0);
                graph["9"]["inputs"]["ref_images.ref_image_0"] = json!(["5",0]);
            } else {
                // Comfy-Org R2V's default Base20 path uses the unmodified Ref2VA model.
                for node in ["5", "8"] { graph.as_object_mut().unwrap().remove(node); }
                graph["11"]["inputs"]["model"] = json!(["1",0]);
                graph["13"]["inputs"]["model"] = json!(["1",0]);
            }
        },
    }
    if matches!(input.mode, Mode::Text | Mode::Reference) {
        graph["15"] = json!({"class_type":"VAEDecodeTiled","inputs":{"samples":["14",0],"vae":["3",0],"tile_size":256,"overlap":64,"temporal_size":64,"temporal_overlap":8}});
    }
    if let Some(audio) = audio {
        graph["31"] = json!({"class_type":"LoadAudio","inputs":{"audio":audio}});
        if input.mode == Mode::Reference {
            graph["9"]["inputs"]["ref_audios.ref_audio_0"] = json!(["31",0]);
        } else {
            graph["32"] = json!({"class_type":"MiniMaxH3AddGuide","inputs":{
                "positive":["9",0],"latent":["9",1],"audio_vae":["4",0],"audio":["31",0],"frame_idx":0
            }});
            graph["11"]["inputs"]["conditioning"] = json!(["32",0]);
        }
    }
    Ok(graph)
}
pub(super) async fn check_for_mode(http: &reqwest::Client, base: &str, mode: Mode) -> AppResult<()> {
    check_workflow(http, base, mode, false).await
}

async fn check_workflow(http: &reqwest::Client, base: &str, mode: Mode, has_audio: bool) -> AppResult<()> {
    let info = json_response(http.get(format!("{base}/object_info"))).await?;
    let sample = Input { compute_target: ComputeTarget::Local, colab_runtime_id: None, endpoint: base.into(), seconds:8.0, ratio:"9:16".into(), resolution:0.8, mode, first_frame:"".into(), last_frame:None, audio_asset_id:None, references:Default::default(), prompt:"".into() };
    if has_audio && (!info["LoadAudio"]["input"]["required"]["audio"].is_array() || match mode {
        Mode::Reference | Mode::R2v => info["MiniMaxH3ReferenceToVideo"]["input"]["optional"]["ref_audios"][0] != "COMFY_AUTOGROW_V3",
        Mode::Frames | Mode::Text => info["MiniMaxH3AddGuide"]["input"]["optional"]["audio"][0] != "AUDIO",
    }) {
        return Err(error("当前 ComfyUI 不支持 H3 参考音频，请选择兼容的本机环境"));
    }
    let mut sample_graph = graph(&sample,"",None,has_audio.then_some(""),0,"check",None)?;
    if mode == Mode::R2v {
        r2v::check_schema(&info)?;
        r2v::add_reference_nodes(&mut sample_graph, &r2v::References { images:vec![String::new()], videos:vec![String::new()], audios:vec![String::new()] });
    }
    for node in sample_graph.as_object().unwrap().values() {
        let class = node["class_type"].as_str().unwrap();
        if !info[class].is_object() { return Err(error("本机 ComfyUI 尚不支持此 H3 工作流，需要准备兼容版本")); }
    }
    let reference = matches!(mode, Mode::Reference | Mode::R2v);
    for (class,field,model,label) in [("UNETLoader","unet_name",if reference {REFERENCE_UNET} else {UNET},"视频主模型"),("CLIPLoader","clip_name",CLIP,"文本理解模型"),("VAELoader","vae_name",VAE,"画面解码模型"),("VAELoader","vae_name",AUDIO,"音频解码模型"),("LoraLoaderModelOnly","lora_name",LORA,"8 步加速模型")] {
        if reference && model == LORA { continue; }
        if !info[class]["input"]["required"][field][0].as_array().is_some_and(|list| list.iter().any(|v| v.as_str() == Some(model))) {
            return Err(error(format!("缺少{label}，请补充缺失模型，已有环境与模型直接复用")));
        }
    }
    Ok(())
}
pub(crate) async fn account(auth: &AuthClient, entitlement: &EntitlementService) -> AppResult<String> {
    let snapshot = entitlement.current_or_sync(auth).await;
    let login = auth.snapshot();
    check_access(&login, &snapshot)?;
    Ok(snapshot.user_id)
}
fn check_access(login: &crate::cloud::auth::AuthSnapshot, snapshot: &crate::cloud::entitlement::EntitlementSnapshot) -> AppResult<()> {
    if !login.logged_in || snapshot.user_id.is_empty() || login.user_id.as_deref() != Some(snapshot.user_id.as_str())
        || !(snapshot.is_test_account || matches!(snapshot.tier.as_str(), "pro" | "studio"))
        || !matches!(snapshot.offline_state, Some(crate::cloud::entitlement::OfflineState::Fresh | crate::cloud::entitlement::OfflineState::Grace)) {
        return Err(error("本地 H3 需要有效的 Pro／Studio 权益或测试账号资格"));
    }
    Ok(())
}
#[tauri::command]
pub async fn comfy_video_check(auth: State<'_, AuthClient>, entitlement: State<'_, EntitlementService>, endpoint: String, mode: Option<Mode>) -> AppResult<String> {
    account(&auth,&entitlement).await?;
    let mode = mode.unwrap_or_default();
    check_for_mode(&client()?, &self::endpoint(&endpoint)?,mode).await?;
    Ok(format!("已连接 · {} 所需节点与模型可用",mode.workflow()))
}
fn save(path: &Path, record: &Record) -> AppResult<()> {
    let temp = path.with_extension("tmp");
    fs::write(&temp, serde_json::to_vec_pretty(record)?)?;
    fs::rename(temp,path)?;
    Ok(())
}
async fn upload(http: &reqwest::Client, base: &str, db: &Database, id: &str, request: &str, role: &str) -> AppResult<(String,(u32,u32))> {
    let asset = db.get_asset(id)?.ok_or_else(|| error("输入图片不存在"))?;
    let path = asset.store_path.ok_or_else(|| error("输入图片没有本地文件"))?;
    upload_image_path(http, base, PathBuf::from(path), request, role).await
}

pub(crate) async fn upload_image_path(http: &reqwest::Client, base: &str, path: PathBuf, request: &str, role: &str) -> AppResult<(String,(u32,u32))> {
    // Decode and normalize to PNG: no arbitrary local files are forwarded to ComfyUI.
    let (bytes,size) = tokio::task::spawn_blocking(move || -> AppResult<(Vec<u8>,(u32,u32))> {
        let image = image::open(path)?;
        let mut bytes = std::io::Cursor::new(Vec::new());
        image.write_to(&mut bytes,image::ImageFormat::Png)?;
        Ok((bytes.into_inner(),(image.width(),image.height())))
    }).await.map_err(|e| error(e.to_string()))??;
    let part = reqwest::multipart::Part::bytes(bytes).file_name(format!("{request}-{role}.png")).mime_str("image/png").map_err(|e| error(e.to_string()))?;
    let name = upload_input(http, base, part, "图片").await?;
    Ok((name, size))
}

async fn upload_input(http: &reqwest::Client, base: &str, part: reqwest::multipart::Part, media: &str) -> AppResult<String> {
    let result = json_response(http.post(format!("{base}/upload/image")).multipart(reqwest::multipart::Form::new().part("image",part).text("type","input").text("overwrite","true").text("subfolder","bowerbird"))).await?;
    let name = result["name"].as_str().ok_or_else(|| error(format!("ComfyUI 未返回上传{media}名称")))?;
    let folder = result["subfolder"].as_str().unwrap_or("");
    Ok(if folder.is_empty() { name.into() } else { format!("{folder}/{name}") })
}

async fn upload_audio(http: &reqwest::Client, base: &str, db: &Database, id: &str, request: &str, role: &str, mode: Mode) -> AppResult<String> {
    let asset = db.get_asset(id)?.ok_or_else(|| error("参考音频素材不存在，请重新选择"))?;
    let ext = asset.ext.filter(|ext| audio::is_audio(ext)).ok_or_else(|| error("请选择 WAV、MP3、FLAC、M4A 或 OGG 音频素材"))?.to_ascii_lowercase();
    let path = db.resolve_asset_original(id)?;
    let (bytes, ext) = tokio::task::spawn_blocking(move || -> AppResult<_> {
        // Bound the in-memory multipart body. 64 MiB allows high-rate uncompressed stereo clips.
        const MAX_AUDIO_BYTES: u64 = 64 * 1024 * 1024;
        let mut bytes = Vec::new();
        fs::File::open(path)?.take(MAX_AUDIO_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_AUDIO_BYTES { return Err(error("参考音频超过 64 MB，请导出短片段后重新选择")); }
        // Decode the same bytes we send even if the user edits the connected original concurrently.
        let mut snapshot = tempfile::Builder::new().suffix(&format!(".{ext}")).tempfile()?;
        snapshot.write_all(&bytes)?;
        let wave = audio::decode(snapshot.path())?;
        if !wave.duration.is_finite() || wave.duration <= 0.0 || wave.duration > 15.0 {
            return Err(error("参考音频时长须大于 0 秒且不超过 15 秒，请裁剪后重新选择"));
        }
        if mode == Mode::Reference && wave.duration < 2.0 {
            return Err(error("单图模式的参考音频至少需要 2 秒，请重新选择"));
        }
        if !matches!(wave.channels, 1 | 2) {
            return Err(error("参考音频仅支持单声道或立体声，请转换后重新选择"));
        }
        Ok((bytes, ext))
    }).await.map_err(|e| error(e.to_string()))??;
    let part = reqwest::multipart::Part::bytes(bytes).file_name(format!("{request}-{role}.{ext}"));
    upload_input(http, base, part, "音频").await
}

async fn prepare_prompt(http: &reqwest::Client, db: &Database, record: &Record, request: &str) -> AppResult<Value> {
    validate_input(&record.input)?;
    let base = record.base()?;
    check_workflow(http, &base, record.input.mode, record.input.audio_asset_id.is_some()).await?;
    let seed = u64::from_le_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().unwrap()) & ((1_u64<<53)-1);
    if record.input.mode == Mode::R2v {
        let (uploaded, size) = r2v::upload_references(http, &base, db, &record.input.references, request).await?;
        let mut prompt = graph(&record.input, "", None, None, seed, request, Some(size))?;
        r2v::add_reference_nodes(&mut prompt, &uploaded);
        return Ok(prompt);
    }
    let audio = match record.input.audio_asset_id.as_deref() {
        Some(id) => Some(upload_audio(http, &base, db, id, request, "audio", record.input.mode).await?),
        None => None,
    };
    let (first,first_size) = if record.input.mode == Mode::Text { (String::new(),None) }
        else { let (name,size) = upload(http,&base,db,&record.input.first_frame,request,"first").await?; (name,Some(size)) };
    let last = match record.input.last_frame.as_deref() { Some(id) => Some(upload(http,&base,db,id,request,"last").await?.0), None => None };
    graph(&record.input,&first,last.as_deref(),audio.as_deref(),seed,request,first_size)
}

// /prompt has no idempotency guarantee: a durable submitted marker prevents retries.
async fn submit_prompt(http: &reqwest::Client, path: &Path, record: &mut Record, request: &str, prompt: Value, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<()> {
    if record.submitted { return Err(error("此任务可能已提交，请继续取回原任务。")); }
    let base = record.base()?;
    let weights = model_names_for_mode(record.input.mode)[0];
    owner()?;
    check_original_for_submit(&base, record)?;
    let mut cache = if record.compute_target == ComputeTarget::Local {
        Some(comfy_memory::before_submit(http, &base, weights).await)
    } else { None };
    owner()?;
    check_original_for_submit(&base, record)?;
    let mut payload = json!({"prompt":prompt,"client_id":request,"extra_data":{"bowerbird_request_id":request,"workflow":record.input.mode.workflow()}});
    if record.compute_target == ComputeTarget::Colab {
        // The pinned guest honors caller-supplied prompt IDs. Persist it before
        // POST so a lost response is recovered through the bridge's exact route.
        payload["prompt_id"] = request.into();
        record.prompt_id = Some(request.into());
    }
    record.submitted = true; save(path,record)?;
    if let Some(cache) = &mut cache { cache.submitted(weights); }
    let response = http.post(format!("{base}/prompt")).json(&payload)
        .timeout(Duration::from_secs(25)).send().await.map_err(|e| error(format!("提交结果未知：{e}")))?;
    let code = response.status();
    let response: Value = response.json().await.map_err(|_| error("提交结果未知，请继续查询原任务"))?;
    drop(cache);
    if !code.is_success() {
        let detail = response.to_string();
        let guidance = if record.compute_target == ComputeTarget::Local {
            comfy_memory::host_buffer_guidance(&base, &detail).await
        } else { None };
        let message = match guidance {
            Some(guidance) => guidance.into(),
            None => format!("ComfyUI 拒绝生成（{code}）：{}", detail.chars().take(1500).collect::<String>()),
        };
        record.failure = Some(message.clone()); save(path,record)?; return Err(error(message));
    }
    let prompt_id = response["prompt_id"].as_str().ok_or_else(|| error("ComfyUI 提交结果未知，请继续取回原任务"))?;
    if record.compute_target == ComputeTarget::Colab && prompt_id != request {
        return Err(error("Colab 未确认指定的任务编号，请继续查询原任务。"));
    }
    record.prompt_id = Some(prompt_id.into());
    save(path,record)
}
#[cfg(test)]
async fn start(http: &reqwest::Client, db: &Database, path: &Path, record: &mut Record, request: &str, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<()> {
    let prompt = prepare_prompt(http, db, record, request).await?;
    submit_prompt(http, path, record, request, prompt, owner).await
}
fn request_match(item: &Value, request: &str) -> bool { item[3]["bowerbird_request_id"].as_str() == Some(request) }
fn execution_elapsed(result: &Value, prompt_id: &str) -> Option<u64> {
    let messages = result["status"]["messages"].as_array()?;
    let timestamp = |event: &str| messages.iter().find(|m| m[0] == event && m[1]["prompt_id"].as_str() == Some(prompt_id))
        .and_then(|m| m[1]["timestamp"].as_u64());
    timestamp("execution_success")?.checked_sub(timestamp("execution_start")?)
}
fn original_service_available(base: &str, record: &Record) -> bool {
    match record.compute_target {
        ComputeTarget::Colab => record.bridge_endpoint.as_deref() == Some(base),
        ComputeTarget::Local => record.installation.as_deref()
            .is_none_or(|path| super::comfy_setup::running_original_service(base, path)),
    }
}
fn check_original_for_submit(base: &str, record: &Record) -> AppResult<()> {
    if original_service_available(base, record) { return Ok(()); }
    Err(error(record.message(
        "本机 ComfyUI 已停止或切换，尚未提交生成。请重新运行卡片。",
        "原 Colab 桥接已断开，尚未提交生成。请检查环境后重新运行卡片。",
    )))
}
async fn poll(http: &reqwest::Client, db: &Database, paths: &LibraryPaths, path: &Path, record: &mut Record, request: &str, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<Status> {
    owner()?;
    if let Some(id) = &record.asset_id { return Ok(Status { original_service: None, status:"done",message:"视频已生成".into(),asset:Some(db.get_asset(id)?.ok_or_else(|| error("生成的视频已被删除"))?),progress:None,elapsed_ms:record.elapsed_ms }); }
    if record.cancelled { return Ok(status("cancelled",record.message("本机生成已取消","Colab 生成已取消"))); }
    if let Some(message) = &record.failure { return Ok(status("failed",message)); }
    if !record.submitted { return Ok(status("failed","尚未提交到 ComfyUI，请停止后重新运行")); }
    let base = record.base()?;
    let remote = record.compute_target == ComputeTarget::Colab;
    if remote && record.prompt_id.is_none() {
        return Err(error("原 Colab 任务缺少冻结的任务编号，请检查原生成记录。"));
    }
    let query = |url: String| http.get(url).timeout(Duration::from_secs(30));
    let offline = || {
        if remote { return status("unknown", "Colab 桥接暂时断开，可继续查询原任务。"); }
        let mut result = status("offline", "本机视频服务已断开。");
        if super::comfy_setup::owned_video_port(&base) && record.installation.is_some() {
            result.original_service = Some((base.clone(), record.input.mode, record.installation.clone()));
        }
        result
    };
    if !original_service_available(&base, record) { return Ok(offline()); }
    let response = match query(format!("{base}/queue")).send().await {
        Ok(response) => response,
        Err(e) if e.is_connect() || !remote && super::comfy_setup::video_abort_detected(&base) => return Ok(offline()),
        Err(_) => return Err(error(record.message("本机服务查询暂时中断","Colab 服务查询暂时中断"))),
    };
    let queue = parse_json_response(response).await?;
    if !queue["queue_running"].is_array() || !queue["queue_pending"].is_array() {
        return Err(error("原视频服务返回了无法识别的队列，原任务记录已保留。"));
    }
    let response = match query(match &record.prompt_id { Some(id) => format!("{base}/history/{id}"), None => format!("{base}/history?max_items=500") }).send().await {
        Ok(response) => response,
        Err(e) if e.is_connect() || !remote && super::comfy_setup::video_abort_detected(&base) => return Ok(offline()),
        Err(_) => return Err(error(record.message("本机服务查询暂时中断","Colab 服务查询暂时中断"))),
    };
    let history = parse_json_response(response).await?;
    if record.prompt_id.is_none() {
        record.prompt_id = queue["queue_running"].as_array().into_iter().flatten().chain(queue["queue_pending"].as_array().into_iter().flatten())
            .find(|item| request_match(item,request)).and_then(|item| item[1].as_str()).map(str::to_owned)
            .or_else(|| history.as_object().and_then(|items| items.iter().find(|(_,item)| request_match(&item["prompt"],request)).map(|(id,_)| id.clone())));
        save(path,record)?;
    }
    let Some(id) = &record.prompt_id else {
        return recover_saved_output(http, db, paths, path, record, request, owner).await;
    };
    let result = &history[id];
    if result["status"]["status_str"] == "error" {
        let mut message = result["status"]["messages"].as_array().and_then(|messages| messages.iter().find(|m| m[0] == "execution_error" || m[0] == "execution_interrupted"))
            .map(|m| format!("ComfyUI 生成失败：{}",m[1]["exception_message"].as_str().unwrap_or("任务被中断"))).unwrap_or_else(|| "ComfyUI 生成失败".into());
        let diagnostic = message.to_ascii_lowercase();
        let guidance = if remote { None } else { comfy_memory::host_buffer_guidance(&base, &message).await };
        if let Some(guidance) = guidance {
            message = guidance.into();
        } else if diagnostic.contains("cuda out of memory") || diagnostic.contains("cuda_error_out_of_memory") {
            let hint = record.message("本机视频生成时显存不足。请关闭占用显存的应用，或降低视频分辨率后重新生成。", "Colab 生成时显存不足，请降低分辨率后重新生成。");
            message = format!("{hint}{message}");
        }
        record.failure = Some(message.clone()); save(path,record)?; return Ok(status("failed",&message));
    }
    if result["status"]["completed"] != true {
        if queue["queue_running"].as_array().is_some_and(|items| items.iter().any(|item| item[1].as_str() == Some(id))) { return Ok(status("running",record.message("本机正在生成视频","Colab 正在生成视频"))); }
        if queue["queue_pending"].as_array().is_some_and(|items| items.iter().any(|item| item[1].as_str() == Some(id))) { return Ok(status("queued",record.message("已加入本机队列","已加入 Colab 队列"))); }
        let recovered = recover_saved_output(http, db, paths, path, record, request, owner).await?;
        if recovered.status == "unknown" && record.cancel_acknowledged {
            owner()?;
            record.cancelled = true;
            save(path, record)?;
            return Ok(status("cancelled",record.message("本机生成已中断","Colab 生成已中断")));
        }
        return Ok(recovered);
    }
    record.elapsed_ms = execution_elapsed(result,id);
    let outputs = result["outputs"]["27"]["images"].as_array().filter(|v| v.len()==1).ok_or_else(|| error("基准工作流未返回唯一视频"))?;
    let output = &outputs[0];
    let filename = output["filename"].as_str().filter(|v| v.ends_with(".mp4") && !v.contains(['/', '\\'])).ok_or_else(|| error("ComfyUI 视频文件名无效"))?;
    if output["type"] != "output" { return Err(error("ComfyUI 未返回输出文件")); }
    let response = http.get(format!("{base}/view")).query(&[("filename",filename),("subfolder",output["subfolder"].as_str().unwrap_or("")),("type","output")]).send().await.map_err(|e| error(e.to_string()))?.error_for_status().map_err(|e| error(e.to_string()))?;
    import_video(response, db, paths, path, record, owner).await
}

async fn recover_saved_output(http: &reqwest::Client, db: &Database, paths: &LibraryPaths, path: &Path, record: &mut Record, request: &str, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<Status> {
    let unknown = status("unknown","原任务暂不可见，可以继续查询原任务。");
    if uuid::Uuid::parse_str(request).is_err() { return Ok(unknown); }
    // SaveVideo writes one file for this unique prefix. ComfyUI history may be empty after restart.
    let base = record.base()?;
    let filename = format!("{request}_00001_.mp4");
    let response = http.get(format!("{base}/view"))
        .query(&[("filename", filename.as_str()), ("subfolder", "video/Bowerbird"), ("type", "output")])
        .send().await.map_err(|e| error(e.to_string()))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Ok(unknown); }
    import_video(response.error_for_status().map_err(|e| error(e.to_string()))?, db, paths, path, record, owner).await
}

async fn import_video(mut response: reqwest::Response, db: &Database, paths: &LibraryPaths, path: &Path, record: &mut Record, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<Status> {
    let video = path.with_extension("mp4");
    let mut file = fs::File::create(&video)?;
    let mut size = 0_u64;
    while let Some(chunk) = response.chunk().await.map_err(|e| error(e.to_string()))? {
        size += chunk.len() as u64;
        if size > 2*1024*1024*1024 { return Err(error("生成视频超过 2 GB")); }
        std::io::Write::write_all(&mut file,&chunk)?;
    }
    drop(file);
    owner()?;
    // Recover an import committed before the job-file update (e.g. app closed at that boundary).
    let previous: Option<String> = db.conn.lock().unwrap().query_row(
        "SELECT id FROM assets WHERE origin_path=?1 AND source='comfy-h3' LIMIT 1",
        [video.to_string_lossy().as_ref()], |row| row.get(0)).optional()?;
    let asset = if let Some(id) = previous { db.get_asset(&id)?.ok_or_else(|| error("已导入视频不存在"))? } else {
        let destination = paths.for_project(db,Some(&record.project))?;
        ingest::ingest_generated(&destination,db,&video,None,"comfy-h3")?
    };
    db.add_assets_to_project(&record.project,&[asset.id.clone()])?;
    record.asset_id = Some(asset.id.clone()); save(path,record)?;
    let _ = fs::remove_file(video);
    Ok(Status { original_service: None, status:"done",message:"视频已生成".into(),asset:db.get_asset(&asset.id)?,progress:None,elapsed_ms:record.elapsed_ms })
}

async fn cancel(http: &reqwest::Client, path: &Path, record: &mut Record, request: &str, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<Status> {
    let timeout = record.message("等待本机确认停止超时。可重试停止或继续查询原任务。", "等待 Colab 确认停止超时。可重试停止或继续查询原任务。");
    tokio::time::timeout(Duration::from_secs(12), confirm_cancel(http, path, record, request, owner))
        .await.map_err(|_| error(timeout))?
}
async fn confirm_cancel(http: &reqwest::Client, path: &Path, record: &mut Record, request: &str, owner: &(dyn Fn() -> AppResult<()> + Sync)) -> AppResult<Status> {
    owner()?;
    if record.asset_id.is_some() { return Ok(status("done","视频已完成，可取回已有结果")); }
    if record.cancelled { return Ok(status("cancelled",record.message("本机生成已取消","Colab 生成已取消"))); }
    if !record.submitted {
        record.cancelled = true; save(path,record)?;
        return Ok(status("cancelled","已取消，未提交生成"));
    }
    let base = record.base()?;
    if record.compute_target == ComputeTarget::Colab && record.prompt_id.is_none() {
        return Err(error("原 Colab 任务缺少冻结的任务编号，暂时无法确认停止。"));
    }
    let mut acknowledged_this_attempt = false;
    loop {
        owner()?;
        if !original_service_available(&base, record) {
            return Err(error("请先恢复原 ComfyUI 实例，再尝试停止原任务。"));
        }
        let queue = json_response(http.get(format!("{base}/queue")).timeout(Duration::from_secs(5))).await?;
        if !queue["queue_running"].is_array() || !queue["queue_pending"].is_array() {
            return Err(error("本机视频队列响应无效，尚未确认停止"));
        }
        let history = json_response(http.get(match &record.prompt_id {
            Some(id) => format!("{base}/history/{id}"), None => format!("{base}/history?max_items=500"),
        }).timeout(Duration::from_secs(5))).await?;
        let queued = queue["queue_running"].as_array().into_iter().flatten().chain(queue["queue_pending"].as_array().into_iter().flatten());
        if record.prompt_id.is_none() {
            record.prompt_id = queued.clone().find(|item| request_match(item,request)).and_then(|item| item[1].as_str()).map(str::to_owned)
                .or_else(|| history.as_object().and_then(|items| items.iter().find(|(_,item)| request_match(&item["prompt"],request)).map(|(id,_)| id.clone())));
            save(path,record)?;
        }
        let Some(id) = record.prompt_id.as_deref() else {
            // The POST may have reached ComfyUI before its response was lost.
            tokio::time::sleep(Duration::from_millis(500)).await;
            continue;
        };
        let result = &history[id];
        if result["status"]["completed"] == true && result["status"]["status_str"] == "success" {
            return Ok(status("done","视频已先于停止请求完成，可取回已有结果"));
        }
        if !queued.clone().any(|item| item[1].as_str() == Some(id)) {
            if record.cancel_acknowledged || result["status"]["status_str"] == "error" {
                record.cancelled = true; save(path,record)?;
                return Ok(status("cancelled",record.message("本机生成已中断","Colab 生成已中断")));
            }
            return Err(error("原任务不在队列且没有完成记录，暂无法确认已停止；请稍后再次停止"));
        }
        if acknowledged_this_attempt {
            tokio::time::sleep(Duration::from_millis(500)).await;
            continue;
        }
        // ComfyUI's job API atomically checks the running prompt ID. Never use global /interrupt.
        let mut cancel_url = reqwest::Url::parse(&base).map_err(|_| error("服务地址无效"))?;
        cancel_url.path_segments_mut().map_err(|_| error("服务地址无效"))?.extend(["api","jobs",id,"cancel"]);
        let response = http.post(cancel_url).timeout(Duration::from_secs(5)).send().await.map_err(|e| error(format!("取消请求失败：{e}")))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(error("此 ComfyUI 版本不支持按任务安全中断，请更新 ComfyUI；当前任务尚未确认停止"));
        }
        let response = response.error_for_status().map_err(|e| error(format!("取消请求失败：{e}")))?
            .json::<Value>().await.map_err(|_| error("取消接口返回无效响应，尚未确认停止"))?;
        if response["cancelled"] == true {
            acknowledged_this_attempt = true;
            record.cancel_acknowledged = true;
            save(path, record)?;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn stopped_before_start(path: &Path, account: &str, project: &str, stopping: bool) -> AppResult<bool> {
    let marker = path.with_extension("stop-before-start");
    match fs::read(&marker) {
        Ok(data) => {
            let (saved_account, saved_project): (String, String) = serde_json::from_slice(&data)?;
            if saved_account != account || saved_project != project { return Err(error("任务归属不匹配")); }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if stopping {
                let temp = marker.with_extension("stop-tmp");
                fs::write(&temp, serde_json::to_vec(&(account, project))?)?;
                fs::rename(temp, marker)?;
            }
            Ok(stopping)
        }
        Err(e) => Err(e.into()),
    }
}

#[tauri::command]
pub async fn comfy_video(app: AppHandle, db: State<'_, Arc<Database>>, paths: State<'_, Arc<LibraryPaths>>, auth: State<'_, AuthClient>, entitlement: State<'_, EntitlementService>,
    action: String, project_id: String, request_id: String, input: Option<Input>) -> AppResult<Status> {
    let colab = app.state::<ColabState>();
    if action == "start" && input.as_ref().is_some_and(|input| input.compute_target == ComputeTarget::Colab) {
        colab.require_enabled(&auth, &entitlement).map_err(colab_runtime::task_error)?;
    }
    let account = account(&auth,&entitlement).await?;
    let request = uuid::Uuid::parse_str(&request_id).map_err(|_| error("任务身份无效"))?.to_string();
    if db.get_project(&project_id)?.is_none() { return Err(error("项目不存在")); }
    if !matches!(action.as_str(), "start" | "status" | "cancel") { return Err(error("未知的视频操作")); }
    let io = request_io(&request, &account, &project_id)?;
    let mut stop = io.stop.subscribe();
    let _guard = if action == "cancel" {
        io.stop.send_replace(());
        tokio::time::timeout(Duration::from_secs(7), io.lock.lock()).await
            .map_err(|_| error("本机视频仍在处理上一条请求。可稍后重试停止或继续查询原任务。"))?
    } else { io.lock.lock().await };
    let directory: PathBuf = paths.root.join("comfy-video"); fs::create_dir_all(&directory)?;
    let path = directory.join(format!("{request}.json"));
    let is_new = !path.exists();
    let mut bound = None;
    let mut record: Record = if !is_new { serde_json::from_slice(&fs::read(&path)?)? } else {
        if stopped_before_start(&path, &account, &project_id, action == "cancel")? {
            return Ok(status("cancelled","已取消，未提交生成"));
        }
        if action != "start" { return Ok(status("unknown","未找到本地提交记录；请核对本机队列，不会重新提交")); }
        let input = input.clone().ok_or_else(|| error("缺少视频参数"))?;
        let base = endpoint(&input.endpoint)?;
        validate_input(&input)?;
        let compute_target = input.compute_target;
        let (installation, colab_runtime_id) = match compute_target {
            ComputeTarget::Local => (super::comfy_setup::registered_installation(&base), None),
            ComputeTarget::Colab => {
                colab.require_enabled(&auth, &entitlement).map_err(colab_runtime::task_error)?;
                let task = colab.new_task(&account).map_err(colab_runtime::task_error)?;
                let id = task.0.attempt.runtime_id.clone();
                if input.colab_runtime_id.as_deref().is_some_and(|requested| requested != id) {
                    return Err(error("Colab 实例已切换，请重新确认环境后提交。"));
                }
                bound = Some(task);
                (None, Some(id))
            }
        };
        Record { compute_target, colab_runtime_id, bridge_endpoint: None, installation, account:account.clone(),project:project_id.clone(),input,prompt_id:None,submitted:false,asset_id:None,failure:None,cancelled:false,cancel_acknowledged:false,elapsed_ms:None }
    };
    if record.account != account || record.project != project_id || input.as_ref().is_some_and(|i| i != &record.input) { return Err(error("任务归属或参数不匹配")); }
    let owner = || { let login = auth.snapshot(); if login.logged_in && login.user_id.as_deref() == Some(account.as_str()) { Ok(()) } else { Err(error("账号已切换，请登录原账号后继续")) } };
    owner()?;
    let remote = record.compute_target == ComputeTarget::Colab;
    let terminal = record.asset_id.is_some() || record.cancelled || record.failure.is_some();
    let mut bridge_auth = None;
    if remote && !terminal && (is_new || record.submitted) {
        if !is_new {
            bound = match colab.original_task(&record.account, record.colab_runtime_id.as_deref()).await? {
                TaskAccess::Ready(access, activity) => Some((access, activity)),
                TaskAccess::Released => {
                    record.failure = Some(colab_runtime::RUNTIME_RELEASED.into());
                    save(&path, &record)?;
                    comfy_progress::stop(&request);
                    return Ok(status("failed", colab_runtime::RUNTIME_RELEASED));
                }
            };
        }
        owner()?;
    }
    let http = if let Some((access, _activity)) = &bound {
        record.bridge_endpoint = Some(endpoint(&access.endpoint)?);
        bridge_auth = Some(access.auth.clone());
        colab_runtime::bridge_client(access)?
    } else {
        // Terminal and never-submitted Colab records make no service requests.
        client()?
    };
    if action == "cancel" {
        if remote {
            if let Some(failure) = &record.failure { return Ok(status("failed", failure)); }
        }
        let result = cancel(&http,&path,&mut record,&request,&owner).await?;
        comfy_progress::stop(&request);
        return Ok(result);
    }
    let interrupted = || status("unknown", if remote { "已暂停 Colab 查询，等待确认原任务状态。" } else { "已暂停本机查询，等待确认原任务状态。" });
    if action == "start" && is_new {
        save(&path,&record)?;
        let prompt = tokio::select! {
            biased;
            _ = stop.changed() => return Ok(interrupted()),
            prompt = async {
                let base = record.base()?;
                check_original_for_submit(&base, &record)?;
                if remote {
                    check_for_mode(&http, &base, record.input.mode).await.map_err(|_| error("Colab 当前环境缺少此视频模式的节点或模型，请释放显卡后从该模式重新启动。"))?;
                }
                comfy_progress::watch(&request,&base, bridge_auth.clone()).await;
                prepare_prompt(&http,&db,&record,&request).await
            } => prompt?,
        };
        // Let a committed POST settle before starting queue cancellation. Its response has a deadline.
        if stop.has_changed().unwrap_or(true) { return Ok(interrupted()); }
        if remote {
            colab.require_enabled(&auth, &entitlement).map_err(colab_runtime::task_error)?;
        }
        submit_prompt(&http,&path,&mut record,&request,prompt,&owner).await?;
    }
    let mut result = tokio::select! {
        biased;
        _ = stop.changed() => return Ok(interrupted()),
        result = async {
            if !terminal && (!remote || record.submitted) {
                let base = record.base()?;
                if original_service_available(&base, &record) {
                    comfy_progress::watch(&request,&base, bridge_auth.clone()).await;
                }
            }
            poll(&http,&db,&paths,&path,&mut record,&request,&owner).await
        } => result?,
    };
    if result.status == "running" { result.progress = comfy_progress::current(&request,record.prompt_id.as_deref()); }
    if matches!(result.status,"done"|"failed"|"cancelled") { comfy_progress::stop(&request); }
    if result.asset.is_some() { let _ = app.emit("library://assets-changed",()); }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_record_defaults_to_local_and_colab_never_uses_saved_endpoint() {
        let json = json!({
            "account":"owner", "project":"project", "submitted":true, "prompt_id":"saved-prompt",
            "input":{"endpoint":"http://127.0.0.1:18192","seconds":8,"ratio":"9:16","resolution":0.8,"prompt":"test"}
        });
        let mut record: Record = serde_json::from_value(json).unwrap();
        assert_eq!(record.input.compute_target, ComputeTarget::Local);
        assert_eq!(record.compute_target, ComputeTarget::Local);
        assert_eq!(record.base().unwrap(), "http://127.0.0.1:18192");
        record.compute_target = ComputeTarget::Colab;
        assert!(record.base().is_err());
        record.bridge_endpoint = Some("http://127.0.0.1:18290".into());
        assert_eq!(record.base().unwrap(), "http://127.0.0.1:18290");
        assert!(serde_json::to_value(&record).unwrap().get("bridge_endpoint").is_none());
    }

    #[tokio::test]
    async fn colab_video_post_once_then_query_the_frozen_prompt() {
        use axum::{http::HeaderMap, routing::{get, post}, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let temp = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::init(temp.path().to_owned()).unwrap();
        let db = Database::open_in_memory().unwrap();
        let saved = temp.path().join("record.json");
        let request = uuid::Uuid::new_v4().to_string();
        let attempt = super::super::colab_api::Attempt::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mut record: Record = serde_json::from_value(json!({
            "account":"owner", "project":"project", "submitted":false, "compute_target":"colab",
            "colab_runtime_id":attempt.runtime_id, "input":input(),
        })).unwrap();
        record.bridge_endpoint = Some(base.clone());
        let access = super::super::colab_bridge::BridgeAccess { endpoint: base.clone(), auth: "fixture".parse().unwrap(), attempt };
        let http = colab_runtime::bridge_client(&access).unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let posts = count.clone();
        let posted = request.clone();
        let queued = request.clone();
        let authorized = |headers: &HeaderMap| assert_eq!(headers[super::super::colab_bridge::AUTH_HEADER], "fixture");
        let router = Router::new()
            .route("/prompt", post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let (posts, posted) = (posts.clone(), posted.clone());
                async move {
                    authorized(&headers);
                    assert_eq!(body["prompt_id"], posted);
                    posts.fetch_add(1, Ordering::SeqCst);
                    "mock: response lost after POST"
                }
            }))
            .route("/queue", get(move |headers: HeaderMap| {
                let id = queued.clone();
                async move { authorized(&headers); Json(json!({"queue_running": [], "queue_pending": [[0,id]]})) }
            }))
            .route(&format!("/history/{request}"), get(move |headers: HeaderMap| async move {
                authorized(&headers);
                Json(json!({}))
            }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        assert!(submit_prompt(&http, &saved, &mut record, &request, json!({}), &|| Ok(())).await.is_err());
        let mut recovered: Record = serde_json::from_slice(&fs::read(&saved).unwrap()).unwrap();
        assert!(recovered.submitted && recovered.bridge_endpoint.is_none());
        assert_eq!(recovered.prompt_id.as_deref(), Some(request.as_str()));
        recovered.bridge_endpoint = Some(base);
        assert!(submit_prompt(&http, &saved, &mut recovered, &request, json!({}), &|| Ok(())).await.is_err());
        let state = poll(&http, &db, &paths, &saved, &mut recovered, &request, &|| Ok(())).await.unwrap();
        assert_eq!(state.status, "queued");
        assert!(state.original_service.is_none());
        assert_eq!(count.load(Ordering::SeqCst), 1);
        server.abort();
    }

    #[tokio::test]
    async fn cannot_query_or_stop_owned_run_until_original_installation_returns() {
        let temporary = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::init(temporary.path().to_owned()).unwrap();
        let db = Database::open_in_memory().unwrap();
        let request = uuid::Uuid::new_v4().to_string();
        let path = temporary.path().join("request.json");
        let base = "http://127.0.0.1:18192";
        let mut input = input();
        input.endpoint = base.into();
        let installation = temporary.path().join("the-original-installation");
        let mut record: Record = serde_json::from_value(json!({
            "account":"owner", "project":"project", "input":input, "submitted":true, "prompt_id":"saved-prompt"
        })).unwrap();
        assert!(original_service_available(base, &record), "legacy records still query their saved address");
        record.installation = Some(installation.clone());
        let http = client().unwrap();
        let result = poll(&http, &db, &paths, &path, &mut record, &request, &|| Ok(())).await.unwrap();
        assert_eq!(result.status, "offline");
        assert_eq!(result.original_service, Some((base.into(), Mode::Frames, Some(installation))));
        let error = confirm_cancel(&http, &path, &mut record, &request, &|| Ok(())).await.err().expect("original installation is not running");
        assert!(error.to_string().contains("原 ComfyUI 实例"));
        assert!(!record.cancelled && !path.exists());
        record.submitted = false;
        let error = submit_prompt(&http, &path, &mut record, &request, json!({}), &|| Ok(())).await.unwrap_err();
        assert!(error.to_string().contains("尚未提交生成"));
        assert!(!record.submitted && !path.exists());
    }

    #[tokio::test]
    async fn h3_stop_signal_is_scoped_to_one_request() {
        let first = request_io("stop-test-first", "owner", "project").unwrap();
        let other = request_io("stop-test-other", "owner", "project").unwrap();
        let _other_guard = other.lock.lock().await;
        let first_guard = first.lock.lock().await;
        let mut waiting = first.stop.subscribe();
        let other_waiting = other.stop.subscribe();
        assert!(request_io("stop-test-first", "other-account", "project").is_err());
        let same = request_io("stop-test-first", "owner", "project").unwrap();
        same.stop.send_replace(());
        waiting.changed().await.unwrap();
        drop(first_guard);
        assert!(same.lock.try_lock().is_ok());
        assert!(!other_waiting.has_changed().unwrap());
    }

    #[test]
    fn h3_stop_before_start_survives_a_late_start_and_checks_owner() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("job.json");
        assert!(!stopped_before_start(&path, "owner", "project", false).unwrap());
        assert!(stopped_before_start(&path, "owner", "project", true).unwrap());
        assert!(stopped_before_start(&path, "owner", "project", false).unwrap());
        assert!(stopped_before_start(&path, "other", "project", false).is_err());
        assert!(stopped_before_start(&path, "owner", "other-project", false).is_err());
    }
    #[test]
    fn completed_local_video_history_matches_exact_asset() {
        let workspace = tempfile::tempdir().unwrap();
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        let request = uuid::Uuid::new_v4();
        let directory = workspace.path().join("comfy-video");
        fs::create_dir(&directory).unwrap();
        let origin = directory.join(format!("{request}.mp4"));
        db.conn.lock().unwrap().execute(
            "INSERT INTO assets(id,name,source,origin_path,store_path,created_at) VALUES('clip','影片','comfy-h3',?1,'clip.mp4',1),('other','另一素材','comfy-h3',?1,'other.mp4',1),('first','首帧','external','first.png','first.png',1),('sound','参考音频','external','sound.wav','sound.wav',1)",
            [origin.to_str().unwrap()],
        ).unwrap();
        let mut record: Record = serde_json::from_value(json!({
            "account": "owner", "project": "original-project", "submitted": true, "asset_id": "clip",
            "input": {"endpoint": "http://localhost:8000", "seconds": 4, "ratio": "16:9",
                "resolution": 0.8, "firstFrame": "first", "prompt": "原始提示词"}
        })).unwrap();
        let path = directory.join(format!("{request}.json"));
        save(&path, &record).unwrap();
        let history = generation_history(workspace.path(), &db, "clip").unwrap().unwrap();
        let turn = &history.turns[0];
        assert_eq!(turn.turn_key.as_deref(), Some(request.to_string().as_str()));
        assert_eq!(turn.prompt, "原始提示词");
        assert_eq!(turn.references, ["first.png"]);
        assert_eq!(turn.images, ["clip.mp4"]);
        assert!(generation_history(workspace.path(), &db, "other").unwrap().is_none());

        record.input.audio_asset_id = Some("sound".into());
        save(&path, &record).unwrap();
        let history = generation_history(workspace.path(), &db, "clip").unwrap().unwrap();
        assert_eq!(history.turns[0].references, ["first.png", "sound.wav"]);
        assert_eq!(history.references[1].asset.id, "sound");
    }

    #[test]
    fn h3_access_allows_paid_or_test_accounts_with_valid_matching_entitlement() {
        use crate::cloud::{auth::AuthSnapshot, entitlement::{EntitlementSnapshot, OfflineState}};
        let now = chrono::Utc::now();
        let mut snapshot: EntitlementSnapshot = serde_json::from_value(json!({
            "user_id":"member", "tier":"pro", "balances":{"daily":0,"sub":0,"topup":0},
            "policy":crate::cloud::policy::FeaturePolicy::for_tier("pro"),
            "issued_at":now, "refresh_after":now, "grace_until":now,
            "entitlement_version":1, "signature_version":1, "signature":null
        })).unwrap();
        let mut login = AuthSnapshot { cloud_available:true, logged_in:true, user_id:Some("member".into()),
            email:None, display_name:None, avatar_url:None, access_expires_at:None, reason:None };
        for tier in ["free", "pro", "studio", "unknown"] {
            for is_test in [false, true] {
                for state in [Some(OfflineState::Fresh), Some(OfflineState::Grace), Some(OfflineState::Expired), Some(OfflineState::Invalid), None] {
                    snapshot.tier = tier.into(); snapshot.is_test_account = is_test; snapshot.offline_state = state.clone();
                    let expected = (is_test || matches!(tier, "pro" | "studio"))
                        && matches!(state, Some(OfflineState::Fresh | OfflineState::Grace));
                    assert_eq!(check_access(&login, &snapshot).is_ok(), expected, "{tier} test={is_test} state={state:?}");
                }
            }
        }
        snapshot.tier = "pro".into(); snapshot.is_test_account = false; snapshot.offline_state = Some(OfflineState::Fresh);
        login.user_id = Some("other".into()); assert!(check_access(&login, &snapshot).is_err());
        login.user_id = Some("member".into()); login.logged_in = false; assert!(check_access(&login, &snapshot).is_err());
        login.logged_in = true; login.user_id = None; assert!(check_access(&login, &snapshot).is_err());
        login.user_id = Some(String::new()); snapshot.user_id.clear(); assert!(check_access(&login, &snapshot).is_err());
    }
    #[test]
    fn h3_elapsed_uses_service_execution_timestamps() {
        let result=json!({"status":{"messages":[["execution_start",{"prompt_id":"own","timestamp":1000}],["execution_success",{"prompt_id":"own","timestamp":274960}]]}});
        assert_eq!(execution_elapsed(&result,"own"),Some(273960));
        assert_eq!(execution_elapsed(&result,"other"),None);
        assert_eq!(execution_elapsed(&json!({}),"own"),None);
        let mut reversed=result.clone();reversed["status"]["messages"][1][1]["timestamp"]=json!(999);
        assert_eq!(execution_elapsed(&reversed,"own"),None);
    }
    #[tokio::test]
    async fn h3_cancel_targets_only_own_job_and_confirms_queue_exit() {
        use axum::{Router, routing::{get, post}, Json, extract::State as AxumState};
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct Mock { mode: AtomicUsize, posts: AtomicUsize }
        let shared = Arc::new(Mock { mode: AtomicUsize::new(0), posts: AtomicUsize::new(0) });
        let app = Router::new()
            .route("/queue",get(|AxumState(s): AxumState<Arc<Mock>>| async move {
                let own = json!([0,"own",{},{"bowerbird_request_id":"request"},[]]);
                Json(match s.mode.load(Ordering::SeqCst) {
                    0 => json!({"queue_running":[[1,"other",{},{}]],"queue_pending":[own]}),
                    1 | 4 => json!({"queue_running":[own],"queue_pending":[[1,"other",{},{}]]}),
                    _ => json!({"queue_running":[[1,"other",{},{}]],"queue_pending":[]}),
                })
            }))
            .route("/history/own",get(|AxumState(s): AxumState<Arc<Mock>>| async move {
                Json(if s.mode.load(Ordering::SeqCst)==3 { json!({"own":{"status":{"completed":true,"status_str":"success"}}}) } else {json!({})})
            }))
            .route("/api/jobs/own/cancel",post(|AxumState(s): AxumState<Arc<Mock>>| async move {
                s.posts.fetch_add(1,Ordering::SeqCst);
                if s.mode.load(Ordering::SeqCst) != 4 { s.mode.store(2,Ordering::SeqCst); }
                Json(json!({"cancelled":true}))
            })).with_state(shared.clone());
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut i=input(); i.endpoint=format!("http://{}",listener.local_addr().unwrap());
        let server=tokio::spawn(async move {axum::serve(listener,app).await.unwrap()});
        let root=std::env::temp_dir().join(format!("h3-cancel-{}",uuid::Uuid::new_v4()));fs::create_dir_all(&root).unwrap();
        let path=root.join("record.json");let http=client().unwrap();
        let mut record=Record { compute_target: ComputeTarget::Local, colab_runtime_id: None, bridge_endpoint: None, installation: None, account:"tester".into(),project:"p".into(),input:i,prompt_id:Some("own".into()),submitted:true,asset_id:None,failure:None,cancelled:false,cancel_acknowledged:false,elapsed_ms:None };
        for mode in [0,1] {
            shared.mode.store(mode,Ordering::SeqCst);record.cancelled=false;record.cancel_acknowledged=false;
            assert_eq!(cancel(&http,&path,&mut record,"request",&|| Ok(())).await.unwrap().status,"cancelled");
            assert!(serde_json::from_slice::<Record>(&fs::read(&path).unwrap()).unwrap().cancelled);
        }
        assert_eq!(shared.posts.load(Ordering::SeqCst),2);
        record.cancelled=false;record.cancel_acknowledged=false;shared.mode.store(3,Ordering::SeqCst);
        assert_eq!(cancel(&http,&path,&mut record,"request",&|| Ok(())).await.unwrap().status,"done");
        assert!(!record.cancelled);assert_eq!(shared.posts.load(Ordering::SeqCst),2);
        shared.mode.store(2,Ordering::SeqCst);
        assert!(cancel(&http,&path,&mut record,"request",&|| Ok(())).await.is_err());
        assert!(!record.cancelled);
        assert!(cancel(&http,&path,&mut record,"request",&|| Err(error("account switched"))).await.is_err());
        shared.mode.store(4,Ordering::SeqCst);
        let wait = cancel(&http,&path,&mut record,"request",&|| Ok(())).await.err().expect("still running");
        assert!(wait.to_string().contains("超时"));
        let mut persisted: Record = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(persisted.cancel_acknowledged && !persisted.cancelled);
        assert_eq!(shared.posts.load(Ordering::SeqCst),3);
        shared.mode.store(2,Ordering::SeqCst);
        assert_eq!(cancel(&http,&path,&mut persisted,"request",&|| Ok(())).await.unwrap().status,"cancelled");
        assert_eq!(shared.posts.load(Ordering::SeqCst),3);
        server.abort(); let _=server.await; fs::remove_dir_all(root).unwrap();
    }
    fn input() -> Input { Input { compute_target: ComputeTarget::Local, colab_runtime_id: None, endpoint:"http://127.0.0.1:8188".into(), seconds:8.0, ratio:"9:16".into(), resolution:0.8, mode:Mode::Frames, first_frame:"first".into(), last_frame:None, audio_asset_id:None, references:Default::default(), prompt:"test prompt".into() } }
    fn mode_input(mode: &str) -> Input {
        let mut value = serde_json::to_value(input()).unwrap();
        value["mode"] = json!(mode); value["seconds"] = json!(5);
        if matches!(mode, "text" | "r2v") { value["firstFrame"] = json!(""); }
        serde_json::from_value(value).unwrap()
    }
    #[test]
    fn h3_mode_r2v_preserves_official_graph_and_independent_reference_order() {
        let mut i = mode_input("r2v");
        i.ratio = "auto".into();
        i.prompt = "Follow <Picture 1>, <Video 2>, <Audio 1>".into();
        assert!(validate_input(&i).is_err());
        i.references.images = (0..9).map(|n| format!("pic-{n}.png")).collect();
        i.references.videos = (0..3).map(|n| format!("vid-{n}.mp4")).collect();
        i.references.audios = (0..3).map(|n| format!("sound-{n}.wav")).collect();
        assert!(validate_input(&i).is_ok());
        let freeze = serde_json::to_value(&i).unwrap();
        assert_eq!(freeze["referenceVideos"][0], "vid-0.mp4");
        assert_eq!(serde_json::from_value::<Input>(freeze).unwrap(), i);
        let mut graph = graph(&i,"",None,None,42,"r2v",Some((9,16))).unwrap();
        r2v::add_reference_nodes(&mut graph,&i.references);
        assert_eq!(graph["1"]["inputs"]["unet_name"],REFERENCE_UNET);
        assert_eq!(graph["9"]["class_type"],"MiniMaxH3ReferenceToVideo");
        assert_eq!(graph["9"]["inputs"]["prompt"],i.prompt);
        assert_eq!(graph["9"]["inputs"]["length"],124);
        assert!(graph["9"]["inputs"]["width"].as_u64() < graph["9"]["inputs"]["height"].as_u64());
        assert_eq!(graph["9"]["inputs"]["ref_images.ref_image_8"],json!(["108",0]));
        assert_eq!(graph["9"]["inputs"]["ref_videos.ref_video_1"],json!(["113",0]));
        assert_eq!(graph["9"]["inputs"]["ref_video_audios.ref_video_audio_1"],json!(["113",1]));
        assert_eq!(graph["9"]["inputs"]["ref_audios.ref_audio_2"],json!(["122",0]));
        assert_eq!(graph["112"]["inputs"]["file"],"vid-1.mp4");
        assert_eq!(graph["113"]["inputs"]["video"],json!(["112",0]));
        assert_eq!(graph["122"]["inputs"]["audio"],"sound-2.wav");
        assert_eq!(graph["12"]["inputs"]["sampler_name"], "res_multistep");
        assert_eq!(graph["13"]["inputs"],json!({"model":["1",0],"scheduler":"simple","steps":20,"denoise":1.0}));
        assert!(graph.get("7").is_none() && graph.get("8").is_none());
        assert_eq!(graph["15"]["class_type"],"VAEDecode");
        assert_eq!(graph["26"]["inputs"]["fps"],24.0);
        i.references.images.push("too-many".into());
        assert!(validate_input(&i).is_err());
        i.references.images.pop();
        i.mode = Mode::Frames; i.first_frame = "first".into();
        assert!(validate_input(&i).is_err());
    }
    #[test]
    fn h3_mode_text_has_no_image_dependency_and_uses_turbo_tiled_decode() {
        let i = mode_input("text");
        let graph = graph(&i,"",None,None,42,"text",None).unwrap();
        assert!(graph.as_object().unwrap().values().all(|node| node["class_type"] != "LoadImage"));
        assert!(graph["9"]["inputs"].get("first_frame").is_none());
        assert_eq!(graph["9"]["inputs"]["length"],124);
        assert_eq!(graph["13"]["inputs"]["steps"],8);
        assert_eq!(graph["15"]["class_type"],"VAEDecodeTiled");
        assert_eq!(graph["15"]["inputs"]["tile_size"],256);
        assert_eq!(graph["15"]["inputs"]["overlap"],64);
        assert_eq!(graph["15"]["inputs"]["temporal_size"],64);
        assert_eq!(graph["15"]["inputs"]["temporal_overlap"],8);
    }
    #[test]
    fn h3_mode_reference_uses_independent_model_and_unanchored_image() {
        let mut i = mode_input("reference"); i.prompt = "Follow <Picture 1>".into();
        let graph = graph(&i,"reference.png",None,None,42,"reference",None).unwrap();
        assert_eq!(graph["1"]["inputs"]["unet_name"],"minimax_h3_ref2va_pruned_int8_convrot.safetensors");
        assert!(graph.get("7").is_none());
        assert_eq!(graph["9"]["class_type"],"MiniMaxH3ReferenceToVideo");
        assert_eq!(graph["9"]["inputs"]["ref_images.ref_image_0"],json!(["5",0]));
        assert_eq!(graph["9"]["inputs"]["audio_vae"],json!(["4",0]));
        assert_eq!(graph["9"]["inputs"]["ref_image_size"],"match");
        assert!(graph["9"]["inputs"].get("first_frame").is_none());
        assert!(graph["9"]["inputs"].get("last_frame").is_none());
        assert_eq!(graph["8"]["inputs"]["shift_video"],12.0);
        assert_eq!(graph["12"]["inputs"]["sampler_name"],"res_multistep");
        assert_eq!(graph["13"]["inputs"]["steps"],20);
        assert_eq!(graph["11"]["class_type"],"BasicGuider");
        assert_eq!(graph["15"]["class_type"],"VAEDecodeTiled");
    }
    #[test]
    fn h3_mode_new_workflows_match_768p_review_dimensions() {
        for mode in ["text", "reference"] {
            let mut i = mode_input(mode); i.resolution = 0.98;
            assert_eq!(dimensions(&i,None).unwrap(),(768,1344,124));
        }
    }
    #[test]
    fn h3_mode_legacy_and_unknown_mode_contract() {
        let mut value = serde_json::to_value(input()).unwrap(); value.as_object_mut().unwrap().remove("mode");
        let legacy: Input = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(legacy.audio_asset_id, None);
        let saved = serde_json::to_value(legacy).unwrap();
        assert_eq!(saved["mode"],"frames");
        assert!(saved.get("audioAssetId").is_none());
        value["mode"] = json!("unknown");
        assert!(serde_json::from_value::<Input>(value.clone()).is_err());
        value["mode"] = json!("text"); value.as_object_mut().unwrap().remove("firstFrame");
        assert!(serde_json::from_value::<Input>(value).is_ok());
    }
    #[test]
    fn h3_audio_graph_conditions_every_mode_without_changing_video_delivery() {
        for mode in ["frames", "reference", "text"] {
            let i = mode_input(mode);
            let last = (i.mode == Mode::Frames).then_some("last.png");
            let baseline = graph(&i, "first.png", last, None, 42, "r", None).unwrap();
            let prompt = graph(&i, "first.png", last, Some("bowerbird/ref.wav"), 42, "r", None).unwrap();
            assert_eq!(prompt["31"], json!({"class_type":"LoadAudio","inputs":{"audio":"bowerbird/ref.wav"}}));
            assert_eq!(prompt["27"], baseline["27"]);
            assert_eq!(prompt["26"], baseline["26"]);
            assert_eq!(prompt["14"], baseline["14"]);
            assert_eq!(prompt["1"], baseline["1"]);
            if i.mode == Mode::Reference {
                assert_eq!(prompt["9"]["inputs"]["ref_audios.ref_audio_0"], json!(["31",0]));
                assert_eq!(prompt["9"]["inputs"]["ref_images.ref_image_0"], json!(["5",0]));
                assert_eq!(prompt["9"]["inputs"]["audio_vae"], json!(["4",0]));
                assert!(prompt.get("32").is_none());
            } else {
                assert_eq!(prompt["9"], baseline["9"]);
                assert_eq!(prompt["32"], json!({"class_type":"MiniMaxH3AddGuide","inputs":{
                    "positive":["9",0],"latent":["9",1],"audio_vae":["4",0],"audio":["31",0],"frame_idx":0
                }}));
                assert_eq!(prompt["11"]["inputs"]["conditioning"], json!(["32",0]));
            }
        }
    }
    #[test]
    fn h3_mode_rejects_incompatible_bindings_before_submission() {
        let mut text = mode_input("text");
        assert!(validate_input(&text).is_ok());
        text.first_frame = "unexpected".into(); assert!(validate_input(&text).is_err());
        text.first_frame.clear(); text.last_frame = Some("unexpected".into()); assert!(validate_input(&text).is_err());
        text.last_frame = None; text.ratio = "auto".into(); assert!(validate_input(&text).is_err());
        let mut reference = mode_input("reference");
        assert!(validate_input(&reference).is_ok());
        reference.last_frame = Some("unexpected".into()); assert!(validate_input(&reference).is_err());
        reference.last_frame = None; reference.first_frame.clear(); assert!(validate_input(&reference).is_err());
        let mut frames = input(); frames.first_frame.clear(); assert!(validate_input(&frames).is_err());
        for mode in ["frames", "text", "reference"] {
            let mut i = mode_input(mode); i.prompt = " ".into(); assert!(validate_input(&i).is_err());
            i.prompt = "test".into(); i.seconds = 5.5; assert!(validate_input(&i).is_err());
        }
    }
    #[tokio::test]
    async fn h3_mode_submit_uploads_only_expected_inputs_and_recovers_original_mode() {
        use axum::{Router, routing::{get,post}, Json, extract::State as AxumState};
        use std::sync::{Mutex,atomic::{AtomicUsize,Ordering}};
        struct Mock { prompt: Mutex<Option<Value>>, uploads: AtomicUsize, posts: AtomicUsize }
        let root = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::init(root.path().to_owned()).unwrap();
        let db = Database::open_in_memory().unwrap(); db.migrate().unwrap();
        let image = root.path().join("reference.png"); image::RgbImage::new(32,64).save(&image).unwrap();
        let asset = ingest::ingest_generated(&paths,&db,&image,None,"test").unwrap();
        let wave = root.path().join("reference.wav");
        audio::tests::write_wav(&wave, 16000, false);
        let sound = ingest::ingest_generated(&paths, &db, &wave, None, "test").unwrap();
        let wav_bytes = fs::read(wave).unwrap();
        let short_wave = root.path().join("short.wav");
        audio::tests::write_wav(&short_wave, 8000, true);
        let short = ingest::ingest_generated(&paths, &db, &short_wave, None, "test").unwrap();
        let long_wave = root.path().join("long.wav");
        audio::tests::write_wav(&long_wave, 128000, false);
        let long = ingest::ingest_generated(&paths, &db, &long_wave, None, "test").unwrap();
        let http = client().unwrap();
        let no_service = "http://127.0.0.1:0";
        for (id, mode, expected) in [(&asset.id, Mode::Text, "请选择 WAV"), (&short.id, Mode::Reference, "至少需要 2 秒"), (&long.id, Mode::Frames, "不超过 15 秒")] {
            let error = upload_audio(&http, no_service, &db, id, "request", "audio", mode).await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
        for (mut i, has_audio) in [(mode_input("text"),false), (mode_input("reference"),false), (mode_input("text"),true), (mode_input("reference"),true), (input(),true)] {
            let shared = Arc::new(Mock { prompt:Mutex::new(None),uploads:AtomicUsize::new(0),posts:AtomicUsize::new(0) });
            let mode = i.mode;
            if mode != Mode::Text { i.first_frame = asset.id.clone(); }
            if has_audio { i.audio_asset_id = Some(sound.id.clone()); }
            let mut info = json!({});
            for node in graph(&i,"x",None,has_audio.then_some("x"),0,"r",None).unwrap().as_object().unwrap().values() { info[node["class_type"].as_str().unwrap()] = json!({"input":{"required":{}}}); }
            for (class,field,models) in [("UNETLoader","unet_name",vec![if mode == Mode::Reference {REFERENCE_UNET} else {UNET}]),("CLIPLoader","clip_name",vec![CLIP]),("VAELoader","vae_name",vec![VAE,AUDIO])] { info[class]["input"]["required"][field] = json!([models]); }
            if mode != Mode::Reference { info["LoraLoaderModelOnly"]["input"]["required"]["lora_name"] = json!([[LORA]]); }
            if has_audio {
                info["LoadAudio"]["input"]["required"]["audio"] = json!(["COMBO",{}]);
                if mode == Mode::Reference { info["MiniMaxH3ReferenceToVideo"]["input"]["optional"]["ref_audios"] = json!(["COMFY_AUTOGROW_V3",{}]); }
                else { info["MiniMaxH3AddGuide"]["input"]["optional"]["audio"] = json!(["AUDIO",{}]); }
            }
            let source_audio = wav_bytes.clone();
            let app = Router::new().route("/object_info",get(move || async move { Json(info) }))
                .route("/upload/image",post(move |AxumState(s): AxumState<Arc<Mock>>, body: axum::body::Bytes| async move {
                    let name = if body.windows(4).any(|w| w == b"RIFF") {
                        assert!(body.windows(source_audio.len()).any(|w| w == source_audio.as_slice()));
                        assert!(body.windows(17).any(|w| w == b"request-audio.wav"));
                        "request-audio.wav"
                    } else {
                        assert!(body.windows(8).any(|w| w == b"\x89PNG\r\n\x1a\n"));
                        "reference.png"
                    };
                    s.uploads.fetch_add(1,Ordering::SeqCst); Json(json!({"name":name,"subfolder":"bowerbird"}))
                }))
                .route("/prompt",post(|AxumState(s): AxumState<Arc<Mock>>, Json(body): Json<Value>| async move {
                    s.posts.fetch_add(1,Ordering::SeqCst); *s.prompt.lock().unwrap() = Some(body); Json(json!({"prompt_id":"original"}))
                }))
                .route("/queue",get(|AxumState(s): AxumState<Arc<Mock>>| async move {
                    let body = s.prompt.lock().unwrap().clone().unwrap(); Json(json!({"queue_running":[[0,"original",body["prompt"],body["extra_data"],[]]],"queue_pending":[]}))
                })).route("/history",get(|| async { Json(json!({})) })).with_state(shared.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            i.endpoint = format!("http://{}",listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener,app).await.unwrap() });
            let path = root.path().join(format!("{mode:?}-{has_audio}.json"));
            let mut record = Record { compute_target: ComputeTarget::Local, colab_runtime_id: None, bridge_endpoint: None, installation: None, account:"tester".into(),project:"p".into(),input:i,prompt_id:None,submitted:false,asset_id:None,failure:None,cancelled:false,cancel_acknowledged:false,elapsed_ms:None };
            start(&http,&db,&path,&mut record,"request",&|| Ok(())).await.unwrap();
            let expected_uploads = usize::from(mode != Mode::Text) + usize::from(has_audio);
            assert_eq!(shared.uploads.load(Ordering::SeqCst),expected_uploads);
            assert_eq!(shared.prompt.lock().unwrap().as_ref().unwrap()["extra_data"]["workflow"],mode.workflow());
            record.prompt_id = None; save(&path,&record).unwrap();
            let mut restored: Record = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(restored.input.mode,mode);
            assert_eq!(restored.input.audio_asset_id, has_audio.then_some(sound.id.clone()));
            assert_eq!(poll(&http,&db,&paths,&path,&mut restored,"request",&|| Ok(())).await.unwrap().status,"running");
            assert_eq!(restored.prompt_id.as_deref(),Some("original"));
            assert_eq!(shared.posts.load(Ordering::SeqCst),1);
            assert_eq!(shared.uploads.load(Ordering::SeqCst),expected_uploads);
            server.abort(); let _ = server.await;
        }
    }
    #[test]
    fn h3_graph_preserves_native_audio_branch_and_exact_parameters() {
        let mut i=input();
        for (ratio,resolution,expected) in [("9:16",0.6,(608,1056)),("9:16",0.8,(672,1216)),("9:16",1.0,(768,1376)),("16:9",1.0,(1376,768)),("4:3",0.6,(928,672)),("3:4",0.6,(672,928)),("1:1",1.0,(1024,1024))] {
            i.ratio=ratio.into();i.resolution=resolution;
            let (w,h,frames)=dimensions(&i,None).unwrap();assert_eq!((w,h),expected);assert_eq!(frames,192);
        }
        let graph=graph(&i,"first.png",Some("last.png"),None,42,"request",None).unwrap();
        assert_eq!(graph["9"]["inputs"]["last_frame"],json!(["30",0]));
        assert_eq!(graph["30"]["inputs"]["image"],"last.png");
        assert_eq!(graph["10"]["inputs"]["noise_seed"],42);
        assert_eq!(graph["26"]["inputs"]["audio"],json!(["16",0]));
        assert_eq!(graph["13"]["inputs"]["steps"],8);
        assert_eq!(graph["27"]["inputs"]["format.codec"],"auto");
        assert_eq!(graph.as_object().unwrap().values().filter(|v|v["class_type"]=="SaveVideo").count(),1);
        assert!(!graph.to_string().contains("Upscale"));
        let single=super::graph(&i,"first.png",None,None,42,"request",None).unwrap();
        assert!(single.get("30").is_none());assert!(single["9"]["inputs"].get("last_frame").is_none());
        i.seconds=11.0;assert_eq!(dimensions(&i,None).unwrap().2,277);
        for seconds in [0.0,16.0,f64::NAN] { i.seconds=seconds;assert!(dimensions(&i,None).is_err()); }
        i=input();i.ratio="5:7".into();assert!(dimensions(&i,None).is_err());
        i=input();i.resolution=0.98;assert_eq!(dimensions(&i,None).unwrap(), (768,1344,192));
    }
    #[test]
    fn h3_auto_ratio_uses_current_first_frame_and_keeps_resolution_budget() {
        let mut i=input();i.ratio="auto".into();
        for resolution in [0.6,0.8,1.0] {
            i.resolution=resolution;
            for (size,ratio) in [((600,800),"3:4"),((800,600),"4:3"),((900,900),"1:1"),((900,1600),"9:16")] {
                let mut fixed=i.clone();fixed.ratio=ratio.into();
                assert_eq!(dimensions(&i,Some(size)).unwrap(),dimensions(&fixed,None).unwrap());
                let graph=graph(&i,"first",Some("different-last"),None,1,"auto",Some(size)).unwrap();
                let (w,h,_)=dimensions(&fixed,None).unwrap();
                assert_eq!(graph["9"]["inputs"]["width"],w);
                assert_eq!(graph["9"]["inputs"]["height"],h);
            }
        }
        assert!(dimensions(&i,None).is_err());
        assert!(dimensions(&i,Some((0,800))).is_err());
        assert!(dimensions(&i,Some((1,u32::MAX))).is_err());
        i.resolution=1.0;
        assert_eq!(dimensions(&i,Some((1000,700))).unwrap(),(1216,864,192));
    }
    #[test]
    fn h3_endpoint_is_loopback_only_and_has_no_credentials_or_extra_routes() {
        for url in ["http://127.0.0.1:8188","http://localhost:8000/","http://[::1]:8188"] { assert!(endpoint(url).is_ok(),"{url}"); }
        for url in ["https://example.com","http://192.168.1.2:8188","http://127.0.0.1:8188/prompt","http://user:pass@localhost:8188","http://localhost:8188/?x=1","file:///tmp"] { assert!(endpoint(url).is_err(),"{url}"); }
    }
    #[tokio::test]
    #[ignore = "isolated loopback mock and synthetic FFmpeg fixture; never invokes ComfyUI"]
    async fn h3_mock_upload_submit_recover_download_and_idempotent_import() {
        use axum::{Router, routing::{get,post}, Json, extract::State as AxumState};
        use std::sync::{Mutex,atomic::{AtomicUsize,Ordering}};
        struct Mock { prompt: Mutex<Option<Value>>, uploads: AtomicUsize, posts: AtomicUsize, phase: AtomicUsize, video: Vec<u8> }
        let root=std::env::temp_dir().join(format!("bowerbird-h3-{}",uuid::Uuid::new_v4()));
        let paths=LibraryPaths::init(root.clone()).unwrap();
        let db=Database::open_in_memory().unwrap();db.migrate().unwrap();
        db.conn.lock().unwrap().execute("INSERT INTO projects(id,name,workspace_path,workspace_key,created_at) VALUES('p','p','p','p',1)",[]).unwrap();
        let source=root.join("frame.png");image::RgbImage::new(32,32).save(&source).unwrap();
        let frame=ingest::ingest_generated(&paths,&db,&source,None,"test").unwrap();
        let tail_source=root.join("tail.png");image::RgbImage::new(32,64).save(&tail_source).unwrap();
        let tail=ingest::ingest_generated(&paths,&db,&tail_source,None,"test").unwrap();
        let video=root.join("fixture.mp4");
        let output=crate::media::tools::command(crate::media::tools::resolve(crate::media::tools::Tool::Ffmpeg).unwrap())
            .args(["-y","-f","lavfi","-i","color=c=blue:s=64x96:r=24","-t","0.25","-pix_fmt","yuv420p"]).arg(&video).output().unwrap();
        assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
        let shared=Arc::new(Mock { prompt:Mutex::new(None),uploads:AtomicUsize::new(0),posts:AtomicUsize::new(0),phase:AtomicUsize::new(0),video:fs::read(video).unwrap() });
        let mut info=json!({});
        for node in graph(&input(),"x",None,None,0,"r",None).unwrap().as_object().unwrap().values() { info[node["class_type"].as_str().unwrap()]=json!({"input":{"required":{}}}); }
        for (class,field,models) in [("UNETLoader","unet_name",vec![UNET]),("CLIPLoader","clip_name",vec![CLIP]),("VAELoader","vae_name",vec![VAE,AUDIO]),("LoraLoaderModelOnly","lora_name",vec![LORA])] { info[class]["input"]["required"][field]=json!([models]); }
        async fn history(AxumState(s): AxumState<Arc<Mock>>) -> Json<Value> {
            let prompt=s.prompt.lock().unwrap().clone().unwrap();
            match s.phase.load(Ordering::SeqCst) {
                0 => Json(json!({})),
                1 => Json(json!({"mock-id":{"prompt":[0,"mock-id",prompt["prompt"],prompt["extra_data"],[]],"status":{"completed":true,"status_str":"success"},"outputs":{"27":{"images":[{"filename":"clip.mp4","subfolder":"video/Bowerbird","type":"output"}]}}}})),
                3 => Json(json!({})),
                _ => Json(json!({"mock-id":{"status":{"completed":false,"status_str":"error","messages":[["execution_error",{"exception_message":"mock GPU error"}]]}}}))
            }
        }
        let app=Router::new().route("/object_info",get(move || async move {Json(info)}))
            .route("/upload/image",post(|AxumState(s): AxumState<Arc<Mock>>, body: axum::body::Bytes| async move {
                assert!(body.windows(8).any(|w|w==b"\x89PNG\r\n\x1a\n"));
                let n=s.uploads.fetch_add(1,Ordering::SeqCst);Json(json!({"name":format!("{n}.png"),"subfolder":"bowerbird","type":"input"}))
            }))
            .route("/prompt",post(|AxumState(s): AxumState<Arc<Mock>>, Json(body): Json<Value>| async move {
                s.posts.fetch_add(1,Ordering::SeqCst);*s.prompt.lock().unwrap()=Some(body);Json(json!({"prompt_id":"mock-id"}))
            }))
            .route("/queue",get(|AxumState(s): AxumState<Arc<Mock>>| async move {
                let prompt=s.prompt.lock().unwrap().clone().unwrap();
                Json(if s.phase.load(Ordering::SeqCst)==0 {json!({"queue_running":[[0,"mock-id",prompt["prompt"],prompt["extra_data"],[]]],"queue_pending":[]})} else {json!({"queue_running":[],"queue_pending":[]})})
            })).route("/history",get(history)).route("/history/:id",get(history))
            .route("/view",get(|AxumState(s): AxumState<Arc<Mock>>, axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                if s.phase.load(Ordering::SeqCst) == 3 {
                    let prompt = s.prompt.lock().unwrap();
                    let request = prompt.as_ref().unwrap()["extra_data"]["bowerbird_request_id"].as_str().unwrap();
                    assert_eq!(query["filename"], format!("{request}_00001_.mp4"));
                    assert_eq!(query["subfolder"], "video/Bowerbird");
                }
                s.video.clone()
            })).with_state(shared.clone());
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base=format!("http://{}",listener.local_addr().unwrap());
        let server=tokio::spawn(async move {axum::serve(listener,app).await.unwrap()});
        let mut i=input();i.endpoint=base;i.first_frame=frame.id.clone();i.last_frame=Some(tail.id);i.ratio="auto".into();
        let request=uuid::Uuid::new_v4().to_string();let path=root.join(format!("{request}.json"));
        let mut record=Record {compute_target: ComputeTarget::Local, colab_runtime_id: None, bridge_endpoint: None, installation: None, account:"tester".into(),project:"p".into(),input:i,prompt_id:None,submitted:false,asset_id:None,failure:None,cancelled:false,cancel_acknowledged:false,elapsed_ms:None};
        save(&path,&record).unwrap();let http=client().unwrap();
        start(&http,&db,&path,&mut record,&request,&|| Ok(())).await.unwrap();
        assert_eq!(shared.uploads.load(Ordering::SeqCst),2);assert_eq!(shared.posts.load(Ordering::SeqCst),1);
        assert_eq!(shared.prompt.lock().unwrap().as_ref().unwrap()["prompt"]["9"]["inputs"]["width"],928);
        assert_eq!(shared.prompt.lock().unwrap().as_ref().unwrap()["prompt"]["9"]["inputs"]["height"],928);
        // Simulate losing the POST response; recovery discovers the original queue item.
        record.prompt_id=None;save(&path,&record).unwrap();
        assert_eq!(poll(&http,&db,&paths,&path,&mut record,&request,&|| Ok(())).await.unwrap().status,"running");
        assert_eq!(record.prompt_id.as_deref(),Some("mock-id"));
        shared.phase.store(1,Ordering::SeqCst);
        let done=poll(&http,&db,&paths,&path,&mut record,&request,&|| Ok(())).await.unwrap();
        let asset=done.asset.unwrap();assert_eq!(done.status,"done");assert_eq!(asset.ext.as_deref(),Some("mp4"));assert_eq!(asset.width,Some(64));
        // Simulate a crash after DB import but before the JSON checkpoint.
        record.asset_id=None;save(&path,&record).unwrap();
        let again=poll(&http,&db,&paths,&path,&mut record,&request,&|| Ok(())).await.unwrap();assert_eq!(again.asset.unwrap().id,asset.id);
        record.asset_id = None;
        shared.phase.store(3, Ordering::SeqCst);
        let after_restart = poll(&http, &db, &paths, &path, &mut record, &request, &|| Ok(())).await.unwrap();
        assert_eq!(after_restart.asset.unwrap().id, asset.id);
        assert_eq!(db.count_assets(None).unwrap(),3);assert_eq!(shared.posts.load(Ordering::SeqCst),1);
        record.asset_id=None;shared.phase.store(2,Ordering::SeqCst);
        let failed=poll(&http,&db,&paths,&path,&mut record,&request,&|| Ok(())).await.unwrap();assert_eq!(failed.status,"failed");assert!(failed.message.contains("mock GPU error"));
        let mut denied=Record {compute_target: ComputeTarget::Local, colab_runtime_id: None, bridge_endpoint: None, installation: None, account:"tester".into(),project:"p".into(),input:record.input.clone(),prompt_id:None,submitted:false,asset_id:None,failure:None,cancelled:false,cancel_acknowledged:false,elapsed_ms:None};
        let denied_path=root.join("denied.json");
        assert!(start(&http,&db,&denied_path,&mut denied,"denied",&|| Err(error("account switched"))).await.is_err());
        assert!(!denied.submitted);assert_eq!(shared.posts.load(Ordering::SeqCst),1);
        assert!(poll(&http,&db,&paths,&path,&mut record,&request,&|| Err(error("account switched"))).await.is_err());
        server.abort();let _=server.await;drop(db);fs::remove_dir_all(root).unwrap();
    }
}
