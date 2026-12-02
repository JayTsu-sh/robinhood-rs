//! Same-origin console assets and Lustre resource snapshot endpoints.

use std::{convert::Infallible, path::PathBuf};

use axum::{
    Extension, Json, Router,
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use futures_util::{StreamExt, future, stream};
use rbh_entry_store::FileSystemId;
use rbh_lustre_resources::{ResourceObservations, ResourceUpdate, ResourceView};
use rbh_policy::PolicyStore;
use serde::{Deserialize, Serialize};
use tower_http::{services::ServeDir, trace::TraceLayer};

use crate::{ResourceAdministration, handlers::ApiError};

pub(crate) fn router(resources: ResourceObservations, policies: PolicyStore, assets_dir: PathBuf) -> Router {
    let resources = Router::new()
        .route("/api/filesystems", get(list_filesystems))
        .route("/api/filesystems/detail", get(get_filesystem))
        .route("/api/filesystems/events", get(resource_events))
        .route("/api/filesystems/refresh", post(refresh_filesystems))
        .layer(Extension(policies))
        .with_state(resources);
    let assets = Router::new()
        .nest_service("/console", ServeDir::new(assets_dir))
        .layer(middleware::map_response(|mut response: Response| async {
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            response
        }));
    resources.merge(assets).layer(TraceLayer::new_for_http())
}

#[tracing::instrument(skip_all)]
async fn resource_events(State(resources): State<ResourceObservations>) -> impl IntoResponse {
    let updates = resources.updates().map(|update| match update {
        ResourceUpdate::Snapshot(id) => Event::default().event("snapshot").data(id.as_str()),
        ResourceUpdate::Management(id) => Event::default()
            .event("management")
            .data(id.as_ref().map_or("*", FileSystemId::as_str)),
        ResourceUpdate::Resync => Event::default().event("resync").data("*"),
    });
    let events = stream::once(future::ready(Event::default().comment("connected")))
        .chain(updates)
        .map(Ok::<_, Infallible>);
    (
        [("x-accel-buffering", "no")],
        Sse::new(events).keep_alive(KeepAlive::default()),
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConsoleFilesystem {
    #[serde(flatten)]
    resource: ResourceView,
    read_heat_configured: bool,
}

impl ConsoleFilesystem {
    fn new(resource: ResourceView, policies: &PolicyStore) -> Self {
        let read_heat_configured = policies.has_read_heat(resource.id());
        Self {
            resource,
            read_heat_configured,
        }
    }
}

#[tracing::instrument(skip_all)]
async fn list_filesystems(
    State(resources): State<ResourceObservations>, Extension(policies): Extension<PolicyStore>,
    admin: Option<Extension<ResourceAdministration>>,
) -> Result<Response, ApiError> {
    let mut rows = resources.list().await.map_err(snapshot_error)?;
    if let Some(Extension(admin)) = admin {
        admin.apply_live_mounts(&mut rows).await;
    }
    let rows: Vec<_> = rows
        .into_iter()
        .map(|resource| ConsoleFilesystem::new(resource, &policies))
        .collect();
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(rows)).into_response())
}

#[derive(Debug, Deserialize)]
struct FilesystemQuery {
    filesystem: FileSystemId,
}

#[tracing::instrument(skip_all, fields(filesystem = %query.filesystem))]
async fn get_filesystem(
    State(resources): State<ResourceObservations>, Extension(policies): Extension<PolicyStore>,
    admin: Option<Extension<ResourceAdministration>>, Query(query): Query<FilesystemQuery>,
) -> Result<Response, ApiError> {
    let mut resource = resources
        .get(&query.filesystem)
        .await
        .map_err(snapshot_error)?
        .ok_or_else(|| ApiError::NotFound(format!("Lustre 文件系统 {} 未注册", query.filesystem)))?;
    if let Some(Extension(admin)) = admin {
        admin.apply_live_mounts(std::slice::from_mut(&mut resource)).await;
    }
    let response = ConsoleFilesystem::new(resource, &policies);
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(response)).into_response())
}

#[derive(Debug, Deserialize)]
struct RefreshQuery {
    filesystem: Option<FileSystemId>,
}

#[tracing::instrument(skip(resources))]
async fn refresh_filesystems(
    State(resources): State<ResourceObservations>, Query(query): Query<RefreshQuery>,
) -> Result<StatusCode, ApiError> {
    if let Some(id) = &query.filesystem
        && !resources.contains(id)
    {
        return Err(ApiError::NotFound(format!("Lustre 文件系统 {id} 未注册")));
    }
    resources.refresh(query.filesystem.as_ref()).await.map_err(|reason| {
        tracing::warn!(%reason, filesystem = ?query.filesystem, "resource refresh failed");
        ApiError::ServiceUnavailable("资源刷新失败，请重试".to_owned())
    })?;
    Ok(StatusCode::NO_CONTENT)
}

fn snapshot_error(error: sqlx::Error) -> ApiError {
    ApiError::Internal(format!("load resource snapshots: {error}"))
}
