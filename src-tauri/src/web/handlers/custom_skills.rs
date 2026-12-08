use std::path::Path;
use std::sync::Arc;

use axum::{
    extract::{Extension, Multipart},
    Json,
};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::custom_skills as custom_skills_commands;
use crate::commands::custom_skills::{CustomDeleteResult, CustomImportResult, CustomSkillItem};
use crate::commands::experts::{ExpertInstallStatus, LinkOp, LinkOpResult};
use crate::models::agent::AgentType;
use crate::skills::SkillsCtx;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomIdParams {
    pub id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomApplyLinksParams {
    pub ops: Vec<LinkOp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomContentParams {
    pub id: String,
    pub content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDuplicateParams {
    pub source_id: String,
    pub new_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportParams {
    pub source_path: String,
    #[serde(default)]
    pub id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportFromAgentParams {
    pub agent_type: AgentType,
    pub ids: Vec<String>,
    pub overwrite_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDeleteParams {
    pub ids: Vec<String>,
}

pub async fn custom_list() -> Result<Json<Vec<CustomSkillItem>>, AppCommandError> {
    let result = custom_skills_commands::custom_list()
        .await
        .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_list_all_install_statuses(
) -> Result<Json<Vec<ExpertInstallStatus>>, AppCommandError> {
    let result = custom_skills_commands::custom_list_all_install_statuses()
        .await
        .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_apply_links(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomApplyLinksParams>,
) -> Result<Json<Vec<LinkOpResult>>, AppCommandError> {
    let result = custom_skills_commands::custom_apply_links_core(&state.emitter, params.ops)
        .await
        .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_read_skill(
    Json(params): Json<CustomIdParams>,
) -> Result<Json<String>, AppCommandError> {
    let result = custom_skills_commands::custom_read_skill(params.id)
        .await
        .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_create_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomContentParams>,
) -> Result<Json<CustomSkillItem>, AppCommandError> {
    let result = custom_skills_commands::custom_create_skill_core(
        &state.emitter,
        params.id,
        params.content,
    )
    .await
    .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_save_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomContentParams>,
) -> Result<Json<CustomSkillItem>, AppCommandError> {
    let result = custom_skills_commands::custom_save_skill_core(
        &state.emitter,
        params.id,
        params.content,
    )
    .await
    .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_duplicate_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomDuplicateParams>,
) -> Result<Json<CustomSkillItem>, AppCommandError> {
    let result = custom_skills_commands::custom_duplicate_skill_core(
        &state.emitter,
        params.source_id,
        params.new_id,
    )
    .await
    .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_import_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomImportParams>,
) -> Result<Json<CustomSkillItem>, AppCommandError> {
    let result = custom_skills_commands::custom_import_skill_core(
        &state.emitter,
        params.source_path,
        params.id,
    )
    .await
    .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDirectoryImportParams {
    pub source_path: String,
    pub overwrite_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRemoteImportParams {
    pub url: String,
    pub overwrite_ids: Option<Vec<String>>,
}

pub async fn custom_import_directory(
    Json(params): Json<CustomDirectoryImportParams>,
) -> Result<Json<Vec<CustomImportResult>>, AppCommandError> {
    custom_skills_commands::custom_import_directory(params.source_path, params.overwrite_ids)
        .await
        .map(Json)
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))
}

pub async fn custom_import_remote(
    Json(params): Json<CustomRemoteImportParams>,
) -> Result<Json<Vec<CustomImportResult>>, AppCommandError> {
    custom_skills_commands::custom_import_remote(params.url, params.overwrite_ids)
        .await
        .map(Json)
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))
}

pub const CUSTOM_IMPORT_ARCHIVE_BODY_LIMIT: usize =
    custom_skills_commands::CUSTOM_SKILL_ARCHIVE_LIMIT as usize + 128 * 1024;
const OVERWRITE_IDS_LIMIT: usize = 64 * 1024;

pub async fn custom_import_archive(
    multipart: Multipart,
) -> Result<Json<Vec<CustomImportResult>>, AppCommandError> {
    import_archive_upload(SkillsCtx::user(), multipart).await
}

async fn import_archive_upload(
    ctx: SkillsCtx,
    mut multipart: Multipart,
) -> Result<Json<Vec<CustomImportResult>>, AppCommandError> {
    let mut archive = None;
    let mut overwrite_ids = None;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|error| AppCommandError::invalid_input(format!("multipart 请求无效：{error}")))?
    {
        match field.name() {
            Some("file") => {
                if archive.is_some() {
                    return Err(AppCommandError::invalid_input(
                        "multipart 请求只能包含一个 file 字段",
                    ));
                }
                if !field
                    .file_name()
                    .is_some_and(|name| custom_skills_commands::is_skill_archive(Path::new(name)))
                {
                    return Err(AppCommandError::invalid_input(
                        "仅支持 .zip 或 .skill 技能归档",
                    ));
                }
                let (file, path) = tempfile::Builder::new()
                    .prefix("codeg-skill-upload-")
                    .tempfile()
                    .map_err(AppCommandError::io)?
                    .into_parts();
                let mut output = tokio::fs::File::from_std(file);
                let mut written = 0;
                while let Some(chunk) = field.chunk().await.map_err(|error| {
                    AppCommandError::invalid_input(format!("读取技能归档失败：{error}"))
                })? {
                    written += chunk.len() as u64;
                    if written > custom_skills_commands::CUSTOM_SKILL_ARCHIVE_LIMIT {
                        return Err(AppCommandError::invalid_input("技能归档超过 128 MiB 上限"));
                    }
                    output
                        .write_all(&chunk)
                        .await
                        .map_err(AppCommandError::io)?;
                }
                output.flush().await.map_err(AppCommandError::io)?;
                archive = Some(path);
            }
            Some("overwriteIds") => {
                if overwrite_ids.is_some() || field.file_name().is_some() {
                    return Err(AppCommandError::invalid_input(
                        "overwriteIds 必须是单个文本字段",
                    ));
                }
                let mut value = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|error| {
                    AppCommandError::invalid_input(format!("读取 overwriteIds 失败：{error}"))
                })? {
                    if value.len() + chunk.len() > OVERWRITE_IDS_LIMIT {
                        return Err(AppCommandError::invalid_input(
                            "overwriteIds 超过 64 KiB 上限",
                        ));
                    }
                    value.extend_from_slice(&chunk);
                }
                let ids = serde_json::from_slice(&value).map_err(|_| {
                    AppCommandError::invalid_input("overwriteIds 必须是 JSON 字符串数组")
                })?;
                overwrite_ids = Some(ids);
            }
            _ => {}
        }
    }
    let archive =
        archive.ok_or_else(|| AppCommandError::invalid_input("multipart 请求缺少 file 字段"))?;
    custom_skills_commands::import_archive_in(ctx, archive, overwrite_ids)
        .await
        .map(Json)
        .map_err(|e| AppCommandError::from(&e))
}

pub async fn custom_import_from_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomImportFromAgentParams>,
) -> Result<Json<Vec<CustomImportResult>>, AppCommandError> {
    let result = custom_skills_commands::custom_import_from_agent_core(
        &state.emitter,
        params.agent_type,
        params.ids,
        params.overwrite_ids,
    )
    .await
    .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

pub async fn custom_delete_skills(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CustomDeleteParams>,
) -> Result<Json<Vec<CustomDeleteResult>>, AppCommandError> {
    let result = custom_skills_commands::custom_delete_skills_core(&state.emitter, params.ids)
        .await
        .map_err(|e| AppCommandError::from(&e))?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Bytes, extract::DefaultBodyLimit, http::StatusCode, routing::post, Router};
    use axum_test::TestServer;
    use std::io::{Cursor, Write};

    #[tokio::test]
    async fn custom_skills_import_multipart_requires_overwrite_confirmation() {
        let temp = tempfile::tempdir().unwrap();
        let store = temp.path().join("skills");
        let ctx = SkillsCtx::new(
            store.clone(),
            temp.path().join("skills.lock"),
            Vec::new(),
            Arc::new(crate::skills::link::PlatformLinks),
        );
        let server = TestServer::new(
            Router::new().route(
                "/api/custom_import_archive",
                post(move |multipart: Multipart| import_archive_upload(ctx.clone(), multipart))
                    .layer(DefaultBodyLimit::max(CUSTOM_IMPORT_ARCHIVE_BODY_LIMIT)),
            ),
        )
        .unwrap();

        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("SKILL.md", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"---\nname: web-upload-test\ndescription: test\n---\n# Uploaded\n")
            .unwrap();
        let mut file_part =
            b"--archive\r\nContent-Disposition: form-data; name=\"file\"; filename=\"demo.zip\"\r\n\r\n"
                .to_vec();
        file_part.extend(zip.finish().unwrap().into_inner());
        file_part.extend_from_slice(b"\r\n");

        let marker = store.join("web-upload-test/obsolete");
        for (overwrite_ids, key) in [
            (None, Some("ok")),
            (None, Some("skipped")),
            (Some("["), None),
            (Some("[\"web-upload-test\"]"), Some("ok")),
        ] {
            let mut body = file_part.clone();
            if let Some(ids) = overwrite_ids {
                body.extend_from_slice(
                    format!("--archive\r\nContent-Disposition: form-data; name=\"overwriteIds\"\r\n\r\n{ids}\r\n").as_bytes(),
                );
            }
            body.extend_from_slice(b"--archive--\r\n");
            let response = server
                .post("/api/custom_import_archive")
                .content_type("multipart/form-data; boundary=archive")
                .bytes(Bytes::from(body))
                .await;
            let Some(key) = key else {
                response.assert_status(StatusCode::BAD_REQUEST);
                assert!(marker.exists());
                continue;
            };
            response.assert_status_ok();
            let rows = response.json::<serde_json::Value>();
            assert_eq!(rows[0]["id"], "web-upload-test");
            assert_eq!(rows[0][key], true);
            if overwrite_ids.is_none() {
                std::fs::write(&marker, "old").unwrap();
            } else {
                assert!(!marker.exists());
            }
        }
    }
}
