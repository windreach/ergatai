//! Ergatai API Server - HTTP/WebSocket API for Ergatai
//!
//! This server provides a REST API and WebSocket interface for interacting
//! with Ergatai's multi-agent collaboration features.
//!
//! # Usage
//!
//! ```bash
//! ergatai-api --port 3000
//! ```

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use axum::response::IntoResponse;
use clap::Parser;
use tokio_util::sync::CancellationToken;

use ergatai_api::mcp::{
    create_mcp_service, spawn_request_monitor_with_cancel, start_message_delivery_consumer,
    start_peer_reaper,
};
use ergatai_api::messaging::{get_message_sender, init_message_sender};
use ergatai_api::services::collaboration_session_dag::recover_session_dag;
use ergatai_api::{app_state_with_token, auth_middleware, build_rest_app};
use ergatai_core::cross_agent::{set_dag_scheduler, DagScheduler};
use ergatai_core::nats;
use ergatai_runtime::activity_monitor;

#[derive(Parser)]
#[command(name = "ergatai-api")]
#[command(author, version, about, long_about = None)]
struct Args {
    /// Port to listen on
    #[arg(short, long, default_value = "3000")]
    port: u16,

    /// Host to bind to
    #[arg(long, default_value = "127.0.0.1")]
    host: String,

    /// Enable verbose logging
    #[arg(short, long)]
    verbose: bool,

    /// API token for authentication. If not provided, API is open to all local clients.
    /// Can also be set via ERGATAI_API_TOKEN environment variable.
    #[arg(long, env = "ERGATAI_API_TOKEN")]
    api_token: Option<String>,

    /// TLS certificate file (PEM format) for HTTPS support.
    /// Can also be set via ERGATAI_TLS_CERT environment variable.
    #[arg(long, env = "ERGATAI_TLS_CERT")]
    tls_cert: Option<PathBuf>,

    /// TLS private key file (PEM format) for HTTPS support.
    #[arg(long, env = "ERGATAI_TLS_KEY")]
    tls_key: Option<PathBuf>,

    /// SSE keep-alive interval in seconds. Lower values detect dead clients faster
    /// but increase network traffic. Default: 15.
    /// Can also be set via ERGATAI_SSE_KEEP_ALIVE environment variable.
    #[arg(long, env = "ERGATAI_SSE_KEEP_ALIVE", default_value = "15")]
    sse_keep_alive: u64,

    /// Session name prefix for the agent runtime backend.
    /// Workspace names will be `{prefix}-{workspace_id}`.
    /// Can also be set via ERGATAI_SESSION_PREFIX environment variable.
    #[arg(long, env = "ERGATAI_SESSION_PREFIX", default_value = "ergatai")]
    session_prefix: String,

    /// Optional program used to launch the implicit collaboration runtime.
    /// For development, this can be `bun`; for packaging it should be the
    /// compiled sidecar executable. Omit to disable the runtime.
    #[arg(long, env = "ERGATAI_COLLAB_RUNTIME_PROGRAM")]
    collab_runtime_program: Option<PathBuf>,

    /// Arguments passed to the collaboration runtime program. Repeat the flag
    /// or provide a comma-separated value through
    /// ERGATAI_COLLAB_RUNTIME_ARGS.
    #[arg(
        long = "collab-runtime-arg",
        env = "ERGATAI_COLLAB_RUNTIME_ARGS",
        value_delimiter = ','
    )]
    collab_runtime_args: Vec<String>,

    /// Directory used by the collaboration runtime for checkpoints and state.
    #[arg(
        long,
        env = "ERGATAI_COLLAB_RUNTIME_DATA_DIR",
        default_value = ".ergatai/collab-runtime"
    )]
    collab_runtime_data_dir: PathBuf,

    /// Explicitly opt out of API authentication.
    ///
    /// SECURITY: By default, the server REQUIRES either --api-token or TLS to be
    /// configured. Without authentication, any client can spawn agents, send
    /// messages, submit DAGs, and control the entire system.
    ///
    /// Only use this flag for local development in trusted environments.
    #[arg(long, env = "ERGATAI_INSECURE_NO_AUTH")]
    insecure_no_auth: bool,
}

/// Make sibling runtime tools (bundled `node`) discoverable by ACP adapters
/// even when the server was launched outside the desktop app.
fn prepend_exe_dir_to_path() {
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = executable.parent() else {
        return;
    };

    let mut paths = vec![dir.to_path_buf()];
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path));
    }
    if let Ok(joined) = std::env::join_paths(paths) {
        // Safety: called before the tokio runtime starts, only main thread exists.
        unsafe { std::env::set_var("PATH", joined) };
    }
}

/// Parse arguments and set environment variables BEFORE the tokio runtime starts.
fn setup_env_before_runtime() -> Args {
    prepend_exe_dir_to_path();
    let args = Args::parse();

    if args.verbose {
        // Safety: called before tokio runtime starts, only main thread exists.
        // Set ergatai=debug specifically to override the ergatai=info baseline
        // in init_logging(). A bare "debug" would be overridden by the more
        // specific "ergatai=info" directive.
        unsafe { std::env::set_var("RUST_LOG", "ergatai=debug,async_nats=info") };
    }

    args
}

fn main() -> Result<()> {
    let args = setup_env_before_runtime();
    tokio::runtime::Runtime::new()?.block_on(async_main(args))
}

async fn async_main(args: Args) -> Result<()> {
    // Initialize the Snowflake ID generator BEFORE anything else.
    // Reads ERGATAI_INSTANCE_ID (0-1023) from the environment; defaults to 0
    // for single-instance deployments. Multi-instance deployments MUST set
    // distinct values to avoid ID collisions across processes.
    let instance_id: u16 = std::env::var("ERGATAI_INSTANCE_ID")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    ergatai_core::id::init(instance_id);

    ergatai_core::init_logging();
    ergatai_core::init_panic_hook();

    // Log after logging init so the message is visible.
    tracing::info!(instance_id, "ID generator initialized");

    ergatai_api::init_prometheus();
    tracing::info!("Prometheus metrics exporter initialized");

    if let Err(e) = ergatai_core::setup_signal_handlers().await {
        eprintln!("Warning: failed to install signal handlers: {}", e);
    }

    tracing::info!("Starting Ergatai API server on {}:{}", args.host, args.port);

    // Resolve API token: explicit > shared file > auto-generate
    let resolved_token = match args.api_token {
        Some(t) => Some(t),
        None if !args.insecure_no_auth => {
            let token_path = ergatai_runtime::dirs::api_token_path();
            let token_dir = token_path
                .parent()
                .map(std::path::PathBuf::from)
                .unwrap_or_else(ergatai_runtime::dirs::user_data_dir);

            // SECURITY: Canonicalize parent directory to detect symlink attacks.
            // If user data dir is a symlink to a sensitive location, this resolves it.
            let canonical_token_dir = match token_dir.canonicalize() {
                Ok(path) => path,
                Err(_) => {
                    // Directory doesn't exist yet, create it first
                    if let Some(parent) = token_path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    // Now canonicalize
                    token_dir
                        .canonicalize()
                        .unwrap_or_else(|_| token_dir.clone())
                }
            };
            let canonical_token_path = canonical_token_dir.join(".api-token");

            // SECURITY: Check if token file is a symlink before reading/writing.
            // This prevents attacks where API token file is symlinked to
            // /etc/shadow or similar sensitive files.
            if canonical_token_path.exists() {
                if let Ok(metadata) = std::fs::symlink_metadata(&canonical_token_path) {
                    if metadata.file_type().is_symlink() {
                        tracing::error!(
                            token_path = %canonical_token_path.display(),
                            "Token file is a symlink - refusing to read/write (security risk)"
                        );
                        // Return None to fall back to no authentication or other methods
                        None
                    } else {
                        // File exists and is not a symlink, safe to read
                        if let Ok(existing) = std::fs::read_to_string(&canonical_token_path) {
                            let trimmed = existing.trim().to_string();
                            let parsed_token = uuid::Uuid::parse_str(&trimmed)
                                .ok()
                                .filter(|token| token.get_version_num() == 4);

                            if let Some(token) = parsed_token {
                                tracing::info!(
                                    "API token loaded from {}",
                                    canonical_token_path.display()
                                );
                                Some(token.to_string())
                            } else {
                                let token = uuid::Uuid::new_v4().to_string();
                                match std::fs::write(&canonical_token_path, &token) {
                                    Ok(_) => {
                                        #[cfg(unix)]
                                        {
                                            use std::os::unix::fs::PermissionsExt;
                                            let _ = std::fs::set_permissions(
                                                &canonical_token_path,
                                                std::fs::Permissions::from_mode(0o600),
                                            );
                                        }
                                        tracing::warn!(
                                            "Detected invalid or legacy API token in {}; auto-rotated to a new UUIDv4",
                                            canonical_token_path.display()
                                        );
                                        Some(token)
                                    }
                                    Err(e) => {
                                        tracing::warn!("Failed to rotate API token file: {}", e);
                                        None
                                    }
                                }
                            }
                        } else {
                            None
                        }
                    }
                } else {
                    None
                }
            } else {
                let token = uuid::Uuid::new_v4().to_string();
                match std::fs::write(&canonical_token_path, &token) {
                    Ok(_) => {
                        // Restrict permissions to owner only
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            let _ = std::fs::set_permissions(
                                &canonical_token_path,
                                std::fs::Permissions::from_mode(0o600),
                            );
                        }
                        tracing::info!(
                            "API token auto-generated at {}",
                            canonical_token_path.display()
                        );
                        Some(token)
                    }
                    Err(e) => {
                        tracing::warn!("Failed to write token file: {}", e);
                        None
                    }
                }
            }
        }
        None => None,
    };

    let args_api_token = resolved_token;

    // SECURITY: Require authentication by default.
    // The API can spawn agents, execute arbitrary commands, submit DAGs, and control
    // the entire multi-agent system. Running without auth exposes all of this to any
    // client with network access.
    let tls_enabled = args.tls_cert.is_some() || args.tls_key.is_some();
    let auth_configured = args_api_token.is_some() || tls_enabled;

    if auth_configured {
        if args_api_token.is_some() {
            tracing::info!("API authentication enabled (bearer token)");
        }
        if tls_enabled {
            tracing::info!("TLS enabled - token transmitted over encrypted channel");
        }
    } else if args.insecure_no_auth {
        tracing::warn!(
            "╔══════════════════════════════════════════════════════════════════════╗\n\
             ║  WARNING: API authentication DISABLED via --insecure-no-auth         ║\n\
             ║  Any client with network access can:                                 ║\n\
             ║    • Spawn agents and execute arbitrary commands                     ║\n\
             ║    • Submit DAG workflows and orchestrate agent collaboration        ║\n\
             ║    • Send messages between agents and read conversations             ║\n\
             ║    • Access file locks and workspace contents                        ║\n\
             ║                                                                      ║\n\
             ║  For production: set --api-token, configure TLS, or use ERGATAI_     ║\n\
             ║  API_TOKEN environment variable.                                     ║\n\
             ╚══════════════════════════════════════════════════════════════════════╝"
        );
    } else {
        return Err(anyhow::anyhow!(
            "Refusing to start without authentication.\n\n\
             The Ergatai API can spawn agents, execute commands, and orchestrate your \
             entire multi-agent system. Running without auth exposes all of this to any \
             client with network access.\n\n\
             To start the server, do ONE of:\n\
             1. Set an API token:    --api-token <secret> or ERGATAI_API_TOKEN=<secret>\n\
             2. Enable TLS:          --tls-cert <cert> --tls-key <key>\n\
             3. Explicit opt-out:    --insecure-no-auth (NOT recommended)"
        ));
    }

    // Validate TLS configuration (tls_enabled already computed above)
    if tls_enabled {
        match (&args.tls_cert, &args.tls_key) {
            (Some(cert), Some(key)) => {
                if !cert.exists() {
                    return Err(anyhow::anyhow!(
                        "TLS certificate file not found: {}",
                        cert.display()
                    ));
                }
                if !key.exists() {
                    return Err(anyhow::anyhow!("TLS key file not found: {}", key.display()));
                }
                tracing::info!("TLS enabled with certificate: {}", cert.display());
            }
            (Some(_), None) => {
                return Err(anyhow::anyhow!(
                    "--tls-key is required when --tls-cert is provided"
                ));
            }
            (None, Some(_)) => {
                return Err(anyhow::anyhow!(
                    "--tls-cert is required when --tls-key is provided"
                ));
            }
            (None, None) => unreachable!(),
        }
    } else {
        tracing::warn!(
            "TLS disabled - using plaintext HTTP. Provide --tls-cert and --tls-key for HTTPS."
        );
    }

    // Initialize MCP server
    let mcp_registry = std::sync::Arc::new(ergatai_api::mcp::AgentRegistry::new());
    let peer_registry = ergatai_api::mcp::server::new_peer_registry();

    // Agent lifetime owns MCP session lifetime.  Register the closer before
    // the runtime can launch agents so stop/suspend always has a hook even if
    // an agent never sends an MCP request.
    let mut local_mcp_sessions =
        rmcp::transport::streamable_http_server::session::local::LocalSessionManager::default();
    local_mcp_sessions.session_config.keep_alive = None;
    let mcp_session_manager =
        ergatai_api::mcp::server::AgentSessionManager::new(std::sync::Arc::new(local_mcp_sessions));
    let mcp_session_closer: ergatai_runtime::mcp_lifecycle::McpSessionCloser = {
        let manager = mcp_session_manager.clone();
        std::sync::Arc::new(move |agent_id| {
            let manager = manager.clone();
            let agent_id = agent_id.to_string();
            Box::pin(async move {
                manager.close_agent_sessions(&agent_id).await;
            })
        })
    };
    if ergatai_runtime::mcp_lifecycle::set_global_mcp_session_closer(mcp_session_closer).is_err() {
        tracing::warn!("MCP session closer already installed; keeping existing hook");
    }

    // Initialize AgentRuntime with ACP backend
    //
    // Attach a SessionStore so agent sessions survive API-server restarts.
    // On next start, `start_agent` will attempt `session/load` before `session/new`.
    //
    // Attach an InteractivePermissionHandler so user-decision ACP permission
    // requests (edit, delete, move, execute, fetch, search) surface to clients through the
    // permission request service. The lock handler is consulted after user
    // approval so per-workspace file access control still applies.
    // ERGATAI_PERMISSION_MODE=yolo restores legacy auto-approval.
    //
    // ERGATAI_AUTO_CONTINUE=1 enables automatic prompt continuation when the
    // agent's stop_reason is max_tokens or max_turn_requests (up to 3 retries).
    let lock_handler =
        std::sync::Arc::new(ergatai_api::lock_permission::LockPermissionHandler::new());
    ergatai_api::set_permission_handler(lock_handler.clone());

    let permission_handler: std::sync::Arc<dyn ergatai_runtime::PermissionHandler> =
        if std::env::var("ERGATAI_PERMISSION_MODE")
            .map(|value| value.eq_ignore_ascii_case("yolo"))
            .unwrap_or(false)
        {
            std::sync::Arc::new(ergatai_runtime::YoloPermissionHandler)
        } else {
            std::sync::Arc::new(ergatai_runtime::InteractivePermissionHandler::new())
        };

    // Configure MCP-over-ACP if enabled (create separate factories for stdio and HTTP backends)
    let mcp_enabled = ergatai_runtime::mcp_over_acp::is_enabled();
    let mcp_url = format!("http://{}:{}/mcp", args.host, args.port);

    let runtime_backend: std::sync::Arc<dyn ergatai_runtime::AcpBackendInterface> = {
        let mut backend =
            ergatai_runtime::AcpBackend::new().with_permission_handler(permission_handler.clone());
        if std::env::var("ERGATAI_AUTO_CONTINUE")
            .map(|v| v == "1" || v.to_lowercase() == "true")
            .unwrap_or(false)
        {
            tracing::info!("Auto-continue enabled (ERGATAI_AUTO_CONTINUE=1, max 3 retries)");
            backend = backend.with_auto_continue(3);
        }
        if mcp_enabled {
            tracing::info!("MCP-over-ACP enabled (set ERGATAI_MCP_OVER_ACP_ENABLED=0 to disable)");
            let mcp_factory = ergatai_api::mcp::ErgataiMcpServerFactory::new(
                mcp_registry.clone(),
                peer_registry.clone(),
                "Ergatai MCP Tools".to_string(),
            );
            backend = backend.with_mcp_server_factory(mcp_factory);
            backend = backend.with_http_mcp_url(mcp_url.clone());
        }
        match ergatai_runtime::SessionStore::open(".ergatai/sessions.db") {
            Ok(store) => {
                tracing::info!("Session store opened (.ergatai/sessions.db)");
                std::sync::Arc::new(backend.with_session_store(store))
            }
            Err(e) => {
                tracing::warn!(error = %e, "Failed to open session store; session persistence disabled");
                std::sync::Arc::new(backend)
            }
        }
    };

    // Configure HTTP backend with same permission handler and MCP factory
    let http_backend = {
        let mut hb =
            ergatai_runtime::AcpHttpBackend::new().with_permission_handler(permission_handler);
        if mcp_enabled {
            let mcp_factory = ergatai_api::mcp::ErgataiMcpServerFactory::new(
                mcp_registry.clone(),
                peer_registry.clone(),
                "Ergatai MCP Tools".to_string(),
            );
            hb = hb.with_mcp_server_factory(mcp_factory);
            hb = hb.with_http_mcp_url(mcp_url);
        }
        std::sync::Arc::new(hb)
    };

    let mcp_cancellation_token = CancellationToken::new();

    match ergatai_runtime::init_agent_runtime_with_http(runtime_backend, http_backend) {
        Ok(runtime) => {
            if let Err(e) = runtime.initialize().await {
                tracing::warn!("AgentRuntime backend initialization warning: {}", e);
            }
            tracing::info!(
                "AgentRuntime initialized (backend: acp, session prefix: {})",
                args.session_prefix
            );

            match runtime.discover_and_register_covs().await {
                Ok(count) if count > 0 => {
                    tracing::info!("Discovered {} running agent(s)", count);
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::warn!("Agent discovery scan failed (non-fatal): {}", e);
                }
            }

            let periodic_runtime = runtime.clone();
            let periodic_cancel = mcp_cancellation_token.clone();
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
                interval.tick().await;
                loop {
                    tokio::select! {
                        _ = periodic_cancel.cancelled() => {
                            tracing::debug!("Periodic discovery shutting down");
                            break;
                        }
                        _ = interval.tick() => {
                            match periodic_runtime.discover_and_register_covs().await {
                                Ok(count) if count > 0 => {
                                    tracing::info!("Periodic discovery: found {} new agent(s)", count);
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    tracing::debug!(error = %e, "Periodic discovery scan failed (will retry)");
                                }
                            }
                            let pruned = periodic_runtime.prune_unhealthy_agents().await;
                            if !pruned.is_empty() {
                                tracing::info!(count = pruned.len(), "pruned unhealthy agents");
                            }
                        }
                    }
                }
            });

            // Spawn activity monitor for auto-suspending idle agents
            let monitor_runtime = runtime.clone();
            let monitor_shutdown = runtime.shutdown_token();
            let monitor_handle =
                activity_monitor::spawn_activity_monitor(monitor_runtime, monitor_shutdown);
            runtime.register_monitor_handle("activity_monitor".to_string(), monitor_handle);
            tracing::info!("✅ Activity monitor spawned (auto-suspend idle agents after 10min)");

            // Periodically process pending MCP injections for agents that were marked while suspended.
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let _ = ergatai_api::api::agent_sdk::process_pending_mcp_injections().await;
                }
            });
        }
        Err(e) => {
            tracing::error!("Failed to initialize AgentRuntime: {}", e);
            return Err(anyhow::anyhow!("AgentRuntime initialization failed: {}", e));
        }
    }

    // Create MCP services
    // Initialize the global MessageSender so both REST API and MCP use the same pipeline.
    init_message_sender();

    // Initialize the global ProfileRegistry singleton so agent-profile handlers
    // share a single SQLite connection instead of opening one per request.
    if let Err(e) = ergatai_api::services::profile_service::init_profile_registry() {
        tracing::warn!("Failed to initialize profile registry: {}", e);
    } else {
        tracing::info!("✅ Profile registry initialized");
        // Background SDK/config model probing on process startup (plan: restart reads SDK).
        tokio::spawn(async move {
            if let Ok(registry) = ergatai_api::services::profile_service::get_profile_registry() {
                if let Ok(profiles) = registry.list_with_status() {
                    for profile in profiles {
                        if profile.installed {
                            ergatai_api::api::agents::spawn_model_detection(
                                String::new(),
                                profile.name.clone(),
                            );
                        }
                    }
                }
            }
        });
    }

    // Spawn the A/B adapter manager to automatically build and manage adapters.
    // This will git clone + npm build managed adapters in the background on first startup,
    // then update profile registry to point to the managed releases.
    let adapters_base =
        ergatai_runtime::profile_registry::ProfileRegistry::resolve_adapters_base_public();
    let profile_db_path = ergatai_runtime::dirs::profile_registry_db_path()
        .to_string_lossy()
        .to_string();
    ergatai_runtime::adapter_manager::spawn_adapter_manager(profile_db_path, adapters_base);

    // Initialize persistent binding store for MCP reconnection support
    // Store bindings in project data directory alongside other project-level data
    let binding_db_path = ergatai_runtime::dirs::project_data_dir().join("agent_bindings.db");
    let binding_db_path_str = binding_db_path.to_string_lossy().to_string();
    match ergatai_api::mcp::init_binding_store(&binding_db_path_str) {
        Ok(_) => tracing::info!("Agent binding store initialized at {}", binding_db_path_str),
        Err(e) => tracing::warn!("Failed to initialize binding store: {}", e),
    }

    tracing::info!(
        "MCP server initialized (protocol 2025-06-18, Streamable HTTP, SSE keep-alive: {}s)",
        args.sse_keep_alive
    );

    // Start background reapers
    start_peer_reaper(
        mcp_registry.clone(),
        peer_registry.clone(),
        mcp_session_manager.clone(),
        mcp_cancellation_token.clone(),
    );

    let mut collab_runtime_manager: Option<
        Arc<ergatai_api::services::collab_runtime::CollabRuntimeManager>,
    > = None;

    // Clean up orphaned nats-server processes from previous runs.
    let cleaned = nats::server::cleanup_leaked_nats_servers();
    if cleaned > 0 {
        tracing::info!(count = cleaned, "Cleaned up leaked nats-server processes");
    }

    // Initialize NATS
    match nats::init_nats().await {
        Ok(conn) => {
            tracing::info!("✅ NATS initialized successfully");

            // Set global output publisher for agent output events
            let output_publisher = std::sync::Arc::new(
                ergatai_api::services::nats_output_publisher::NatsOutputPublisher::new(
                    conn.clone(),
                ),
            );
            // Keep a reference for cleanup task
            let publisher_for_cleanup = output_publisher.clone();
            if ergatai_runtime::set_global_output_publisher(output_publisher).is_err() {
                tracing::warn!("Global output publisher already set (skipping)");
            } else {
                tracing::info!("✅ Global output publisher set (agent output → NATS)");
            }

            // Set up global interrupt event publisher for real-time interrupt notifications
            let interrupt_event_publisher = std::sync::Arc::new(
                ergatai_api::services::nats_interrupt_event_publisher::NatsInterruptEventPublisher::new(
                    conn.clone(),
                ),
            );
            if ergatai_runtime::interrupt_event_publisher::set_global_interrupt_event_publisher(
                interrupt_event_publisher,
            )
            .is_err()
            {
                tracing::warn!("Global interrupt event publisher already set (skipping)");
            } else {
                tracing::info!("✅ Global interrupt event publisher set (interrupt events → NATS)");
            }

            let runtime_cancel = mcp_cancellation_token.clone();
            let runtime_conn = conn.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _ = runtime_cancel.cancelled() => {}
                    _ = ergatai_api::services::conversation_runtime::start(runtime_conn) => {}
                }
            });

            let delivery_handle =
                start_message_delivery_consumer(conn.clone(), mcp_cancellation_token.clone());
            let cancel_monitor = mcp_cancellation_token.clone();
            tokio::spawn(async move {
                match delivery_handle.await {
                    Ok(()) if !cancel_monitor.is_cancelled() => {
                        tracing::error!("Message delivery consumer exited unexpectedly — agent message delivery is broken.");
                    }
                    Err(e) => {
                        tracing::error!(error = %e, "Message delivery consumer panicked — agent message delivery is broken.");
                    }
                    _ => {}
                }
            });

            // Start request monitor background task (reqwatch)
            if let Some(sender) = get_message_sender() {
                let monitor = sender.request_monitor.clone();
                let cancel_monitor = mcp_cancellation_token.clone();
                tokio::spawn(async move {
                    spawn_request_monitor_with_cancel(monitor, cancel_monitor).await;
                });
                tracing::info!("✅ Request monitor (reqwatch) started");
            }

            // Initialize activity feed for dashboard
            let activity_feed = ergatai_api::api::activity::init_activity_feed();
            if let Err(e) = activity_feed.start_nats_consumers().await {
                tracing::warn!("Activity feed initialization failed: {}", e);
            } else {
                tracing::info!("✅ Activity feed started (dashboard real-time events)");
            }

            // Initialize AppContext (centralized dependency injection)
            if let Some(program) = args.collab_runtime_program.clone() {
                let config = ergatai_api::services::collab_runtime::CollabRuntimeConfig {
                    program,
                    args: args.collab_runtime_args.clone(),
                    data_dir: args.collab_runtime_data_dir.clone(),
                    // Use UUID for security tokens (244 bits entropy)
                    token: uuid::Uuid::new_v4().to_string(),
                    startup_timeout: std::time::Duration::from_secs(10),
                    request_timeout: std::time::Duration::from_secs(5),
                };
                let manager = Arc::new(
                    ergatai_api::services::collab_runtime::CollabRuntimeManager::new(config),
                );
                manager.start().await?;
                collab_runtime_manager = Some(manager);
            }

            let app_context = ergatai_api::context::AppContext::new(
                ergatai_runtime::get_agent_runtime(),
                Some(conn.clone()),
                ergatai_api::user_data_db::get_user_data_db(),
            )
            .with_collab_runtime(collab_runtime_manager.clone());

            // Get accumulator registry before moving app_context
            let accumulator_registry = app_context.accumulator_registry.clone();

            ergatai_api::user_data_db::cleanup_stale_message_tables();
            ergatai_api::context::init_app_context(app_context);
            tracing::info!("✅ AppContext initialized");

            // Turn unresolved file-lock conflicts into a readable status line
            // in the affected conversation (uses profile display names, never
            // raw agent/conversation ids).
            ergatai_api::lock_conflict_notice::install();

            // Initialize global accumulator registry and persistence callback
            ergatai_runtime::set_global_accumulator_registry(accumulator_registry);
            let persist_callback: ergatai_runtime::PersistCallback = Box::new(
                |conv_id, output_data| {
                    Box::pin(async move {
                        tracing::info!(conversation_id = %conv_id, "Persist callback invoked");
                        // Parse conversation_id from formatted String to i64
                        let conv_id_i64 = match ergatai_error::id::parse_to_i64(&conv_id) {
                            Some(id) => {
                                tracing::info!(conversation_id = %conv_id, parsed_id = id, "Successfully parsed conversation_id");
                                id
                            }
                            None => {
                                tracing::warn!(conversation_id = %conv_id, "Failed to parse conversation_id to i64");
                                0
                            }
                        };
                        ergatai_api::services::agent_output_persistence::persist_agent_output(
                            conv_id_i64,
                            output_data,
                        )
                        .await
                    })
                },
            );
            ergatai_runtime::set_global_persist_callback(persist_callback);
            let discovery_invalidate_callback: ergatai_runtime::DiscoveryInvalidateCallback =
                Box::new(|agent_id| {
                    ergatai_api::services::discovery_service::invalidate_agent(&agent_id, None);
                });
            ergatai_runtime::set_global_discovery_invalidate_callback(
                discovery_invalidate_callback,
            );
            tracing::info!("✅ Global accumulator registry and persistence callback initialized");

            // Initialize chunk buffer for out-of-turn durable events
            let chunk_buffer =
                std::sync::Arc::new(ergatai_runtime::output_accumulator::ChunkBuffer::new());
            ergatai_runtime::output_accumulator::set_global_chunk_buffer(chunk_buffer.clone());
            ergatai_runtime::output_accumulator::spawn_chunk_flush_task(
                chunk_buffer,
                mcp_cancellation_token.clone(),
            );
            tracing::info!("✅ Chunk buffer and flush task initialized");

            // Recover and dispatch initial chat prompts. This is started after
            // AppContext because a worker may need to spawn an agent.
            ergatai_api::services::initial_prompt_turns::spawn_worker(
                mcp_cancellation_token.clone(),
            );
            tracing::info!("✅ Initial prompt scheduler started");

            // Spawn agent output TTL cleanup task (bounds storage growth).
            // Runs daily; failures are logged but do not affect the main service.
            // Also cleans up expired output publisher locks to prevent memory leaks.
            let _cleanup_handle = ergatai_api::services::agent_output_cleanup::spawn_cleanup_task(
                publisher_for_cleanup,
            );

            // Spawn generic job queue worker (batched cleanup, persistence, etc.).
            let _job_queue_handle = ergatai_api::services::job_queue_worker::spawn_worker(
                mcp_cancellation_token.clone(),
            );

            // Register existing projects (from the workspace project array) so their
            // paths become lock-managed roots. This keeps the frontend's project
            // list authoritative instead of treating every workspace dir as a root.
            if let Some(permission_handler) = ergatai_api::get_permission_handler() {
                let list_result = tokio::task::spawn_blocking(|| {
                    ergatai_api::user_data_db::workspaces::list(None, None)
                })
                .await;

                match list_result {
                    Ok(Ok(workspaces)) => {
                        let mut project_count = 0usize;
                        for ws in workspaces {
                            // Still register the workspace itself for legacy paths.
                            permission_handler
                                .register_workspace(
                                    ws.workspace_id.as_i64(),
                                    ws.work_dir.clone().into(),
                                )
                                .await;

                            // Register each project path as a lock-managed root.
                            let ws_id = ws.workspace_id.as_i64();
                            let projects_result = tokio::task::spawn_blocking(move || {
                                ergatai_api::user_data_db::projects::list(ws_id)
                            })
                            .await;
                            if let Ok(Ok(projects)) = projects_result {
                                for p in projects {
                                    let pid = p.project_id.to_string();
                                    let path = std::path::PathBuf::from(&p.path);
                                    let _ = ergatai_lock::register_project_root(&pid, &path);
                                    if let Err(e) =
                                        ergatai_lock::init_file_access(&pid, &path).await
                                    {
                                        tracing::warn!(error = %e, project_id = %pid, "Failed to init file access for project");
                                    } else {
                                        project_count += 1;
                                    }
                                }
                            }
                        }
                        tracing::info!(
                            "✅ Registered {} existing project root(s) with permission handler",
                            project_count
                        );
                    }
                    Ok(Err(e)) => {
                        tracing::error!(error = %e, "Failed to list existing workspaces for permission handler registration");
                    }
                    Err(e) => {
                        tracing::error!(error = %e, "Failed to spawn blocking task for workspace listing");
                    }
                }
            }

            // File access control is now initialized per-workspace when workspaces are created.
            // The LockPermissionHandler will lazily initialize lock managers for each workspace
            // using the workspace's work_dir as the project root.
            tracing::info!("File access control will be initialized per-workspace on demand");

            // DAG recovery
            let project_root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            match DagScheduler::load_all_from_disk(project_root.clone()).await {
                Ok(schedulers) if !schedulers.is_empty() => {
                    tracing::info!("🔄 Recovering {} DAG(s) from disk...", schedulers.len());
                    for scheduler in schedulers {
                        let dag_id = scheduler.dag_id().to_string();
                        tracing::info!(dag_id = %dag_id, "Recovering DAG...");
                        if scheduler.collaboration_scope().is_some() {
                            match recover_session_dag(scheduler).await {
                                Ok(Some(activation)) => {
                                    tracing::info!(
                                        session_id = %activation.session.session.collaboration_session_id,
                                        dag_id = %activation.dag_id,
                                        submitted_nodes = activation.submitted_nodes,
                                        "✅ Collaboration session DAG recovery complete"
                                    );
                                }
                                Ok(None) => {
                                    tracing::info!(
                                        dag_id = %dag_id,
                                        "Collaboration session DAG is no longer active; skipping"
                                    );
                                }
                                Err(error) => {
                                    tracing::error!(
                                        dag_id = %dag_id,
                                        error = %error,
                                        "Failed to recover collaboration session DAG"
                                    );
                                }
                            }
                            continue;
                        }

                        if let Err(e) = scheduler.rollback_running_nodes().await {
                            tracing::warn!(dag_id = %dag_id, "Failed to rollback: {}", e);
                            continue;
                        }

                        // Check if DAG still has viable nodes after rollback
                        let status_counts = scheduler.count_nodes_by_status().await;
                        let has_viable = scheduler.has_viable_nodes().await;

                        if !has_viable {
                            tracing::warn!(
                                dag_id = %dag_id,
                                ?status_counts,
                                "⚠️ DAG has no viable nodes after recovery (all Failed/Completed/Skipped), skipping"
                            );
                            // Clean up stale state files to prevent re-loading on next restart.
                            //
                            // SECURITY: `dag_id` is user-controlled (parsed from the YAML submitted
                            // via submit_orchestration). Reject any value that could escape the
                            // `.ergatai/` directory via path traversal (.. / \ NUL). The YAML parser
                            // already trims and requires non-empty names, but defense-in-depth here
                            // protects against a malicious dag_id sneaking through a future change.
                            let ergatai_dir = project_root.join(".ergatai");
                            if dag_id.contains("..")
                                || dag_id.contains('/')
                                || dag_id.contains('\\')
                                || dag_id.contains('\0')
                            {
                                tracing::warn!(
                                    dag_id = %dag_id,
                                    "Refusing to delete DAG state files — dag_id contains path-traversal characters"
                                );
                                continue;
                            }
                            let state_file = ergatai_dir.join(format!("dag-state-{dag_id}.json"));
                            let context_file =
                                ergatai_dir.join(format!("dag-context-{dag_id}.json"));
                            if state_file.exists() {
                                if let Err(e) = tokio::fs::remove_file(&state_file).await {
                                    tracing::warn!(dag_id = %dag_id, ?state_file, "Failed to remove stale DAG state file: {}", e);
                                }
                            }
                            if context_file.exists() {
                                if let Err(e) = tokio::fs::remove_file(&context_file).await {
                                    tracing::warn!(dag_id = %dag_id, ?context_file, "Failed to remove stale DAG context file: {}", e);
                                }
                            }
                            continue;
                        }

                        match scheduler.submit_graph().await {
                            Ok(submitted) => {
                                tracing::info!(
                                    dag_id = %dag_id,
                                    resubmitted = submitted.len(),
                                    ?status_counts,
                                    "✅ DAG recovery complete"
                                );
                                set_dag_scheduler(scheduler);
                            }
                            Err(e) => {
                                tracing::error!(dag_id = %dag_id, "Failed to resubmit: {}", e);
                            }
                        }
                    }
                }
                Ok(_) => tracing::debug!("No DAG state found on disk (fresh start)"),
                Err(e) => tracing::debug!("No DAG state found on disk: {}", e),
            }
        }
        Err(e) => {
            tracing::error!("❌ Failed to initialize NATS: {}", e);
            return Err(anyhow::anyhow!("NATS initialization failed: {}", e));
        }
    };

    // Build application router
    let state = app_state_with_token(args_api_token.clone()).clone();

    // API routes
    let api_app = build_rest_app(state.clone());

    // Create a single MCP service that handles all agent IDs dynamically
    // The agent_identifier is extracted from the URL path by the MCP server
    let mcp_service = create_mcp_service(
        mcp_registry.clone(),
        peer_registry.clone(),
        mcp_cancellation_token.clone(),
        args.sse_keep_alive,
        None, // Agent ID will be determined from URL path
        mcp_session_manager.clone(),
    );

    let app = api_app
        // MCP routes: dynamic agent ID support via wildcard routing
        // /mcp/{*rest} matches all paths: /mcp, /mcp/agent-1, /mcp/agent_502816809136_000_0001, etc.
        .route_service("/mcp/{*rest}", mcp_service)
        // SECURITY: Apply auth middleware AFTER nesting MCP services.
        // Previously, MCP endpoints were mounted outside the auth layer,
        // allowing any client to impersonate any agent by connecting to
        // `/mcp/agent-N`. Now all routes (REST + MCP) require a valid
        // Bearer token when --api-token is configured.
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ));

    // Mount ACP server endpoint if enabled
    let runtime = ergatai_api::context::get_app_context()
        .agent_runtime
        .clone();
    let app = ergatai_api::api::acp_server::mount_acp_server(app, runtime);

    // SAFETY NET: convert handler panics into a 500 JSON response instead of
    // abruptly dropping the connection. Without this, a panic inside a request
    // handler closes the TCP connection with no response and clients see
    // `UND_ERR_SOCKET` "other side closed" with zero bytes read, which is
    // nearly impossible to debug from the client side.
    let app = app.layer(tower_http::catch_panic::CatchPanicLayer::custom(
        |_panic: Box<dyn std::any::Any + Send>| {
            ergatai_api::http_error::internal("panic in request handler", "request handler")
                .into_response()
        },
    ));

    let addr: SocketAddr = format!("{}:{}", args.host, args.port)
        .parse()
        .map_err(|e| anyhow::anyhow!("invalid --host '{}': {}", args.host, e))?;

    tracing::info!("API server listening on {}", addr);
    let app_with_connect_info = app.into_make_service_with_connect_info::<SocketAddr>();

    if let (Some(cert_path), Some(key_path)) = (&args.tls_cert, &args.tls_key) {
        tracing::info!("Starting HTTPS server on {}", addr);
        let tls_config = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert_path, key_path)
            .await
            .map_err(|e| anyhow::anyhow!("Failed to load TLS certificate: {}", e))?;
        axum_server::bind_rustls(addr, tls_config)
            .serve(app_with_connect_info)
            .await?;
    } else {
        tracing::info!("Starting HTTP server on {}", addr);
        let listener = tokio::net::TcpListener::bind(addr).await?;
        axum::serve(listener, app_with_connect_info).await?;
    }

    mcp_cancellation_token.cancel();
    if let Some(collab_runtime_manager) = collab_runtime_manager {
        if let Err(error) = collab_runtime_manager.shutdown().await {
            tracing::warn!(error = %error, "Failed to shut down collaboration runtime cleanly");
        }
    }

    // Cleanup embedded scripts extracted to temp directory
    ergatai_api::services::embedded_scripts::cleanup_embedded_scripts();

    Ok(())
}
