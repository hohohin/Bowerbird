//! Desktop PKCE and owner-bound Colab credentials.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    extract::{RawQuery, State},
    http::{HeaderMap, Method, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Url;
use sha2::{Digest, Sha256};
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch, Mutex as AsyncMutex},
    time::{timeout, Instant},
};
use uuid::Uuid;

use super::colab_api::{body, transport, ColabError, Result, Secret};

const CONSENT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const REVOKE: &str = "https://oauth2.googleapis.com/revoke";
const SCOPE: &str = "https://www.googleapis.com/auth/colaboratory";
const CALLBACK: &str = "/oauth/callback";
pub(crate) const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);
const SERVICE: &str = "com.bowerbird.desktop.colab";

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Account(String);

impl Account {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        let id = Uuid::parse_str(value).map_err(|_| ColabError::NoAccount)?;
        if id.is_nil() || id.to_string() != value {
            return Err(ColabError::NoAccount);
        }
        Ok(Self(value.into()))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

pub(crate) trait CredentialVault: Send + Sync {
    fn read(&self, owner: &Account) -> Result<Option<Secret>>;
    fn write(&self, owner: &Account, token: &Secret) -> Result<()>;
    fn remove(&self, owner: &Account) -> Result<()>;
}

pub(crate) struct SystemVault;

impl SystemVault {
    fn entry(owner: &Account) -> Result<keyring::Entry> {
        let user = owner.as_str();
        #[cfg(all(target_os = "macos", debug_assertions))]
        {
            let helper = crate::cloud::dev_keychain::ColabDevKeychain::for_user(user)
                .map_err(|_| ColabError::Credentials)?;
            Ok(keyring::Entry::new_with_credential(Box::new(helper)))
        }
        #[cfg(not(all(target_os = "macos", debug_assertions)))]
        keyring::Entry::new(SERVICE, user).map_err(|_| ColabError::Credentials)
    }
}

impl CredentialVault for SystemVault {
    fn read(&self, owner: &Account) -> Result<Option<Secret>> {
        match Self::entry(owner)?.get_password() {
            Ok(value) => Secret::new(value)
                .map(Some)
                .map_err(|_| ColabError::Credentials),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(ColabError::Credentials),
        }
    }

    fn write(&self, owner: &Account, token: &Secret) -> Result<()> {
        Self::entry(owner)?
            .set_password(token.expose())
            .map_err(|_| ColabError::Credentials)
    }

    fn remove(&self, owner: &Account) -> Result<()> {
        match Self::entry(owner)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(ColabError::Credentials),
        }
    }
}

pub(crate) struct OAuthTokens {
    access: Secret,
    refresh: Option<Secret>,
    lifetime: Duration,
}

#[async_trait]
pub(crate) trait TokenApi: Send + Sync {
    fn authorization_url(&self, redirect: &str, state: &str, challenge: &str) -> Url;
    async fn exchange(&self, redirect: &str, code: &Secret, verifier: &str) -> Result<OAuthTokens>;
    async fn refresh(&self, refresh: &Secret) -> Result<OAuthTokens>;
    async fn revoke(&self, refresh: &Secret) -> Result<()>;
}

pub(crate) struct GoogleOAuth {
    http: reqwest::Client,
    client_id: String,
    client_secret: Secret,
}

impl GoogleOAuth {
    pub(crate) fn new(
        http: reqwest::Client,
        client_id: String,
        client_secret: String,
    ) -> Result<Self> {
        if !client_id
            .strip_suffix(".apps.googleusercontent.com")
            .is_some_and(|prefix| {
                !prefix.is_empty()
                    && prefix.len() <= 192
                    && prefix
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
        {
            return Err(ColabError::Configuration);
        }
        let client_secret = Secret::new(client_secret).map_err(|_| ColabError::Configuration)?;
        Ok(Self {
            http,
            client_id,
            client_secret,
        })
    }

    async fn tokens(&self, fields: &[(&str, &str)]) -> Result<OAuthTokens> {
        let mut form = vec![
            ("client_id", self.client_id.as_str()),
            ("client_secret", self.client_secret.expose()),
        ];
        form.extend_from_slice(fields);
        let response = self
            .http
            .post(TOKEN)
            .form(&form)
            .send()
            .await
            .map_err(transport)?;
        if response.status().as_u16() != 200 {
            let status = response.status().as_u16();
            let response = body(response).await.ok();
            if response.as_ref().and_then(|value| value["error"].as_str()) == Some("invalid_grant")
            {
                return Err(ColabError::AuthenticationRequired);
            }
            return Err(ColabError::Http(status));
        }
        let value = body(response).await?;
        let access = Secret::new(
            value["access_token"]
                .as_str()
                .ok_or(ColabError::InvalidResponse)?
                .into(),
        )?;
        let refresh = value
            .get("refresh_token")
            .map(|token| Secret::new(token.as_str().ok_or(ColabError::InvalidResponse)?.into()))
            .transpose()?;
        let seconds = value["expires_in"]
            .as_u64()
            .filter(|seconds| (1..=86_400).contains(seconds))
            .ok_or(ColabError::InvalidResponse)?;
        if value.get("scope").is_some_and(|scopes| {
            scopes
                .as_str()
                .is_none_or(|scopes| !scopes.split_ascii_whitespace().any(|scope| scope == SCOPE))
        }) {
            return Err(ColabError::OAuthDenied);
        }
        Ok(OAuthTokens {
            access,
            refresh,
            lifetime: Duration::from_secs(seconds),
        })
    }
}

#[async_trait]
impl TokenApi for GoogleOAuth {
    fn authorization_url(&self, redirect: &str, state: &str, challenge: &str) -> Url {
        let mut url = Url::parse(CONSENT).expect("fixed consent origin");
        url.query_pairs_mut().extend_pairs([
            ("client_id", self.client_id.as_str()),
            ("redirect_uri", redirect),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("state", state),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("access_type", "offline"),
            ("prompt", "consent select_account"),
        ]);
        url
    }

    async fn exchange(&self, redirect: &str, code: &Secret, verifier: &str) -> Result<OAuthTokens> {
        self.tokens(&[
            ("grant_type", "authorization_code"),
            ("code", code.expose()),
            ("redirect_uri", redirect),
            ("code_verifier", verifier),
        ])
        .await
    }

    async fn refresh(&self, refresh: &Secret) -> Result<OAuthTokens> {
        self.tokens(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.expose()),
        ])
        .await
    }

    async fn revoke(&self, refresh: &Secret) -> Result<()> {
        let response = self
            .http
            .post(REVOKE)
            .form(&[("token", refresh.expose())])
            .send()
            .await
            .map_err(transport)?;
        if response.status().as_u16() == 200 {
            return Ok(());
        }
        let status = response.status().as_u16();
        if status == 400
            && body(response)
                .await
                .ok()
                .as_ref()
                .and_then(|value| value["error"].as_str())
                == Some("invalid_token")
        {
            return Ok(());
        }
        Err(ColabError::Http(status))
    }
}

pub(crate) fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn random_value() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

struct Callback {
    state: String,
    host: String,
    result: Mutex<Option<oneshot::Sender<Result<Secret>>>>,
}

fn parse_callback(raw: &str, state: &str) -> Option<Result<Secret>> {
    if raw.len() > 4096 {
        return None;
    }
    let parsed = Url::parse(&format!("http://127.0.0.1/?{raw}")).ok()?;
    let mut query_state = None;
    let mut code = None;
    let mut error = None;
    for (key, value) in parsed.query_pairs() {
        let slot = match key.as_ref() {
            "state" => &mut query_state,
            "code" => &mut code,
            "error" => &mut error,
            _ => continue,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if query_state.as_deref() != Some(state) {
        return None;
    }
    match (code, error) {
        (Some(code), None) => Some(Secret::new(code)),
        (None, Some(_)) => Some(Err(ColabError::OAuthDenied)),
        _ => None,
    }
}

async fn callback(
    State(pending): State<Arc<Callback>>,
    method: Method,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> impl IntoResponse {
    let mut response = if method != Method::GET {
        (
            StatusCode::METHOD_NOT_ALLOWED,
            "Unsupported callback method",
        )
            .into_response()
    } else if headers.get("host").and_then(|value| value.to_str().ok())
        != Some(pending.host.as_str())
    {
        (StatusCode::BAD_REQUEST, "Unrecognized callback").into_response()
    } else if let Some(result) = raw
        .as_deref()
        .and_then(|raw| parse_callback(raw, &pending.state))
    {
        let mut slot = pending.result.lock().unwrap();
        if let Some(sender) = slot.take() {
            let _ = sender.send(result);
            (
                StatusCode::OK,
                "You can close this tab and return to Bowerbird.",
            )
                .into_response()
        } else {
            (StatusCode::CONFLICT, "Callback already received").into_response()
        }
    } else {
        (StatusCode::BAD_REQUEST, "Unrecognized callback").into_response()
    };
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
        .headers_mut()
        .insert("referrer-policy", "no-referrer".parse().unwrap());
    response
}

pub(crate) async fn cancelled(control: &mut watch::Receiver<bool>) {
    loop {
        if *control.borrow_and_update() {
            return;
        }
        if control.changed().await.is_err() {
            return;
        }
    }
}

async fn authorize_code(
    api: &dyn TokenApi,
    control: &mut watch::Receiver<bool>,
    launch: impl FnOnce(Url) -> Result<()>,
    limit: Duration,
) -> Result<(String, Secret, String)> {
    if *control.borrow() {
        return Err(ColabError::Cancelled);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| ColabError::Transport)?;
    let host = listener
        .local_addr()
        .map_err(|_| ColabError::Transport)?
        .to_string();
    let redirect = format!("http://{host}{CALLBACK}");
    let verifier = random_value();
    let state = random_value();
    let authorization = api.authorization_url(&redirect, &state, &pkce_challenge(&verifier));
    let (sender, result) = oneshot::channel();
    let routing = Router::new()
        .route(CALLBACK, get(callback))
        .with_state(Arc::new(Callback {
            state,
            host,
            result: Mutex::new(Some(sender)),
        }));
    let (stop, stopped) = oneshot::channel::<()>();
    let mut server = tokio::spawn(async move {
        axum::serve(listener, routing)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
    });
    let captured = if let Err(error) = launch(authorization) {
        Err(error)
    } else {
        tokio::select! {
            biased;
            _ = cancelled(control) => Err(ColabError::Cancelled),
            result = timeout(limit, result) => result.map_err(|_| ColabError::Timeout)
                .and_then(|result| result.map_err(|_| ColabError::Transport)).and_then(|code| code),
        }
    };
    let _ = stop.send(());
    if timeout(Duration::from_secs(2), &mut server).await.is_err() {
        server.abort();
        let _ = server.await;
    }
    Ok((redirect, captured?, verifier))
}

struct CachedAccess {
    access: Secret,
    expires: Instant,
}

pub(crate) struct Auth {
    api: Arc<dyn TokenApi>,
    vault: Arc<dyn CredentialVault>,
    cache: AsyncMutex<HashMap<Account, CachedAccess>>,
}

impl Auth {
    pub(crate) fn new(api: Arc<dyn TokenApi>, vault: Arc<dyn CredentialVault>) -> Self {
        Self {
            api,
            vault,
            cache: AsyncMutex::new(HashMap::new()),
        }
    }

    pub(crate) fn linked(&self, owner: &Account) -> Result<bool> {
        Ok(self.vault.read(owner)?.is_some())
    }

    pub(crate) async fn authorize(
        &self,
        owner: &Account,
        mut control: watch::Receiver<bool>,
        launch: impl FnOnce(Url) -> Result<()>,
        commit: impl FnOnce(&mut dyn FnMut() -> Result<()>) -> Result<()>,
    ) -> Result<()> {
        let (redirect, code, verifier) =
            authorize_code(self.api.as_ref(), &mut control, launch, OAUTH_TIMEOUT).await?;
        let tokens = tokio::select! {
            biased;
            _ = cancelled(&mut control) => return Err(ColabError::Cancelled),
            tokens = self.api.exchange(&redirect, &code, &verifier) => tokens?,
        };
        let mut cache = self.cache.lock().await;
        let refresh = tokens.refresh.ok_or(ColabError::AuthenticationRequired)?;
        commit(&mut || {
            let cancellation = control.borrow();
            if *cancellation {
                return Err(ColabError::Cancelled);
            }
            self.vault.write(owner, &refresh)?;
            cache.insert(
                owner.clone(),
                CachedAccess {
                    access: tokens.access.clone(),
                    expires: Instant::now() + tokens.lifetime,
                },
            );
            Ok(())
        })
    }

    pub(crate) async fn access(&self, owner: &Account) -> Result<Secret> {
        // One lock guards the cache lookup, refresh and possible keyring rotation.
        let mut cache = self.cache.lock().await;
        if let Some(cached) = cache
            .get(owner)
            .filter(|cached| cached.expires > Instant::now() + Duration::from_secs(30))
        {
            return Ok(cached.access.clone());
        }
        let refresh = self
            .vault
            .read(owner)?
            .ok_or(ColabError::AuthenticationRequired)?;
        let tokens = self.api.refresh(&refresh).await?;
        if let Some(refresh) = &tokens.refresh {
            self.vault.write(owner, refresh)?;
        }
        cache.insert(
            owner.clone(),
            CachedAccess {
                access: tokens.access.clone(),
                expires: Instant::now() + tokens.lifetime,
            },
        );
        Ok(tokens.access)
    }

    pub(crate) async fn forget_access(&self, owner: &Account) {
        self.cache.lock().await.remove(owner);
    }

    pub(crate) async fn refresh_rejected(
        &self,
        owner: &Account,
        rejected: &Secret,
    ) -> Result<Secret> {
        {
            let mut cache = self.cache.lock().await;
            if cache
                .get(owner)
                .is_some_and(|entry| entry.access.expose() == rejected.expose())
            {
                cache.remove(owner);
            }
        }
        self.access(owner).await
    }

    pub(crate) async fn unlink(&self, owner: &Account) -> Result<()> {
        let mut cache = self.cache.lock().await;
        if let Some(refresh) = self.vault.read(owner)? {
            self.api.revoke(&refresh).await?;
        }
        self.vault.remove(owner)?;
        cache.remove(owner);
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        sync::Notify,
    };

    #[derive(Default)]
    pub(crate) struct Vault(Mutex<HashMap<Account, Secret>>);

    impl CredentialVault for Vault {
        fn read(&self, owner: &Account) -> Result<Option<Secret>> {
            Ok(self.0.lock().unwrap().get(owner).cloned())
        }
        fn write(&self, owner: &Account, token: &Secret) -> Result<()> {
            self.0.lock().unwrap().insert(owner.clone(), token.clone());
            Ok(())
        }
        fn remove(&self, owner: &Account) -> Result<()> {
            self.0.lock().unwrap().remove(owner);
            Ok(())
        }
    }

    #[derive(Default)]
    pub(crate) struct LocalTokens {
        refreshes: AtomicUsize,
        exchange_started: Notify,
        exchange_can_finish: Notify,
    }

    impl LocalTokens {
        pub(crate) fn refresh_count(&self) -> usize {
            self.refreshes.load(Ordering::Relaxed)
        }
    }

    #[async_trait]
    impl TokenApi for LocalTokens {
        fn authorization_url(&self, redirect: &str, state: &str, challenge: &str) -> Url {
            let mut url = Url::parse(CONSENT).unwrap();
            url.query_pairs_mut().extend_pairs([
                ("redirect_uri", redirect),
                ("state", state),
                ("code_challenge", challenge),
            ]);
            url
        }
        async fn exchange(&self, _: &str, _: &Secret, _: &str) -> Result<OAuthTokens> {
            self.exchange_started.notify_one();
            self.exchange_can_finish.notified().await;
            Ok(OAuthTokens {
                access: secret("mock-access"),
                refresh: Some(secret("mock-new-refresh")),
                lifetime: Duration::from_secs(1800),
            })
        }
        async fn refresh(&self, refresh: &Secret) -> Result<OAuthTokens> {
            let count = self.refreshes.fetch_add(1, Ordering::Relaxed) + 1;
            tokio::task::yield_now().await;
            Ok(OAuthTokens {
                access: secret(&format!("access-{}-{count}", refresh.expose())),
                refresh: None,
                lifetime: Duration::from_secs(1800),
            })
        }
        async fn revoke(&self, _: &Secret) -> Result<()> {
            Ok(())
        }
    }

    pub(crate) fn secret(value: &str) -> Secret {
        Secret::new(value.into()).unwrap()
    }
    pub(crate) fn account() -> Account {
        Account::parse(&Uuid::new_v4().to_string()).unwrap()
    }

    fn redirect(authorization: &Url) -> (Url, String) {
        let parameters = authorization.query_pairs().collect::<HashMap<_, _>>();
        (
            Url::parse(&parameters["redirect_uri"]).unwrap(),
            parameters["state"].to_string(),
        )
    }

    async fn local_get(url: &Url, query: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", url.port().unwrap()))
            .await
            .unwrap();
        let raw = format!(
            "GET {}?{query} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            url.path(),
            url.port().unwrap()
        );
        stream.write_all(raw.as_bytes()).await.unwrap();
        let mut buffer = String::new();
        stream.read_to_string(&mut buffer).await.unwrap();
        buffer
    }

    #[test]
    fn colab_pkce_matches_rfc7636_and_state_is_singleton() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        for raw in [
            "code=x&state=wrong",
            "code=x&state=expected&state=expected",
            "code=x&code=y&state=expected",
            "code=x&error=access_denied&state=expected",
        ] {
            assert!(parse_callback(raw, "expected").is_none());
        }
        assert!(matches!(
            parse_callback("code=x&state=expected", "expected"),
            Some(Ok(_))
        ));
    }

    #[tokio::test]
    async fn colab_callback_consumes_valid_state_only_once() {
        let (send, receive) = oneshot::channel();
        let pending = Arc::new(Callback {
            state: "expected".into(),
            host: "127.0.0.1:42".into(),
            result: Mutex::new(Some(send)),
        });
        let mut headers = HeaderMap::new();
        headers.insert("host", "127.0.0.1:42".parse().unwrap());
        for (method, raw, status) in [
            (
                Method::HEAD,
                "state=expected&code=x",
                StatusCode::METHOD_NOT_ALLOWED,
            ),
            (Method::GET, "state=wrong&code=x", StatusCode::BAD_REQUEST),
            (Method::GET, "state=expected&code=x", StatusCode::OK),
            (Method::GET, "state=expected&code=y", StatusCode::CONFLICT),
        ] {
            let answer = callback(
                State(pending.clone()),
                method,
                headers.clone(),
                RawQuery(Some(raw.into())),
            )
            .await
            .into_response();
            assert_eq!(answer.status(), status);
        }
        assert_eq!(receive.await.unwrap().unwrap().expose(), "x");
    }

    #[tokio::test]
    async fn colab_refresh_is_coalesced_and_each_owner_has_separate_credentials() {
        let api = Arc::new(LocalTokens::default());
        let vault = Arc::new(Vault::default());
        let first = account();
        let other = account();
        vault.write(&first, &secret("one")).unwrap();
        vault.write(&other, &secret("two")).unwrap();
        let auth = Auth::new(api.clone(), vault.clone());
        let (one, same, different) = tokio::join!(
            auth.access(&first),
            auth.access(&first),
            auth.access(&other)
        );
        let one = one.unwrap();
        assert!(one.expose().starts_with("access-one-"));
        assert!(one.expose() == same.unwrap().expose());
        assert!(different.unwrap().expose().starts_with("access-two-"));
        assert_eq!(api.refresh_count(), 2);
        auth.unlink(&first).await.unwrap();
        assert!(vault.read(&first).unwrap().is_none());
        assert_eq!(vault.read(&other).unwrap().unwrap().expose(), "two");
    }

    #[tokio::test]
    async fn colab_rejected_access_refresh_coalesces_concurrent_and_late_rejections() {
        let api = Arc::new(LocalTokens::default());
        let vault = Arc::new(Vault::default());
        let owner = account();
        vault.write(&owner, &secret("one")).unwrap();
        let auth = Auth::new(api.clone(), vault);
        let stale = auth.access(&owner).await.unwrap();
        let (first, second) = tokio::join!(
            auth.refresh_rejected(&owner, &stale),
            auth.refresh_rejected(&owner, &stale)
        );
        let fresh = first.unwrap();
        assert!(fresh.expose() != stale.expose());
        assert!(fresh.expose() == second.unwrap().expose());
        let late = auth.refresh_rejected(&owner, &stale).await.unwrap();
        assert!(fresh.expose() == late.expose());
        assert_eq!(api.refresh_count(), 2);
    }

    #[tokio::test]
    async fn colab_oauth_timeout_closes_loopback_listener() {
        assert_eq!(OAUTH_TIMEOUT, Duration::from_secs(180));
        let (_send, mut control) = watch::channel(false);
        let mut port = None;
        let result = authorize_code(
            &LocalTokens::default(),
            &mut control,
            |authorization| {
                port = redirect(&authorization).0.port();
                Ok(())
            },
            Duration::from_millis(20),
        )
        .await;
        assert!(matches!(result, Err(ColabError::Timeout)));
        assert!(TcpStream::connect(("127.0.0.1", port.unwrap()))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn colab_cancelled_exchange_can_never_persist_late_result() {
        let api = Arc::new(LocalTokens::default());
        let vault = Arc::new(Vault::default());
        let account = account();
        let auth = Auth::new(api.clone(), vault.clone());
        let (launch, url) = oneshot::channel();
        let (stop, control) = watch::channel(false);
        let flow = auth.authorize(
            &account,
            control,
            |value| launch.send(value).map_err(|_| ColabError::Cancelled),
            |commit| commit(),
        );
        let operator = async {
            let (redirect, state) = redirect(&url.await.unwrap());
            assert!(local_get(&redirect, "code=bad&state=wrong")
                .await
                .starts_with("HTTP/1.1 400"));
            assert!(
                local_get(&redirect, &format!("code=synthetic&state={state}"))
                    .await
                    .starts_with("HTTP/1.1 200")
            );
            api.exchange_started.notified().await;
            assert!(TcpStream::connect(("127.0.0.1", redirect.port().unwrap()))
                .await
                .is_err());
            stop.send_replace(true);
            api.exchange_can_finish.notify_one();
        };
        let (result, ()) = timeout(Duration::from_secs(4), async {
            tokio::join!(flow, operator)
        })
        .await
        .unwrap();
        assert_eq!(result, Err(ColabError::Cancelled));
        assert!(vault.read(&account).unwrap().is_none());
    }
}
