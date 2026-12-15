use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{dns, header, redirect, Client, Url};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tokio::sync::{OnceCell, Semaphore};

const MAX_BYTES: usize = 5 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(12);
static CLIENT: OnceCell<Client> = OnceCell::const_new();
static DOWNLOADS: Semaphore = Semaphore::const_new(4);

pub async fn fetch_http_image(source: &str) -> Result<String, String> {
    let url = Url::parse(source).map_err(|_| "Invalid email image URL")?;
    if url.scheme() != "http" || !allowed_url(&url) {
        return Err("Invalid HTTP email image URL".into());
    }

    tokio::time::timeout(TIMEOUT, download(url))
        .await
        .map_err(|_| "Email image request timed out")?
}

async fn download(url: Url) -> Result<String, String> {
    let _permit = DOWNLOADS
        .acquire()
        .await
        .map_err(|_| "Email image download unavailable")?;
    let client = CLIENT
        .get_or_try_init(|| async {
            Client::builder()
                .no_proxy()
                .referer(false)
                .dns_resolver(Arc::new(PublicDns))
                .redirect(redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() > 5 || !allowed_url(attempt.url()) {
                        return attempt.error("Invalid email image redirect");
                    }
                    attempt.follow()
                }))
                .build()
        })
        .await
        .map_err(|_| "Could not initialize email image client")?;

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "Email image request failed")?;
    if !response.status().is_success() {
        return Err(format!(
            "Email image returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let mime = raster_mime(
        response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
    )
    .ok_or("Unsupported HTTP email image type")?;
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BYTES as u64)
    {
        return Err("HTTP email image exceeds size limit".into());
    }

    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Email image download failed")?
    {
        if body.len() + chunk.len() > MAX_BYTES {
            return Err("HTTP email image exceeds size limit".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(body)))
}

fn raster_mime(content_type: Option<&str>) -> Option<&'static str> {
    match content_type?
        .split(';')
        .next()?
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/gif" => Some("image/gif"),
        "image/webp" => Some("image/webp"),
        "image/avif" => Some("image/avif"),
        "image/bmp" => Some("image/bmp"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("image/x-icon"),
        _ => None,
    }
}

fn allowed_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    // The HTTP client bypasses DNS for literal addresses.
    url.host_str().is_some_and(|host| {
        host.trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .map_or(true, public_ip)
    })
}

struct PublicDns;

impl dns::Resolve for PublicDns {
    fn resolve(&self, name: dns::Name) -> dns::Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|address| public_ip(address.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "No public email image host address",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as dns::Addrs)
        })
    }
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !matches!(
                    (a, b, c),
                    (0 | 224..=255, _, _) | (100, 64..=127, _) | (192, 0, 0) | (198, 18 | 19, _)
                )
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            // Public unicast, excluding protocol assignments, 6to4 and documentation ranges.
            matches!(a, 0x2000..=0x3fff)
                && !matches!((a, b), (0x2001, 0..=0x1ff | 0xdb8) | (0x2002 | 0x3fff, _))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_local_addresses_and_credentials_before_connecting() {
        for source in [
            "http://127.1/image.png",
            "http://10.0.0.1/image.png",
            "http://[::ffff:192.168.1.1]/image.png",
            "http://[fd00::1]/image.png",
            "http://user:password@example.com/image.png",
            "https://example.com/image.png",
        ] {
            assert_eq!(
                fetch_http_image(source).await,
                Err("Invalid HTTP email image URL".into())
            );
        }
        assert!(allowed_url(
            &Url::parse("http://8.8.8.8/image.png").unwrap()
        ));
        assert!(allowed_url(
            &Url::parse("https://example.com/image.png").unwrap()
        ));
    }

    #[test]
    fn only_accepts_supported_raster_types() {
        assert_eq!(
            raster_mime(Some("image/PNG; charset=binary")),
            Some("image/png")
        );
        assert_eq!(raster_mime(Some("image/svg+xml")), None);
        assert_eq!(raster_mime(Some("text/html")), None);
    }
}
