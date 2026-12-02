use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use rbh_policy::{policy::resources::ResourceKind, store::ResourceRevision};
use serde_json::Value;

use crate::{AppState, PolicyWriters, handlers::ApiError};

pub(crate) fn routes() -> Router<AppState> {
    [("/selectors", ResourceKind::Selector)]
        .into_iter()
        .fold(Router::new(), |router, (path, kind)| {
            router.merge(
                Router::new()
                    .route(path, post(create_resource).get(list_resources))
                    .route(
                        &format!("{path}/{{name}}"),
                        get(get_resource).put(update_resource).delete(delete_resource),
                    )
                    .route(&format!("{path}/{{name}}/revisions/{{revision}}"), get(get_revision))
                    .layer(Extension(kind)),
            )
        })
}

async fn list_resources(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>,
) -> Result<Json<Vec<ResourceRevision>>, ApiError> {
    Ok(Json(state.policy_store.list_resources(kind).await?))
}

async fn get_resource(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>, Path(name): Path<String>,
) -> Result<Json<ResourceRevision>, ApiError> {
    Ok(Json(state.policy_store.get_resource(kind, &name, None).await?))
}

async fn get_revision(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>,
    Path((name, revision)): Path<(String, u64)>,
) -> Result<Json<ResourceRevision>, ApiError> {
    Ok(Json(
        state.policy_store.get_resource(kind, &name, Some(revision)).await?,
    ))
}

async fn create_resource(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>,
    Extension(writers): Extension<PolicyWriters>, headers: HeaderMap, Json(document): Json<Value>,
) -> Result<(StatusCode, Json<ResourceRevision>), ApiError> {
    writers.authorize(&headers)?;
    Ok((
        StatusCode::CREATED,
        Json(state.policy_store.save_resource(kind, None, document).await?),
    ))
}

async fn update_resource(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>, Path(name): Path<String>,
    Extension(writers): Extension<PolicyWriters>, headers: HeaderMap, Json(document): Json<Value>,
) -> Result<Json<ResourceRevision>, ApiError> {
    writers.authorize(&headers)?;
    Ok(Json(
        state.policy_store.save_resource(kind, Some(&name), document).await?,
    ))
}

async fn delete_resource(
    State(state): State<AppState>, Extension(kind): Extension<ResourceKind>, Path(name): Path<String>,
    Extension(writers): Extension<PolicyWriters>, headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    writers.authorize(&headers)?;
    state.policy_store.delete_resource(kind, &name).await?;
    Ok(StatusCode::NO_CONTENT)
}
