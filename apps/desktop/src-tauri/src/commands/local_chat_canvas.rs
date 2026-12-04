//! Command dispatch and optional image preview encoding for local canvas read/clone tools.
use crate::{
    cloud::{AuthClient, EntitlementService},
    core::local_chat_cards::canvas,
    db::Database,
    error::{AppError, AppResult},
};
use base64::Engine;
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ExtendedColorType};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tauri::{AppHandle, Manager};

const SCHEMAS: &str = include_str!("local_chat_canvas_tools.json");

pub(super) fn specs() -> Vec<Value> {
    serde_json::from_str(SCHEMAS).expect("embedded canvas tool schemas")
}

pub(super) fn supported(name: &str) -> bool {
    matches!(
        name,
        "list_canvas_cards" | "read_canvas_cards" | "clone_canvas_cards"
    )
}

fn encode_canvas_image_preview(db: &Database, asset_id: &str) -> AppResult<String> {
    let asset = db
        .get_asset(asset_id)?
        .ok_or_else(|| AppError::Other("画布图片素材不存在".into()))?;
    let original = asset
        .store_path
        .ok_or_else(|| AppError::Other("画布图片缺少原文件".into()))?;
    let resolved = db.resolve_external_image_paths(&[original])?;
    let path = Path::new(&resolved[0]);
    let img = crate::media::orientation::decode_oriented(path)?;
    let resized = if img.width() > 1024 || img.height() > 1024 {
        img.resize(1024, 1024, FilterType::Triangle)
    } else {
        img
    };
    let (width, height) = (resized.width(), resized.height());
    let rgb = resized.to_rgb8();
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 82)
        .encode(&rgb, width, height, ExtendedColorType::Rgb8)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:image/jpeg;base64,{encoded}"))
}

async fn clone_cards_and_publish(
    app: &AppHandle,
    db: &Arc<Database>,
    conversation_id: &str,
    turn_id: &str,
    call_id: &str,
    args: &Value,
) -> AppResult<crate::core::local_chat_cards::ChatCardAction> {
    if let Some(action) =
        db.replay_local_chat_card_action(conversation_id, turn_id, call_id, args)?
    {
        return Ok(action);
    }
    let auth = app.state::<AuthClient>();
    let entitlement = app.state::<EntitlementService>();
    crate::commands::canvas_workflow::require_pro(&auth, &entitlement).await?;
    let user = auth
        .snapshot()
        .user_id
        .ok_or_else(|| AppError::Other("请先登录".into()))?;
    let db_clone = db.clone();
    let auth_clone = auth.inner().clone();
    let (chat, turn, call, arguments) = (
        conversation_id.to_owned(),
        turn_id.to_owned(),
        call_id.to_owned(),
        args.clone(),
    );
    let mut action = tokio::task::spawn_blocking(move || {
        auth_clone.with_current_user(&user, || {
            canvas::clone_cards_for_account(&db_clone, &chat, &turn, &call, &arguments, &user)
        })
    })
    .await
    .map_err(|e| AppError::Other(format!("复制画布卡片失败：{e}")))??;

    let native_canvas_changed = action
        .cards
        .iter()
        .any(|card| matches!(card.kind.as_str(), "content" | "document" | "section"));
    crate::commands::local_chat_cards::publish(
        app,
        db,
        conversation_id,
        &action.id,
        false,
        native_canvas_changed,
    );
    crate::commands::local_chat_cards::dispatch_card_run(app, db, conversation_id, &mut action).await?;
    Ok(action)
}

pub(super) async fn perform_for_codex(
    app: &AppHandle,
    db: &Arc<Database>,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
) -> AppResult<Value> {
    match tool {
        "list_canvas_cards" => {
            let db_clone = db.clone();
            let (c, t, a) = (chat.to_owned(), turn.to_owned(), args.clone());
            let result = tokio::task::spawn_blocking(move || {
                let conn = db_clone.conn.lock().unwrap();
                canvas::list_cards(&conn, &c, &t, &a)
            })
            .await
            .map_err(|e| AppError::Other(format!("读取画布卡片失败：{e}")))??;
            Ok(json!({
                "contentItems": [{ "type": "inputText", "text": result.to_string() }],
                "success": true
            }))
        }
        "read_canvas_cards" => {
            let db_clone = db.clone();
            let (c, t, a) = (chat.to_owned(), turn.to_owned(), args.clone());
            let (result, image_assets) = tokio::task::spawn_blocking(move || {
                let conn = db_clone.conn.lock().unwrap();
                canvas::read_cards(&conn, &c, &t, &a, true)
            })
            .await
            .map_err(|e| AppError::Other(format!("读取画布卡片详情失败：{e}")))??;
            let mut items = vec![json!({ "type": "inputText", "text": result.to_string() })];
            if !image_assets.is_empty() {
                let db_img = db.clone();
                let previews = tokio::task::spawn_blocking(move || {
                    image_assets
                        .into_iter()
                        .map(|(card_id, asset_id)| {
                            let url = encode_canvas_image_preview(&db_img, &asset_id).ok();
                            (card_id, url)
                        })
                        .collect::<Vec<_>>()
                })
                .await
                .unwrap_or_default();
                for (card_id, url) in previews {
                    if let Some(data_url) = url {
                        items.push(json!({
                            "type": "inputText",
                            "text": format!("画布图片卡 {card_id} 预览")
                        }));
                        items.push(json!({
                            "type": "inputImage",
                            "imageUrl": data_url
                        }));
                    }
                }
            }
            Ok(json!({
                "contentItems": items,
                "success": true
            }))
        }
        "clone_canvas_cards" => {
            let action = clone_cards_and_publish(app, db, chat, turn, call, args).await?;
            let action_json = serde_json::to_value(action)?;
            Ok(json!({
                "contentItems": [{ "type": "inputText", "text": action_json.to_string() }],
                "success": true
            }))
        }
        _ => Err(AppError::Other("不支持的画布工具".into())),
    }
}

pub(super) async fn perform_for_dsh(
    app: &AppHandle,
    db: &Arc<Database>,
    chat: &str,
    turn: &str,
    call: &str,
    tool: &str,
    args: &Value,
) -> AppResult<Value> {
    match tool {
        "list_canvas_cards" => {
            let db_clone = db.clone();
            let (c, t, a) = (chat.to_owned(), turn.to_owned(), args.clone());
            tokio::task::spawn_blocking(move || {
                let conn = db_clone.conn.lock().unwrap();
                canvas::list_cards(&conn, &c, &t, &a)
            })
            .await
            .map_err(|e| AppError::Other(format!("读取画布卡片失败：{e}")))?
        }
        "read_canvas_cards" => {
            let db_clone = db.clone();
            let (c, t, a) = (chat.to_owned(), turn.to_owned(), args.clone());
            let (result, _) = tokio::task::spawn_blocking(move || {
                let conn = db_clone.conn.lock().unwrap();
                canvas::read_cards(&conn, &c, &t, &a, false)
            })
            .await
            .map_err(|e| AppError::Other(format!("读取画布卡片详情失败：{e}")))??;
            Ok(result)
        }
        "clone_canvas_cards" => {
            let action = clone_cards_and_publish(app, db, chat, turn, call, args).await?;
            Ok(json!({ "success": true, "action": action }))
        }
        _ => Err(AppError::Other("不支持的画布工具".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    #[test]
    fn encode_canvas_image_preview_downscales_and_encodes_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let img_path = dir.path().join("big.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(2048, 1024, Rgba([120, 80, 40, 255]));
        img.save(&img_path).unwrap();

        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO assets(id,name,ext,store_path,created_at) VALUES('a1','big.png','png',?1,1)",
                [img_path.to_string_lossy().as_ref()],
            )
            .unwrap();

        let data_url = encode_canvas_image_preview(&db, "a1").unwrap();
        assert!(data_url.starts_with("data:image/jpeg;base64,"));
        let b64 = data_url.strip_prefix("data:image/jpeg;base64,").unwrap();
        let decoded_bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        let decoded = image::load_from_memory(&decoded_bytes).unwrap();
        assert!(decoded.width() <= 1024 && decoded.height() <= 1024);
        assert_eq!(decoded.width(), 1024);
        assert_eq!(decoded.height(), 512);
        assert!(encode_canvas_image_preview(&db, "missing").is_err());
    }
}
