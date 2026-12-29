use super::*;
use tokio::{
    task::JoinHandle,
    time::{sleep, timeout},
};

async fn studio(root: &Path) -> (String, JoinHandle<()>) {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();
    let app = routes_for(Service {
        root: root.into(),
        port,
        busy: Arc::default(),
    });
    let handle = tokio::spawn(async move {
        axum::serve(
            socket,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (format!("http://127.0.0.1:{port}/api/gateway"), handle)
}

const FIXTURE: &str = "INFERBENCH_TEST_GATEWAY_INSTANCE";

async fn gateway(root: &Path) -> tokio::process::Child {
    // Use a separate OS process on every test platform, with no system install,
    // no inherited terminal streams, and ephemeral ports for both listeners.
    let mut cmd = tokio::process::Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "gateway::service::tests::studio_reconnects_and_clients_keep_working_without_it",
    ])
    .env(FIXTURE, root.file_name().unwrap())
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut task = cmd.spawn().unwrap();
    timeout(Duration::from_secs(10), async {
        while control(root).unwrap().is_none() {
            assert!(task.try_wait().unwrap().is_none());
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    task
}

async fn post_json(url: &str, op: Value) -> Value {
    let response = transport()
        .unwrap()
        .post(url)
        .json(&op)
        .send()
        .await
        .unwrap();
    let code = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(code, StatusCode::OK, "{body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn studio_reconnects_and_clients_keep_working_without_it() {
    use futures_util::{StreamExt, stream};
    if let Ok(name) = std::env::var(FIXTURE) {
        let id = name.strip_prefix("inferbench-test-").unwrap();
        assert!(id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()));
        let state = std::env::temp_dir().join(name).join("state");
        super::super::serve(0, 0, state, true).await.unwrap();
        return;
    }
    // Exercise real sockets, the OS user check, the database and the relay. No
    // test registers a system task or accesses an installed service directory.
    let root = std::env::temp_dir().join(format!("inferbench-test-{}", random().unwrap()));
    fs::create_dir(&root).unwrap();
    let (url, first) = studio(&root).await;
    let inspect = json!({"action":"inspect"});
    let initial = post_json(&format!("{url}/service"), inspect.clone()).await;
    assert_eq!(initial, json!({"enabled":false,"running":false}));
    assert!(!root.join("state").exists());

    fs::write(root.join("enabled"), "startup").unwrap();
    let mut instance = gateway(&root).await;
    let secret = control(&root).unwrap().unwrap().token;
    let managed = format!("{url}/managed");
    let summary = post_json(&managed, json!({"op":"status"})).await;
    assert!(!summary.to_string().contains(&secret));
    assert_eq!(summary["readonly"], false);
    let state = post_json(&format!("{url}/service"), inspect).await;
    assert_eq!(state, json!({"enabled":true,"running":true}));
    let model_url = format!("{}/models", summary["base_url"].as_str().unwrap());
    let fixture = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let upstream = format!("http://{}/v1", fixture.local_addr().unwrap());
    let finish = Arc::new(tokio::sync::Notify::new());
    let gate = finish.clone();
    let model = tokio::spawn(async move {
        let app = Router::new().route("/v1/chat/completions", post(move || async move {
            let start = stream::iter([Ok::<_, std::io::Error>(
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n"
            )]);
            let end = stream::once(async move {
                gate.notified().await;
                Ok("data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
            });
            ([(header::CONTENT_TYPE,"text/event-stream")], Body::from_stream(start.chain(end)))
        }));
        axum::serve(fixture, app).await.unwrap();
    });
    post_json(
        &managed,
        json!({"op":"route","route":{"alias":"local","protocol":"chat",
        "targets":[{"base_url":upstream,"model":"fixture"}]}}),
    )
    .await;
    let client = post_json(
        &managed,
        json!({"op":"client","client":{"name":"app","user":"test","routes":["local"]}}),
    )
    .await;
    let http = transport().unwrap();
    for extra in [
        json!({"op":"status","port":80}),
        json!({"op":"status","admin":"fake"}),
    ] {
        assert_eq!(
            http.post(&managed)
                .json(&extra)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert!(serde_json::from_value::<Request>(json!({"action":"enable","path":"other"})).is_err());
    assert!(serde_json::from_value::<Request>(json!({"action":"unknown"})).is_err());
    fs::write(root.join("owner"), "another account").unwrap();
    assert_eq!(
        http.post(&managed)
            .json(&json!({"op":"status"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    fs::remove_file(root.join("owner")).unwrap();
    let mut stream = http
        .post(format!(
            "{}/chat/completions",
            summary["base_url"].as_str().unwrap()
        ))
        .timeout(Duration::from_secs(15))
        .bearer_auth(client["key"].as_str().unwrap())
        .json(&json!({"model":"local","messages":[{"role":"user","content":"test"}],"stream":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    assert!(stream.chunk().await.unwrap().is_some());
    first.abort();
    let _ = first.await;
    let apps = || {
        http.get(&model_url)
            .bearer_auth(client["key"].as_str().unwrap())
    };
    assert_eq!(apps().send().await.unwrap().status(), StatusCode::OK);
    finish.notify_one();
    assert!(stream.text().await.unwrap().contains("[DONE]"));
    model.abort();
    let (url, second) = studio(&root).await;
    let managed = format!("{url}/managed");
    let summary = post_json(&managed, json!({"op":"status"})).await;
    assert_eq!(summary["routes"][0]["alias"], "local");
    assert_eq!(control(&root).unwrap().unwrap().token, secret);
    instance.kill().await.unwrap();
    assert!(control(&root).unwrap().is_none());
    assert_eq!(
        http.post(&managed)
            .json(&json!({"op":"status"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let mut next = gateway(&root).await;
    assert_ne!(control(&root).unwrap().unwrap().token, secret);
    let restored = post_json(&managed, json!({"op":"status"})).await;
    assert_eq!(restored["clients"][0]["name"], "app");
    assert_eq!(restored["routes"][0]["alias"], "local");
    let restored_url = format!("{}/models", restored["base_url"].as_str().unwrap());
    assert_eq!(
        http.get(restored_url)
            .bearer_auth(client["key"].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    next.kill().await.unwrap();
    second.abort();
    drop(http);
    let _ = second.await;
    for _ in 0..50 {
        if fs::remove_dir_all(&root).is_ok() {
            return;
        }
        sleep(Duration::from_millis(20)).await;
    }
    panic!("Test gateway did not release its data directory");
}
