//! sbproxy —— 极简透明代理内核（替代 sing-box 数据面）
//!
//! 设计取舍（为什么它能这么小）：
//!   * 不做 TUN、不做用户态 TCP 栈、不做 fakeip、不做规则引擎
//!     —— 转发交给内核（iptables REDIRECT/TPROXY + ipset 国内网段直连），
//!        我们只负责"取原始目的地 → Trojan 加密 → 双向搬运"
//!   * 只实现一个协议（Trojan over TLS）：你的节点就是 Trojan，
//!     不需要 VLESS/Hysteria2/TUIC 那 90% 的代码
//!   * DNS 走 Trojan 的 UDP 隧道（CMD_UDP），天然免疫本地投毒，也就不需要 fakeip
//!
//! 用法（Android 上由 sbctl 拉起）：
//!   sbproxy --server 1.2.3.4:5556 --password xxx [--sni host] [--insecure]
//!           --tcp-listen 17890 [--dns-listen 17891] [--mode tproxy|redirect]

mod trojan;

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::time::timeout;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

use trojan::{hex_password, read_udp_frame, send_connect, send_udp_associate, udp_frame, Addr};

// ---------------------------------------------------------------- 配置
#[derive(Clone, Debug)]
struct Config {
    server: String,          // host:port
    password: String,
    sni: Option<String>,
    insecure: bool,
    tcp_listen: u16,
    dns_listen: Option<u16>,
    dns_upstream: SocketAddr,
    mode: Mode,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    /// TPROXY：accept 到的 socket 本地地址就是原始目的地址
    Tproxy,
    /// REDIRECT：需要用 SO_ORIGINAL_DST 取回目的地址
    Redirect,
}

fn parse_args() -> Result<Config, String> {
    let mut cfg = Config {
        server: String::new(),
        password: String::new(),
        sni: None,
        insecure: false,
        tcp_listen: 17890,
        dns_listen: None,
        dns_upstream: SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 53),
        mode: Mode::Tproxy,
    };
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0usize;
    // 取下一个参数（避免闭包借用冲突）
    macro_rules! val {
        ($key:expr) => {
            args.get(i + 1).cloned().ok_or_else(|| format!("{} 缺少参数", $key))?
        };
    }
    while i < args.len() {
        let key = args[i].clone();
        match key.as_str() {
            "--server" => { cfg.server = val!(key); i += 2; }
            "--password" => { cfg.password = val!(key); i += 2; }
            "--sni" => { cfg.sni = Some(val!(key)); i += 2; }
            "--insecure" => { cfg.insecure = true; i += 1; }
            "--tcp-listen" => { cfg.tcp_listen = val!(key).parse().map_err(|_| "tcp-listen 非法")?; i += 2; }
            "--dns-listen" => { cfg.dns_listen = Some(val!(key).parse().map_err(|_| "dns-listen 非法")?); i += 2; }
            "--dns-upstream" => { cfg.dns_upstream = val!(key).parse().map_err(|_| "dns-upstream 非法")?; i += 2; }
            "--mode" => {
                cfg.mode = match val!(key).as_str() {
                    "tproxy" => Mode::Tproxy,
                    "redirect" => Mode::Redirect,
                    _ => return Err("mode 只能是 tproxy / redirect".into()),
                };
                i += 2;
            }
            "--version" => { println!("sbproxy {}", env!("CARGO_PKG_VERSION")); std::process::exit(0); }
            other => return Err(format!("未知参数: {}", other)),
        }
    }
    if cfg.server.is_empty() || cfg.password.is_empty() {
        return Err("必须提供 --server 和 --password".into());
    }
    Ok(cfg)
}

// ---------------------------------------------------------------- TLS
fn tls_connector(insecure: bool) -> TlsConnector {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut cc = ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    if insecure {
        // 与 sing-box 的 insecure:true 等价：跳过证书校验（节点常用自签）
        cc.dangerous().set_certificate_verifier(Arc::new(NoVerify));
    }
    TlsConnector::from(Arc::new(cc))
}

#[derive(Debug)]
struct NoVerify;

impl tokio_rustls::rustls::client::danger::ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _end_entity: &tokio_rustls::rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[tokio_rustls::rustls::pki_types::CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: tokio_rustls::rustls::pki_types::UnixTime,
    ) -> Result<tokio_rustls::rustls::client::danger::ServerCertVerified, tokio_rustls::rustls::Error>
    {
        Ok(tokio_rustls::rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &tokio_rustls::rustls::pki_types::CertificateDer<'_>,
        _dss: &tokio_rustls::rustls::DigitallySignedStruct,
    ) -> Result<tokio_rustls::rustls::client::danger::HandshakeSignatureValid, tokio_rustls::rustls::Error>
    {
        Ok(tokio_rustls::rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &tokio_rustls::rustls::pki_types::CertificateDer<'_>,
        _dss: &tokio_rustls::rustls::DigitallySignedStruct,
    ) -> Result<tokio_rustls::rustls::client::danger::HandshakeSignatureValid, tokio_rustls::rustls::Error>
    {
        Ok(tokio_rustls::rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<tokio_rustls::rustls::SignatureScheme> {
        tokio_rustls::rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// 建一条到节点的 Trojan TLS 连接
async fn dial_trojan(cfg: &Config, connector: &TlsConnector) -> io::Result<tokio_rustls::client::TlsStream<TcpStream>> {
    let tcp = timeout(Duration::from_secs(10), TcpStream::connect(&cfg.server))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "连接节点超时"))??;
    tcp.set_nodelay(true).ok();
    let host: String = cfg
        .sni
        .clone()
        .unwrap_or_else(|| cfg.server.rsplit_once(':').map(|x| x.0).unwrap_or("").to_string());
    let sni = ServerName::try_from(host)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "SNI 非法"))?;
    let hs = timeout(Duration::from_secs(10), connector.connect(sni, tcp))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "TLS 握手超时"))?;
    hs
}

// ---------------------------------------------------------------- 取原始目的地
#[cfg(target_os = "android")]
mod orig {
    use super::*;
    use std::os::fd::AsRawFd;

    const SO_ORIGINAL_DST: i32 = 80;
    const IP6T_SO_ORIGINAL_DST: i32 = 80;

    /// REDIRECT 场景：从 socket 里取回被 DNAT 之前的目的地址
    pub fn from_redirect(stream: &TcpStream) -> io::Result<SocketAddr> {
        let fd = stream.as_raw_fd();
        // 先按 IPv4 取
        let mut sa: libc::sockaddr_in = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
        let r = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_IP,
                SO_ORIGINAL_DST,
                &mut sa as *mut _ as *mut libc::c_void,
                &mut len,
            )
        };
        if r == 0 && sa.sin_family as i32 == libc::AF_INET {
            let ip = Ipv4Addr::from(u32::from_be(sa.sin_addr.s_addr));
            return Ok(SocketAddr::new(IpAddr::V4(ip), u16::from_be(sa.sin_port)));
        }
        // 再按 IPv6 取
        let mut sa6: libc::sockaddr_in6 = unsafe { std::mem::zeroed() };
        let mut len6 = std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t;
        let r6 = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_IPV6,
                IP6T_SO_ORIGINAL_DST,
                &mut sa6 as *mut _ as *mut libc::c_void,
                &mut len6,
            )
        };
        if r6 == 0 {
            let ip = std::net::Ipv6Addr::from(sa6.sin6_addr.s6_addr);
            return Ok(SocketAddr::new(IpAddr::V6(ip), u16::from_be(sa6.sin6_port)));
        }
        Err(io::Error::new(io::ErrorKind::Other, "取原始目的地失败"))
    }
}

// 非 Android（容器/CI 里跑测试）退化：用本地地址，保证能编译与自测
#[cfg(not(target_os = "android"))]
mod orig {
    use super::*;
    pub fn from_redirect(stream: &TcpStream) -> io::Result<SocketAddr> {
        stream.local_addr()
    }
}

async fn dst_of(stream: &TcpStream, mode: Mode) -> io::Result<SocketAddr> {
    match mode {
        // TPROXY：socket 的本地地址就是原始目的地址
        Mode::Tproxy => stream.local_addr(),
        Mode::Redirect => orig::from_redirect(stream),
    }
}

// ---------------------------------------------------------------- TCP
async fn handle_tcp(cfg: Arc<Config>, connector: TlsConnector, stream: TcpStream) -> io::Result<()> {
    let dst = dst_of(&stream, cfg.mode).await?;
    let mut tls = dial_trojan(&cfg, &connector).await?;
    send_connect(&mut tls, &hex_password(&cfg.password), &Addr::from_ip(dst.ip(), dst.port())).await?;
    stream.set_nodelay(true).ok();
    let mut stream = stream;
    tokio::io::copy_bidirectional(&mut tls, &mut stream).await?;
    Ok(())
}

// ---------------------------------------------------------------- DNS over Trojan
async fn handle_dns(cfg: Arc<Config>, connector: TlsConnector, sock: Arc<UdpSocket>) {
    let mut buf = vec![0u8; 1500];
    loop {
        let (n, peer) = match sock.recv_from(&mut buf).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let query = buf[..n].to_vec();
        let cfg = cfg.clone();
        let connector = connector.clone();
        let sock = sock.clone();
        tokio::spawn(async move {
            if let Some(resp) = dns_query(&cfg, &connector, &query).await {
                let _ = sock.send_to(&resp, peer).await;
            }
        });
    }
}

async fn dns_query(cfg: &Config, connector: &TlsConnector, query: &[u8]) -> Option<Vec<u8>> {
    let mut tls = dial_trojan(cfg, connector).await.ok()?;
    let hash = hex_password(&cfg.password);
    let up = Addr::from_ip(cfg.dns_upstream.ip(), cfg.dns_upstream.port());
    send_udp_associate(&mut tls, &hash, &up).await.ok()?;
    tls.write_all(&udp_frame(&up, query)).await.ok()?;
    let (_, payload) = timeout(Duration::from_secs(5), read_udp_frame(&mut tls)).await.ok()?.ok()?;
    Some(payload)
}

// ---------------------------------------------------------------- main
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> io::Result<()> {
    let cfg = match parse_args() {
        Ok(c) => Arc::new(c),
        Err(e) => {
            eprintln!("sbproxy: {}\n用法: sbproxy --server host:port --password xxx [--sni h] [--insecure] [--tcp-listen 17890] [--dns-listen 17891] [--mode tproxy|redirect]", e);
            std::process::exit(2);
        }
    };
    let connector = tls_connector(cfg.insecure);
    eprintln!(
        "sbproxy {} | 节点 {} | 模式 {:?} | tcp {} | dns {:?}",
        env!("CARGO_PKG_VERSION"),
        cfg.server,
        cfg.mode,
        cfg.tcp_listen,
        cfg.dns_listen
    );

    // DNS（可选）
    if let Some(dport) = cfg.dns_listen {
        let sock = Arc::new(UdpSocket::bind(("127.0.0.1", dport)).await?);
        let c = cfg.clone();
        let conn = connector.clone();
        tokio::spawn(async move { handle_dns(c, conn, sock).await });
        eprintln!("sbproxy: DNS 监听 127.0.0.1:{} → {}", dport, cfg.dns_upstream);
    }

    // TCP 透明转发
    let listener = TcpListener::bind(("127.0.0.1", cfg.tcp_listen)).await?;
    eprintln!("sbproxy: TCP 监听 127.0.0.1:{}", cfg.tcp_listen);
    loop {
        let (stream, _peer) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let cfg = cfg.clone();
        let conn = connector.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_tcp(cfg, conn, stream).await {
                // 单连接失败不影响整体（App 会自己重试/回落）
                if e.kind() != io::ErrorKind::BrokenPipe {
                    eprintln!("sbproxy: {}", e);
                }
            }
        });
    }
}
