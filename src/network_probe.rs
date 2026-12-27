use anyhow::{Context, Result, ensure};
use clap::Args as ClapArgs;
use reqwest::Url;
use serde::Serialize;
use std::{
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpStream, lookup_host},
    time::timeout,
};

#[derive(ClapArgs)]
pub struct Args {
    /// Send one direct, unauthenticated HEAD request to this HTTP or HTTPS URL.
    #[arg(long)]
    url: Url,
    /// Overall time limit in seconds, including DNS and TLS.
    #[arg(long, default_value_t = 10, value_parser = clap::value_parser!(u64).range(1..=300))]
    timeout: u64,
}

#[derive(Serialize)]
struct Probe {
    dns_ms: Option<f64>,
    tcp_connect_ms: f64,
    tls_ms: Option<f64>,
    #[serde(flatten)]
    response: Head,
}

#[derive(Serialize)]
struct Head {
    /// Time to write and flush the request headers to the local transport.
    request_header_write_ms: f64,
    /// From flush completion to the first response bytes observed by the client.
    wait_first_byte_ms: f64,
    /// From those first bytes through complete response headers.
    receive_headers_ms: f64,
    http_status: u16,
}

fn ms(start: Instant, end: Instant) -> f64 {
    (end - start).as_secs_f64() * 1000.
}

async fn head(mut stream: impl AsyncRead + AsyncWrite + Unpin, request: &str) -> Result<Head> {
    let start = Instant::now();
    stream
        .write_all(request.as_bytes())
        .await
        .context("write probe request headers")?;
    stream
        .flush()
        .await
        .context("flush probe request headers")?;
    let sent = Instant::now();
    let mut first = None;
    let mut total = 0;
    let mut buffered = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        let read = stream
            .read(&mut chunk)
            .await
            .context("read probe response headers")?;
        let at = Instant::now();
        ensure!(read > 0, "probe response ended before complete headers");
        let first = *first.get_or_insert(at);
        total += read;
        ensure!(total <= 64 * 1024, "probe response headers exceed 64 KiB");
        buffered.extend_from_slice(&chunk[..read]);
        while let Some(end) = buffered.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            let status = buffered[..end]
                .split(|byte| *byte == b'\r')
                .next()
                .unwrap_or_default();
            let status = std::str::from_utf8(status).context("invalid probe response status")?;
            let mut parts = status.splitn(3, ' ');
            ensure!(
                matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1")),
                "expected an HTTP/1.x response to HEAD"
            );
            let http_status = parts
                .next()
                .filter(|s| s.len() == 3 && s.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|status| (100..=599).contains(status))
                .context("invalid probe response status")?;
            ensure!(http_status != 101, "unexpected protocol upgrade");
            if http_status >= 200 {
                return Ok(Head {
                    request_header_write_ms: ms(start, sent),
                    wait_first_byte_ms: ms(sent, first),
                    receive_headers_ms: ms(first, at),
                    http_status,
                });
            }
            buffered.drain(..end + 4);
        }
    }
}

async fn probe(url: &Url) -> Result<Probe> {
    let https = url.scheme() == "https";
    ensure!(
        https || url.scheme() == "http",
        "probe requires an HTTP or HTTPS URL"
    );
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "probe URL must omit credentials"
    );
    let host = url.host_str().context("probe URL requires a host")?;
    let port = url
        .port_or_known_default()
        .context("probe URL requires a port")?;
    let authority = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    };
    let request = format!("HEAD {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    let (addresses, dns_ms) = match host.parse::<IpAddr>() {
        Ok(ip) => (vec![SocketAddr::new(ip, port)], None),
        Err(_) => {
            let start = Instant::now();
            let addresses = lookup_host((host, port))
                .await
                .context("resolve probe hostname")?;
            let dns_ms = ms(start, Instant::now());
            (addresses.collect(), Some(dns_ms))
        }
    };
    let start = Instant::now();
    let stream = TcpStream::connect(addresses.as_slice())
        .await
        .context("connect probe TCP socket")?;
    let tcp_connect_ms = ms(start, Instant::now());
    stream
        .set_nodelay(true)
        .context("configure probe TCP socket")?;

    let (tls_ms, response) = if https {
        let connector = native_tls::TlsConnector::new().context("initialize platform TLS")?;
        let connector = tokio_native_tls::TlsConnector::from(connector);
        let start = Instant::now();
        let stream = connector
            .connect(host, stream)
            .await
            .context("probe TLS handshake")?;
        let tls_ms = ms(start, Instant::now());
        (Some(tls_ms), head(stream, &request).await?)
    } else {
        (None, head(stream, &request).await?)
    };
    Ok(Probe {
        dns_ms,
        tcp_connect_ms,
        tls_ms,
        response,
    })
}

pub async fn run(args: Args) -> Result<()> {
    let result = timeout(Duration::from_secs(args.timeout), probe(&args.url))
        .await
        .context("network probe timed out")??;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn measures_direct_head_with_interim_headers() -> Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await?;
            let request = format!(
                "HEAD /model?test=1 HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
            );
            let mut received = vec![0; request.len()];
            stream.read_exact(&mut received).await?;
            assert_eq!(received, request.as_bytes());
            stream
                .write_all(b"HTTP/1.1 103 Early Hints\r\n\r\n")
                .await?;
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await
        });
        let url = Url::parse(&format!("http://{address}/model?test=1#skipped"))?;
        let result = timeout(Duration::from_secs(5), probe(&url)).await??;
        server.await??;
        assert_eq!(result.response.http_status, 204);
        assert!(result.dns_ms.is_none());
        assert!(result.tls_ms.is_none());
        assert!(result.tcp_connect_ms >= 0.);
        assert!(result.response.request_header_write_ms >= 0.);
        assert!(result.response.wait_first_byte_ms >= 0.);
        assert!(result.response.receive_headers_ms >= 0.);
        Ok(())
    }

    #[tokio::test]
    async fn rejects_url_credentials_before_connecting() -> Result<()> {
        let url = Url::parse("http://user:secret@127.0.0.1:1/")?;
        assert_eq!(
            probe(&url).await.err().unwrap().to_string(),
            "probe URL must omit credentials"
        );
        Ok(())
    }
}
