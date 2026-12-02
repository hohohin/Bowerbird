//! Colab public REST contracts. Provider bodies and bearer credentials stay native.

use std::{fmt, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use reqwest::{Method, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

const ORIGIN: &str = "https://colaboratory.googleapis.com";
const BODY_LIMIT: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ColabError {
    Disabled,
    NoAccount,
    AccountChanged,
    Busy,
    Configuration,
    Credentials,
    AuthenticationRequired,
    OAuthDenied,
    Cancelled,
    Timeout,
    Transport,
    InvalidResponse,
    FreeTier,
    UnknownTier,
    NoEligibleGpu,
    NoRuntimes,
    ResourceExhausted,
    OwnershipUnconfirmed,
    AllocationMismatch,
    ReleaseUnconfirmed,
    Http(u16),
    Rpc(u8),
}

pub(crate) type Result<T> = std::result::Result<T, ColabError>;

#[derive(Clone)]
pub(crate) struct Secret(String);

impl Secret {
    pub(crate) fn new(value: String) -> Result<Self> {
        if value.is_empty()
            || value.len() > 16_383
            || !value.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(ColabError::InvalidResponse);
        }
        Ok(Self(value))
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

pub(crate) fn http_client() -> Result<reqwest::Client> {
    // reqwest's default proxy discovery is intentional on both desktop platforms.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ColabError::Configuration)
}

pub(crate) fn transport(error: reqwest::Error) -> ColabError {
    if error.is_timeout() {
        ColabError::Timeout
    } else {
        ColabError::Transport
    }
}

pub(crate) async fn body(mut response: Response) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len().saturating_add(chunk.len()) > BODY_LIMIT {
            return Err(ColabError::InvalidResponse);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| ColabError::InvalidResponse)
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum Gpu {
    #[serde(rename = "G4")]
    G4,
    #[serde(rename = "A100")]
    A100,
    #[serde(rename = "L4")]
    L4,
    #[serde(rename = "T4")]
    T4,
}

pub(crate) const GPU_ORDER: [Gpu; 4] = [Gpu::G4, Gpu::A100, Gpu::L4, Gpu::T4];
pub(crate) const HIGH_VRAM_ORDER: [Gpu; 3] = [Gpu::G4, Gpu::A100, Gpu::L4];

impl Gpu {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::G4 => "G4",
            Self::A100 => "A100",
            Self::L4 => "L4",
            Self::T4 => "T4",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Tier {
    Free,
    Pro,
    ProPlus,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Spec {
    variant: String,
    accelerator: String,
    shape: String,
}

impl Spec {
    pub(crate) fn matches_gpu(&self, gpu: Gpu) -> bool {
        self.variant == "VARIANT_GPU" && self.accelerator == gpu.name()
    }

    pub(crate) fn for_gpu(gpu: Gpu, high_memory: bool) -> Self {
        Self {
            variant: "VARIANT_GPU".into(),
            accelerator: gpu.name().into(),
            shape: if high_memory {
                "SHAPE_HIGHMEM"
            } else {
                "SHAPE_STANDARD"
            }
            .into(),
        }
    }
}

pub(crate) fn tier_allows_gpu(tier: Tier, gpu: Gpu) -> bool {
    match tier {
        Tier::Free => gpu == Gpu::T4,
        Tier::Pro => matches!(gpu, Gpu::A100 | Gpu::L4 | Gpu::T4),
        Tier::ProPlus => true,
    }
}

fn eligible_spec(tier: Tier, specs: &[Spec], gpu: Gpu) -> Option<Spec> {
    if !tier_allows_gpu(tier, gpu) {
        return None;
    }
    let prefer_high_memory = gpu == Gpu::T4;
    [prefer_high_memory, !prefer_high_memory]
        .into_iter()
        .map(|high_memory| Spec::for_gpu(gpu, high_memory))
        .find(|spec| specs.contains(spec))
}

pub(crate) fn eligible_gpus(tier: Tier, specs: &[Spec]) -> Vec<Gpu> {
    GPU_ORDER
        .into_iter()
        .filter(|&gpu| eligible_spec(tier, specs, gpu).is_some())
        .collect()
}

pub(crate) fn no_candidate_error(tier: Tier, specs: &[Spec]) -> ColabError {
    if tier == Tier::Free && eligible_gpus(tier, specs).is_empty() {
        ColabError::FreeTier
    } else {
        ColabError::NoEligibleGpu
    }
}

pub(crate) fn validate_priority(priority: &[Gpu]) -> Result<()> {
    if priority.is_empty()
        || priority.len() > GPU_ORDER.len()
        || priority
            .iter()
            .enumerate()
            .any(|(index, gpu)| priority[..index].contains(gpu))
    {
        return Err(ColabError::Configuration);
    }
    Ok(())
}

pub(crate) fn candidates_for_priority(
    tier: Tier,
    specs: &[Spec],
    priority: &[Gpu],
) -> Result<Vec<(Gpu, Spec)>> {
    validate_priority(priority)?;
    let candidates = candidates_in_order(tier, specs, priority);
    if candidates.is_empty() {
        return Err(no_candidate_error(tier, specs));
    }
    Ok(candidates)
}

pub(crate) fn candidates(tier: Tier, specs: &[Spec], pinned: Option<Gpu>) -> Vec<(Gpu, Spec)> {
    let order = match &pinned {
        Some(gpu) => std::slice::from_ref(gpu),
        None => &HIGH_VRAM_ORDER,
    };
    candidates_in_order(tier, specs, order)
}

fn candidates_in_order(tier: Tier, specs: &[Spec], order: &[Gpu]) -> Vec<(Gpu, Spec)> {
    order
        .iter()
        .filter_map(|&gpu| eligible_spec(tier, specs, gpu).map(|spec| (gpu, spec)))
        .collect()
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Attempt {
    pub(crate) runtime_id: String,
    pub(crate) request_id: Uuid,
}

impl Attempt {
    pub(crate) fn new() -> Self {
        let request_id = Uuid::new_v4();
        Self {
            runtime_id: format!("bb-colab-{}", request_id.simple()),
            request_id,
        }
    }

    pub(crate) fn name(&self) -> String {
        format!("runtimes/{}", self.runtime_id)
    }
}

pub(crate) fn valid_runtime_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value.as_bytes()[0].is_ascii_lowercase()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct OperationName(String);

impl OperationName {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        let valid = value.len() <= 256
            && value.strip_prefix("operations/").is_some_and(|tail| {
                tail.split('/').all(|part| {
                    !part.is_empty()
                        && part
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                })
            });
        if !valid {
            return Err(ColabError::InvalidResponse);
        }
        Ok(Self(value.into()))
    }
}

#[derive(Clone)]
pub(crate) struct ConnectionInfo {
    pub(crate) url: Url,
    pub(crate) token: Secret,
    pub(crate) expires_at: DateTime<Utc>,
}

impl fmt::Debug for ConnectionInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectionInfo")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl ConnectionInfo {
    fn parse(value: &Value) -> Result<Self> {
        let parse_error = ColabError::InvalidResponse;
        let url = Url::parse(value["url"].as_str().ok_or(parse_error)?).map_err(|_| parse_error)?;
        let host = url.host_str().ok_or(parse_error)?;
        let trusted = [
            "colab.dev",
            "colab.research.google.com",
            "colab.googleusercontent.com",
        ]
        .iter()
        .any(|domain| {
            host == *domain
                || host
                    .strip_suffix(*domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        });
        if !trusted
            || url.scheme() != "https"
            || url.port_or_known_default() != Some(443)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(parse_error);
        }
        let expires_at =
            DateTime::parse_from_rfc3339(value["expireTime"].as_str().ok_or(parse_error)?)
                .map_err(|_| parse_error)?
                .with_timezone(&Utc);
        Ok(Self {
            url,
            token: Secret::new(value["token"].as_str().ok_or(parse_error)?.into())?,
            expires_at,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Runtime {
    pub(crate) name: String,
    pub(crate) spec: Option<Spec>,
    pub(crate) connection: Option<ConnectionInfo>,
}

impl Runtime {
    fn parse(value: &Value) -> Result<Self> {
        let name = value["name"]
            .as_str()
            .filter(|name| name.strip_prefix("runtimes/").is_some_and(valid_runtime_id))
            .ok_or(ColabError::InvalidResponse)?;
        Ok(Self {
            name: name.into(),
            spec: serde_json::from_value(value["runtimeSpec"].clone()).ok(),
            connection: ConnectionInfo::parse(&value["connectionInfo"]).ok(),
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RpcStatus {
    pub(crate) code: u8,
    pub(crate) no_runtimes: bool,
}

impl RpcStatus {
    fn parse(value: &Value) -> Result<Self> {
        let code = value["code"]
            .as_u64()
            .filter(|code| (1..=16).contains(code))
            .ok_or(ColabError::InvalidResponse)? as u8;
        let no_runtimes = code == 9
            && value["details"].as_array().is_some_and(|details| {
                details.iter().any(|detail| {
                    detail["@type"].as_str() == Some("type.googleapis.com/google.rpc.ErrorInfo")
                        && detail["reason"].as_str() == Some("NO_RUNTIMES")
                })
            });
        Ok(Self { code, no_runtimes })
    }
}

#[derive(Debug)]
pub(crate) enum OperationResult {
    Pending,
    Failed(RpcStatus),
    Allocated(Runtime),
}

#[derive(Debug)]
pub(crate) struct Operation {
    pub(crate) name: Option<OperationName>,
    pub(crate) result: OperationResult,
}

impl Operation {
    fn parse(value: Value, expected: Option<&OperationName>) -> Result<Self> {
        let name = value
            .get("name")
            .map(|field| OperationName::parse(field.as_str().ok_or(ColabError::InvalidResponse)?))
            .transpose()?;
        if expected.is_some_and(|expected| name.as_ref().is_some_and(|actual| actual != expected)) {
            return Err(ColabError::OwnershipUnconfirmed);
        }
        let name = name.or_else(|| expected.cloned());
        let result = match (
            value.get("done").and_then(Value::as_bool),
            value.get("response"),
            value.get("error"),
        ) {
            (Some(true), Some(runtime), None) => {
                OperationResult::Allocated(Runtime::parse(runtime)?)
            }
            (Some(true), None, Some(error)) => OperationResult::Failed(RpcStatus::parse(error)?),
            (None | Some(false), None, None) if name.is_some() => OperationResult::Pending,
            _ => return Err(ColabError::InvalidResponse),
        };
        Ok(Self { name, result })
    }
}

#[async_trait]
pub(crate) trait RuntimeApi: Send + Sync {
    async fn subscription(&self, access: &Secret) -> Result<Tier>;
    async fn specs(&self, access: &Secret) -> Result<Vec<Spec>>;
    async fn create(&self, access: &Secret, attempt: &Attempt, spec: &Spec) -> Result<Operation>;
    async fn operation(&self, access: &Secret, name: &OperationName) -> Result<Operation>;
    async fn runtime(&self, access: &Secret, attempt: &Attempt) -> Result<Option<Runtime>>;
    async fn delete(&self, access: &Secret, attempt: &Attempt) -> Result<()>;
}

pub(crate) struct ApiClient {
    http: reqwest::Client,
    quota_project: Option<String>,
}

impl ApiClient {
    pub(crate) fn new(http: reqwest::Client, quota_project: Option<String>) -> Result<Self> {
        if quota_project
            .as_deref()
            .is_some_and(|id| !valid_runtime_id(id))
        {
            return Err(ColabError::Configuration);
        }
        Ok(Self {
            http,
            quota_project,
        })
    }

    fn request(&self, method: Method, path: &str, access: &Secret) -> reqwest::RequestBuilder {
        let mut request = self
            .http
            .request(method, format!("{ORIGIN}/{path}"))
            .bearer_auth(access.expose());
        if let Some(project) = &self.quota_project {
            request = request.header("X-Goog-User-Project", project);
        }
        request
    }

    async fn read(&self, access: &Secret, path: &str) -> Result<Value> {
        body(expect_ok(
            self.request(Method::GET, path, access)
                .send()
                .await
                .map_err(transport)?,
        )?)
        .await
    }
}

fn expect_ok(response: Response) -> Result<Response> {
    if response.status().as_u16() == 200 {
        Ok(response)
    } else {
        Err(ColabError::Http(response.status().as_u16()))
    }
}

#[async_trait]
impl RuntimeApi for ApiClient {
    async fn subscription(&self, access: &Secret) -> Result<Tier> {
        match self.read(access, "v1beta/subscription").await?["tier"].as_str() {
            Some("SUBSCRIPTION_TIER_FREE") => Ok(Tier::Free),
            Some("SUBSCRIPTION_TIER_PRO") => Ok(Tier::Pro),
            Some("SUBSCRIPTION_TIER_PRO_PLUS") => Ok(Tier::ProPlus),
            _ => Err(ColabError::UnknownTier),
        }
    }

    async fn specs(&self, access: &Secret) -> Result<Vec<Spec>> {
        let response = self.read(access, "v1beta/runtimespecs").await?;
        let rows = match response.get("runtimeSpecs") {
            None if response.is_object() => return Ok(Vec::new()),
            Some(Value::Array(rows)) => rows,
            _ => return Err(ColabError::InvalidResponse),
        };
        Ok(rows
            .iter()
            .filter(|row| row["eligible"].as_bool() == Some(true))
            .filter_map(|row| serde_json::from_value(row["key"].clone()).ok())
            .collect())
    }

    async fn create(&self, access: &Secret, attempt: &Attempt, spec: &Spec) -> Result<Operation> {
        if !valid_runtime_id(&attempt.runtime_id) {
            return Err(ColabError::InvalidResponse);
        }
        let response = self
            .request(Method::POST, "v1beta/runtimes", access)
            .query(&[
                ("runtimeId", attempt.runtime_id.as_str()),
                ("requestId", &attempt.request_id.to_string()),
            ])
            .json(&json!({"runtimeSpec": spec}))
            .send()
            .await
            .map_err(transport)?;
        Operation::parse(body(expect_ok(response)?).await?, None)
    }

    async fn operation(&self, access: &Secret, name: &OperationName) -> Result<Operation> {
        Operation::parse(
            self.read(access, &format!("v1/{}", name.0)).await?,
            Some(name),
        )
    }

    async fn runtime(&self, access: &Secret, attempt: &Attempt) -> Result<Option<Runtime>> {
        if !valid_runtime_id(&attempt.runtime_id) {
            return Err(ColabError::InvalidResponse);
        }
        match self
            .read(access, &format!("v1beta/{}", attempt.name()))
            .await
        {
            Err(ColabError::Http(404)) => Ok(None),
            result => result.and_then(|body| Runtime::parse(&body)).map(Some),
        }
    }

    async fn delete(&self, access: &Secret, attempt: &Attempt) -> Result<()> {
        if !valid_runtime_id(&attempt.runtime_id) {
            return Err(ColabError::InvalidResponse);
        }
        let status = self
            .request(
                Method::DELETE,
                &format!("v1beta/{}", attempt.name()),
                access,
            )
            .send()
            .await
            .map_err(transport)?
            .status()
            .as_u16();
        match status {
            200 | 204 | 404 => Ok(()),
            _ => Err(ColabError::Http(status)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colab_only_trusted_operations_and_typed_error_info() {
        assert!(OperationName::parse("operations/abc_123/x-y").is_ok());
        for name in [
            "https://evil.test/operations/a",
            "operations/../a",
            "operations/a?token=x",
            "operations//a",
        ] {
            assert!(OperationName::parse(name).is_err());
        }
        let raw = json!({"done": true, "error": {"code": 9, "message": "private message", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "NO_RUNTIMES", "metadata": {"account": "private"}}
        ]}});
        let parsed = Operation::parse(raw, None).unwrap();
        assert!(matches!(
            parsed.result,
            OperationResult::Failed(RpcStatus {
                code: 9,
                no_runtimes: true
            })
        ));
        assert!(!format!("{parsed:?}").contains("private"));
        let raw = json!({"done": true, "error": {"code": 9, "message": "NO_RUNTIMES", "details": [{"reason": "NO_RUNTIMES"}]}});
        assert!(matches!(
            Operation::parse(raw, None).unwrap().result,
            OperationResult::Failed(RpcStatus {
                no_runtimes: false,
                ..
            })
        ));
    }

    #[test]
    fn colab_connection_never_serializes_or_debugs_token_and_checks_origin() {
        let connection = |url| json!({"url": url, "expireTime": "2027-01-01T00:00:00Z", "token": "mock-private-token"});
        let valid =
            ConnectionInfo::parse(&connection("https://runner.colab.dev/instance")).unwrap();
        assert!(!format!("{valid:?}").contains("mock-private-token"));
        assert!(!format!("{valid:?}").contains("runner.colab.dev"));
        for url in [
            "https://colab.dev.evil.test",
            "http://colab.dev",
            "https://u@colab.dev",
            "https://colab.dev/x?k=v",
        ] {
            assert!(ConnectionInfo::parse(&connection(url)).is_err());
        }
        for id in ["runtimes/bb-colab", "123-id", "bb-colab-", "BB-Colab"] {
            assert!(!valid_runtime_id(id));
        }
        assert!(valid_runtime_id(&Attempt::new().runtime_id));
    }

    #[test]
    fn colab_auto_candidates_only_use_eligible_high_vram_gpus() {
        let specs = [
            Spec::for_gpu(Gpu::G4, true),
            Spec::for_gpu(Gpu::L4, false),
            Spec::for_gpu(Gpu::T4, false),
        ];
        assert_eq!(
            candidates(Tier::ProPlus, &specs, None)
                .iter()
                .map(|item| item.0)
                .collect::<Vec<_>>(),
            [Gpu::G4, Gpu::L4]
        );
        assert_eq!(candidates(Tier::Pro, &specs, None)[0].0, Gpu::L4);
        assert!(candidates(Tier::Free, &specs, None).is_empty());
        assert!(candidates(Tier::ProPlus, &specs, Some(Gpu::A100)).is_empty());
    }

    #[test]
    fn colab_priority_filters_specs_and_tiers_with_per_gpu_memory_order() {
        let g4 = Spec::for_gpu(Gpu::G4, false);
        let a100 = Spec::for_gpu(Gpu::A100, false);
        let l4 = Spec::for_gpu(Gpu::L4, true);
        let t4 = Spec::for_gpu(Gpu::T4, false);
        let t4_high = Spec::for_gpu(Gpu::T4, true);
        let specs = [g4, Spec::for_gpu(Gpu::A100, true), a100.clone(), l4.clone(), t4.clone(), t4_high.clone()];
        assert_eq!(eligible_gpus(Tier::ProPlus, &specs), GPU_ORDER);
        assert_eq!(eligible_gpus(Tier::Pro, &specs), [Gpu::A100, Gpu::L4, Gpu::T4]);
        assert_eq!(eligible_gpus(Tier::Free, &specs), [Gpu::T4]);
        assert_eq!(
            candidates_for_priority(Tier::Pro, &specs, &[Gpu::L4, Gpu::G4, Gpu::T4, Gpu::A100]).unwrap(),
            [(Gpu::L4, l4), (Gpu::T4, t4_high.clone()), (Gpu::A100, a100)]
        );
        for spec in [t4, t4_high] {
            assert_eq!(
                candidates_for_priority(Tier::Free, std::slice::from_ref(&spec), &[Gpu::T4]).unwrap(),
                [(Gpu::T4, spec)]
            );
        }
        assert_eq!(candidates_for_priority(Tier::Free, &specs, &[Gpu::L4]), Err(ColabError::NoEligibleGpu));
        assert_eq!(candidates_for_priority(Tier::Pro, &specs[..2], &[Gpu::L4]), Err(ColabError::NoEligibleGpu));
        for priority in [&[][..], &[Gpu::G4, Gpu::G4][..]] {
            assert_eq!(candidates_for_priority(Tier::Free, &[], priority), Err(ColabError::Configuration));
        }
    }
}
