//! Trojan 协议（RFC 风格）：TLS 内的"密码 + 目标 + CRLF"，之后是裸流量。
//! 密码 = hex(SHA224(password))，56 字符。
use sha2::{Digest, Sha224};
use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const CMD_CONNECT: u8 = 0x01;
pub const CMD_UDP: u8 = 0x03;

/// hex(sha224(password))，Trojan 规范要求的身份串
pub fn hex_password(pw: &str) -> String {
    let mut h = Sha224::new();
    h.update(pw.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

/// 目标地址（域名/IPv4/IPv6 + 端口）
#[derive(Clone, Debug, PartialEq)]
pub enum Addr {
    V4([u8; 4], u16),
    V6([u8; 16], u16),
    Dom(String, u16),
}

impl Addr {
    /// 编码成 Trojan 的 ATYP + ADDR + PORT
    pub fn encode(&self, out: &mut Vec<u8>) {
        match self {
            Addr::V4(ip, port) => {
                out.push(0x01);
                out.extend_from_slice(ip);
                out.extend_from_slice(&port.to_be_bytes());
            }
            Addr::V6(ip, port) => {
                out.push(0x04);
                out.extend_from_slice(ip);
                out.extend_from_slice(&port.to_be_bytes());
            }
            Addr::Dom(d, port) => {
                out.push(0x03);
                out.push(d.len() as u8);
                out.extend_from_slice(d.as_bytes());
                out.extend_from_slice(&port.to_be_bytes());
            }
        }
    }

    pub fn from_ip(ip: std::net::IpAddr, port: u16) -> Self {
        match ip {
            std::net::IpAddr::V4(v4) => Addr::V4(v4.octets(), port),
            std::net::IpAddr::V6(v6) => Addr::V6(v6.octets(), port),
        }
    }

    /// 解析 SOCKS 风格的 ATYP+ADDR+PORT（用于 UDP 回包）
    pub fn parse(buf: &[u8]) -> io::Result<(Addr, usize)> {
        match buf.first() {
            Some(0x01) if buf.len() >= 7 => {
                let ip = [buf[1], buf[2], buf[3], buf[4]];
                let port = u16::from_be_bytes([buf[5], buf[6]]);
                Ok((Addr::V4(ip, port), 7))
            }
            Some(0x04) if buf.len() >= 19 => {
                let mut ip = [0u8; 16];
                ip.copy_from_slice(&buf[1..17]);
                let port = u16::from_be_bytes([buf[17], buf[18]]);
                Ok((Addr::V6(ip, port), 19))
            }
            Some(0x03) if buf.len() >= 2 => {
                let n = buf[1] as usize;
                if buf.len() < 2 + n + 2 {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "addr truncated"));
                }
                let d = String::from_utf8_lossy(&buf[2..2 + n]).to_string();
                let port = u16::from_be_bytes([buf[2 + n], buf[2 + n + 1]]);
                Ok((Addr::Dom(d, port), 2 + n + 2))
            }
            _ => Err(io::Error::new(io::ErrorKind::InvalidData, "bad atyp")),
        }
    }
}

/// 写 CONNECT 握手头
pub async fn send_connect<W: AsyncWriteExt + Unpin>(w: &mut W, hash: &str, dst: &Addr) -> io::Result<()> {
    let mut buf = Vec::with_capacity(80);
    buf.extend_from_slice(hash.as_bytes());
    buf.extend_from_slice(b"\r\n");
    buf.push(CMD_CONNECT);
    dst.encode(&mut buf);
    buf.extend_from_slice(b"\r\n");
    w.write_all(&buf).await
}

/// 写 UDP associate 头（Trojan UDP 先要一个 CMD_UDP 的引导请求）
pub async fn send_udp_associate<W: AsyncWriteExt + Unpin>(w: &mut W, hash: &str, dst: &Addr) -> io::Result<()> {
    let mut buf = Vec::with_capacity(80);
    buf.extend_from_slice(hash.as_bytes());
    buf.extend_from_slice(b"\r\n");
    buf.push(CMD_UDP);
    dst.encode(&mut buf);
    buf.extend_from_slice(b"\r\n");
    w.write_all(&buf).await
}

/// 一个 UDP 数据报的帧格式：ATYP+ADDR+PORT+LEN+CRLF+PAYLOAD
pub fn udp_frame(dst: &Addr, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 32);
    dst.encode(&mut out);
    out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(payload);
    out
}

/// 从流里读一帧 UDP 回包 → (来源, 载荷)
pub async fn read_udp_frame<R: AsyncReadExt + Unpin>(r: &mut R) -> io::Result<(Addr, Vec<u8>)> {
    let mut head = [0u8; 1];
    r.read_exact(&mut head).await?; // ATYP
    let mut rest = Vec::with_capacity(64);
    rest.push(head[0]);
    // 先读到固定长度（v4=6, v6=18, dom=1+n+2）
    let need = match head[0] {
        0x01 => 6,
        0x04 => 18,
        0x03 => {
            let mut l = [0u8; 1];
            r.read_exact(&mut l).await?;
            rest.push(l[0]);
            1 + l[0] as usize + 2
        }
        _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "bad atyp")),
    };
    let mut tmp = vec![0u8; need - if head[0] == 0x03 { 1 } else { 0 }];
    r.read_exact(&mut tmp).await?;
    rest.extend_from_slice(&tmp);
    let (addr, _) = Addr::parse(&rest)?;
    // LEN(2) + CRLF(2)
    let mut tail = [0u8; 4];
    r.read_exact(&mut tail).await?;
    if &tail[2..] != b"\r\n" {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad frame"));
    }
    let len = u16::from_be_bytes([tail[0], tail[1]]) as usize;
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).await?;
    Ok((addr, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_is_hex_sha224() {
        // Trojan 规范：56 个十六进制字符
        let h = hex_password("password");
        assert_eq!(h.len(), 56);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        // 已知向量：sha224("password")
        assert_eq!(&h[..8], "d63dc919");
    }

    #[test]
    fn addr_roundtrip() {
        for a in [
            Addr::V4([1, 2, 3, 4], 443),
            Addr::Dom("example.com".into(), 80),
            Addr::V6([0x20, 0x01, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1], 8443),
        ] {
            let mut v = Vec::new();
            a.encode(&mut v);
            let (b, n) = Addr::parse(&v).unwrap();
            assert_eq!(a, b);
            assert_eq!(n, v.len());
        }
    }

    #[test]
    fn udp_frame_layout() {
        let f = udp_frame(&Addr::V4([8, 8, 8, 8], 53), b"hi");
        // ATYP(1)+IP(4)+PORT(2)+LEN(2)+CRLF(2)+payload
        assert_eq!(f.len(), 1 + 4 + 2 + 2 + 2 + 2);
        assert_eq!(&f[f.len() - 2..], b"hi");
    }
}
