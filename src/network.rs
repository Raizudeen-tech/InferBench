//! Per-request timings on the normal reqwest transport.
use hyper_util::client::legacy::connect::{Connection, HttpInfo, dns::GaiResolver};
use reqwest::{
    ClientBuilder, Response,
    dns::{Addrs, Name, Resolve, Resolving},
};
use std::{
    cell::{Cell, RefCell},
    future::Future,
    net::SocketAddr,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tower_layer::Layer;
use tower_service::Service;

#[path = "network_probe.rs"]
pub mod probe;

#[derive(Default)]
pub struct Timing {
    pub connection_reused: Option<bool>,
    pub connect: Option<f64>,
    pub dns: Option<f64>,
    pub tcp_connect: Option<f64>,
}

#[derive(Clone, Copy, Default)]
struct DnsTiming {
    elapsed: Duration,
    finished: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Socket {
    local: SocketAddr,
    remote: SocketAddr,
}

impl From<&HttpInfo> for Socket {
    fn from(info: &HttpInfo) -> Self {
        Self {
            local: info.local_addr(),
            remote: info.remote_addr(),
        }
    }
}

struct Attempt {
    socket: Option<Socket>,
    elapsed: Duration,
    dns: DnsTiming,
    after_dns: Duration,
    proxied: bool,
}

tokio::task_local! {
    static ATTEMPTS: RefCell<Vec<Attempt>>;
    static DNS: Cell<DnsTiming>;
}

fn ms(elapsed: Duration) -> f64 {
    elapsed.as_secs_f64() * 1000.
}

fn selected_transport(response: &Response, attempts: &[Attempt]) -> Timing {
    let Some(socket) = response.extensions().get::<HttpInfo>().map(Socket::from) else {
        return Timing::default();
    };
    // The pool can provide a ready socket while a speculative connection is
    // underway. Only attribute timings from the connector for the actual socket.
    if let Some(attempt) = attempts.iter().rev().find(|a| a.socket == Some(socket)) {
        return Timing {
            connection_reused: Some(false),
            connect: Some(ms(attempt.elapsed)),
            dns: attempt.dns.finished.map(|_| ms(attempt.dns.elapsed)),
            tcp_connect: (response.url().scheme() == "http" && !attempt.proxied)
                .then(|| ms(attempt.after_dns)),
        };
    }
    Timing {
        connection_reused: attempts.iter().all(|a| a.socket.is_some()).then_some(true),
        ..Timing::default()
    }
}

/// Observe a request executing on a client built with `instrument`.
pub async fn observe(
    request: impl Future<Output = reqwest::Result<Response>>,
) -> (reqwest::Result<Response>, Timing) {
    ATTEMPTS
        .scope(RefCell::new(Vec::new()), async move {
            let response = request.await;
            let timing = response.as_ref().ok().map_or_else(Timing::default, |r| {
                ATTEMPTS.with(|attempts| selected_transport(r, &attempts.borrow()))
            });
            (response, timing)
        })
        .await
}

struct Resolver;
impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            // Delegate to the same OS getaddrinfo resolver reqwest uses by default.
            let start = Instant::now();
            let addresses = GaiResolver::new().call(name.as_str().parse()?).await?;
            let finished = Instant::now();
            let _ = DNS.try_with(|cell| {
                let mut timing = cell.get();
                timing.elapsed += finished - start;
                timing.finished = Some(finished);
                cell.set(timing);
            });
            Ok(Box::new(addresses) as Addrs)
        })
    }
}

#[derive(Clone)]
struct Trace;
#[derive(Clone)]
struct Connector<S>(S);
impl<S> Layer<S> for Trace {
    type Service = Connector<S>;
    fn layer(&self, service: S) -> Self::Service {
        Connector(service)
    }
}
impl<S, T> Service<T> for Connector<S>
where
    S: Service<T>,
    S::Response: Connection,
    S::Future: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.0.poll_ready(cx)
    }

    fn call(&mut self, target: T) -> Self::Future {
        let start = Instant::now();
        let future = self.0.call(target);
        Box::pin(DNS.scope(Cell::new(DnsTiming::default()), async move {
            let result = future.await;
            let finished = Instant::now();
            if let Ok(connection) = &result {
                let _ = ATTEMPTS.try_with(|attempts| {
                    let connected = connection.connected();
                    let mut extras = Default::default();
                    connected.get_extras(&mut extras);
                    let dns = DNS.with(Cell::get);
                    attempts.borrow_mut().push(Attempt {
                        socket: extras.get::<HttpInfo>().map(Socket::from),
                        elapsed: finished - start,
                        after_dns: finished - dns.finished.unwrap_or(start),
                        dns,
                        proxied: connected.is_proxied(),
                    });
                });
            }
            result
        }))
    }
}

pub fn instrument(builder: ClientBuilder) -> ClientBuilder {
    builder
        .dns_resolver(Arc::new(Resolver))
        .connector_layer(Trace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::measure_mode;
    use axum::{Router, http::header, routing::post};
    use reqwest::{Client, Url};

    #[tokio::test]
    async fn reports_dns_tcp_and_pooled_requests_separately() -> anyhow::Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let app = Router::new().route(
            "/chat",
            post(|| async {
                (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n",
                        "data: [DONE]\n\n"
                    ),
                )
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let client = instrument(Client::builder())
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        let url = Url::parse(&format!("http://localhost:{port}/chat"))?;
        let origin = Instant::now();
        let fresh = measure_mode(&client, &url, b"{}".to_vec(), origin, false, true, false).await;
        let pooled = measure_mode(&client, &url, b"{}".to_vec(), origin, false, true, false).await;
        server.abort();

        assert_eq!(fresh.status, "ok");
        assert_eq!(fresh.connection_reused, Some(false));
        let connect = fresh.connect_ms.expect("selected connector observation");
        assert!(fresh.dns_ms.is_some());
        assert!(fresh.dns_ms.unwrap() + fresh.tcp_connect_ms.unwrap() <= connect + 0.0001);
        assert_eq!(
            fresh.ttft_after_connect_ms,
            Some(fresh.ttft().unwrap() - connect)
        );
        assert_eq!(
            fresh.send_wait_ms,
            Some(fresh.headers_ms.unwrap() - connect)
        );
        assert!(fresh.headers_to_body_ms.unwrap() >= 0.);
        assert!(fresh.receive_ms.unwrap() >= 0.);
        assert_eq!(fresh.sent_bytes, 2);
        assert_eq!(pooled.status, "ok");
        assert_eq!(pooled.connection_reused, Some(true));
        assert!(pooled.connect_ms.is_none());
        assert!(pooled.dns_ms.is_none());
        assert!(pooled.tcp_connect_ms.is_none());
        assert_eq!(pooled.ttft_after_connect_ms, pooled.ttft());
        Ok(())
    }
}
