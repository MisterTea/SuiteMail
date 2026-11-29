use super::{client::connect, types::ImapConfig};
use async_imap::extensions::idle::IdleResponse;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{timeout, Instant},
};

#[derive(Clone, Default, serde::Serialize)]
pub struct Status {
    revision: u64,
    state: &'static str,
}

struct Watcher {
    status: watch::Receiver<Status>,
    task: JoinHandle<()>,
}

static WATCHERS: LazyLock<Mutex<HashMap<String, Watcher>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn start(id: String, config: ImapConfig) {
    let (sender, status) = watch::channel(Status {
        revision: 0,
        state: "connecting",
    });
    let task = tokio::spawn(async move {
        let state = watch_inbox(&config, &sender)
            .await
            .unwrap_or("disconnected");
        sender.send_modify(|status| {
            status.revision += 1;
            status.state = state;
        });
    });
    if let Some(old) = WATCHERS
        .lock()
        .unwrap()
        .insert(id, Watcher { status, task })
    {
        old.task.abort();
    }
}

pub async fn next(id: &str, revision: u64) -> Status {
    let Some(mut status) = WATCHERS
        .lock()
        .unwrap()
        .get(id)
        .map(|watcher| watcher.status.clone())
    else {
        return Status {
            revision,
            state: "stopped",
        };
    };
    let current = status.borrow_and_update().clone();
    if current.revision == revision {
        let _ = timeout(Duration::from_secs(25), status.changed()).await;
    }
    let current = status.borrow().clone();
    current
}

pub fn stop(id: &str) {
    if let Some(watcher) = WATCHERS.lock().unwrap().remove(id) {
        watcher.task.abort();
    }
}

pub fn stop_all() {
    for (_, watcher) in WATCHERS.lock().unwrap().drain() {
        watcher.task.abort();
    }
}

async fn watch_inbox(
    config: &ImapConfig,
    sender: &watch::Sender<Status>,
) -> Result<&'static str, ()> {
    let command_timeout = Duration::from_secs(30);
    let mut session = connect(config).await.map_err(|_| ())?;
    let capabilities = timeout(command_timeout, session.capabilities())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    if !capabilities.has_str("IDLE") {
        return Ok("unsupported");
    }
    timeout(command_timeout, session.examine("INBOX"))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    let mut first = true;
    loop {
        let mut idle = session.idle();
        timeout(command_timeout, idle.init())
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
        if first {
            mark_changed(sender);
            first = false;
        }
        let deadline = Instant::now() + Duration::from_secs(28 * 60);
        loop {
            let (event, _interrupt) = idle.wait();
            match tokio::time::timeout_at(deadline, event).await {
                Ok(Ok(IdleResponse::NewData(_))) => mark_changed(sender),
                Ok(Ok(IdleResponse::Timeout)) | Err(_) => break,
                _ => return Err(()),
            }
        }
        session = timeout(command_timeout, idle.done())
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
    }
}

fn mark_changed(sender: &watch::Sender<Status>) {
    sender.send_modify(|status| {
        status.revision += 1;
        status.state = "watching";
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn inbox_watch_handles_exists_and_cancellation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (send_change, change) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut lines = BufReader::new(read).lines();
            write.write_all(b"* OK ready\r\n").await.unwrap();
            for command in ["LOGIN", "CAPABILITY", "EXAMINE", "IDLE"] {
                let line = lines.next_line().await.unwrap().unwrap();
                let mut parts = line.split_whitespace();
                let tag = parts.next().unwrap();
                assert_eq!(parts.next(), Some(command));
                let response = match command {
                    "CAPABILITY" => {
                        format!("* CAPABILITY IMAP4rev1 IDLE\r\n{tag} OK capabilities\r\n")
                    }
                    "EXAMINE" => format!("* 0 EXISTS\r\n{tag} OK [READ-ONLY] examined\r\n"),
                    "IDLE" => "+ idling\r\n".into(),
                    _ => format!("{tag} OK logged in\r\n"),
                };
                write.write_all(response.as_bytes()).await.unwrap();
            }
            change.await.unwrap();
            write.write_all(b"* 1 EXISTS\r\n").await.unwrap();
            assert_eq!(lines.next_line().await.unwrap(), None);
        });
        let id = "fake-inbox-watcher";
        start(
            id.into(),
            ImapConfig {
                host: "127.0.0.1".into(),
                port,
                security: "none".into(),
                username: "user".into(),
                password: "local-fixture".into(),
                auth_method: "password".into(),
                accept_invalid_certs: false,
                trusted_certificate_der: None,
            },
        );
        let initial = timeout(Duration::from_secs(2), next(id, 0)).await.unwrap();
        assert_eq!(initial.state, "watching");
        send_change.send(()).unwrap();
        let changed = timeout(Duration::from_secs(2), next(id, initial.revision))
            .await
            .unwrap();
        assert_eq!(changed.revision, initial.revision + 1);
        stop(id);
        assert_eq!(next(id, changed.revision).await.state, "stopped");
        timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap();
    }
}
