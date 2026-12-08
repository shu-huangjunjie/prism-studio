//! 用 Windows 自带的 WinHTTP 发 HTTPS 请求：走系统证书和系统代理（与浏览器、Codex 一致），
//! 不需要额外的网络库。只用于查询账号额度和刷新 token 这类小请求。
//!
//! 进程内复用单个线程安全的 WinHTTP Session，并开启 HTTP/2 与自动压缩解压，
//! 避免每次请求都重复做代理自动探测与完整 TCP/TLS 握手。

/// 发请求的函数签名；测试里替换成假的实现。
pub type HttpFn<'a> = dyn Fn(&str, &str, &[(&str, &str)], Option<&[u8]>) -> Result<HttpResponse, String> + 'a;

pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
}

fn split_url(url: &str) -> Result<(bool, &str, u16, String), String> {
    let (is_https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("只支持 http 或 https 地址".into());
    };
    let (authority, path) = match rest.find(['/', '?']) {
        Some(i) if rest.as_bytes()[i] == b'/' => (&rest[..i], rest[i..].to_string()),
        Some(i) => (&rest[..i], format!("/{}", &rest[i..])),
        None => (rest, "/".to_string()),
    };
    if authority.is_empty() {
        return Err("请求地址缺少主机名".into());
    }
    let default_port = if is_https { 443 } else { 80 };
    let (host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let end = after_bracket.find(']').ok_or_else(|| "无效的 IPv6 地址".to_string())?;
        let host = &after_bracket[..end];
        let tail = &after_bracket[end + 1..];
        let port = match tail.strip_prefix(':') {
            Some(p) if !p.is_empty() => p.parse::<u16>().map_err(|_| "无效的端口号".to_string())?,
            Some(_) => return Err("无效的端口号".into()),
            None if tail.is_empty() => default_port,
            None => return Err("无效的主机地址".into()),
        };
        (host, port)
    } else if let Some((h, p)) = authority.split_once(':') {
        if h.is_empty() || p.is_empty() {
            return Err("无效的主机或端口".into());
        }
        let port = p.parse::<u16>().map_err(|_| "无效的端口号".to_string())?;
        (h, port)
    } else {
        (authority, default_port)
    };
    Ok((is_https, host, port, path))
}

/// 进程级复用的 WinHTTP 会话句柄（微软官方文档明确 WinHTTP Session 句柄线程安全）。
#[cfg(windows)]
struct SharedSession(*mut core::ffi::c_void);

#[cfg(windows)]
unsafe impl Send for SharedSession {}
#[cfg(windows)]
unsafe impl Sync for SharedSession {}

#[cfg(windows)]
fn shared_session() -> Result<*mut core::ffi::c_void, String> {
    use std::sync::OnceLock;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinHttp::*;

    static SESSION: OnceLock<Result<SharedSession, String>> = OnceLock::new();
    let res = SESSION.get_or_init(|| unsafe {
        let raw = WinHttpOpen(
            &HSTRING::from("ContextVault"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if raw.is_null() {
            return Err(format!(
                "初始化网络失败：{}",
                windows::core::Error::from_win32().message()
            ));
        }
        // 更紧凑的解析与建连超时，避免单节点异常长期阻塞并发额度刷新。
        let _ = WinHttpSetTimeouts(raw, 5_000, 8_000, 15_000, 15_000);
        // 开启 HTTP/2 多路复用：同主机的多条额度请求可复用同一条已建立的 TLS 连接。
        let http2: u32 = WINHTTP_PROTOCOL_FLAG_HTTP2;
        let _ = WinHttpSetOption(
            Some(raw),
            WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL,
            Some(&http2.to_ne_bytes()),
        );
        // 自动声明 Accept-Encoding: gzip, deflate 并透明解压，显著减小大 JSON 响应传输体积。
        let decomp: u32 = WINHTTP_DECOMPRESSION_FLAG_GZIP | WINHTTP_DECOMPRESSION_FLAG_DEFLATE;
        let _ = WinHttpSetOption(
            Some(raw),
            WINHTTP_OPTION_DECOMPRESSION,
            Some(&decomp.to_ne_bytes()),
        );
        // 提高单主机并发连接上限，避免 HTTP/1.1 接口并发刷新时排队。
        let max_conns: u32 = 16;
        let _ = WinHttpSetOption(
            Some(raw),
            WINHTTP_OPTION_MAX_CONNS_PER_SERVER,
            Some(&max_conns.to_ne_bytes()),
        );
        Ok(SharedSession(raw))
    });
    match res {
        Ok(s) => Ok(s.0),
        Err(e) => Err(e.clone()),
    }
}

/// 同步请求；支持 http / https 与自定义端口，复用全局 HTTP/2 Keep-Alive 会话。
#[cfg(windows)]
pub fn request(method: &str, url: &str, headers: &[(&str, &str)], body: Option<&[u8]>) -> Result<HttpResponse, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinHttp::*;

    let (is_https, host, port, path) = split_url(url)?;
    let session = shared_session()?;

    /// 关闭 WinHTTP 连接/请求句柄（不关闭全局 Session，保留底层 Keep-Alive 连接池）。
    struct Handle(*mut core::ffi::c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }
    let check = |h: *mut core::ffi::c_void, what: &str| -> Result<Handle, String> {
        if h.is_null() {
            Err(format!("{}失败：{}", what, windows::core::Error::from_win32().message()))
        } else {
            Ok(Handle(h))
        }
    };

    unsafe {
        let connect = check(WinHttpConnect(session, &HSTRING::from(host), port, 0), "连接服务器")?;
        let flags = if is_https {
            WINHTTP_FLAG_SECURE
        } else {
            WINHTTP_OPEN_REQUEST_FLAGS::default()
        };
        let req = check(
            WinHttpOpenRequest(
                connect.0,
                &HSTRING::from(method),
                &HSTRING::from(path.as_str()),
                PCWSTR::null(),
                PCWSTR::null(),
                core::ptr::null(),
                flags,
            ),
            "创建请求",
        )?;
        let header_text: String = headers.iter().map(|(k, v)| format!("{}: {}\r\n", k, v)).collect();
        let header_wide: Vec<u16> = header_text.encode_utf16().collect();
        let body = body.unwrap_or(&[]);
        WinHttpSendRequest(
            req.0,
            if header_wide.is_empty() { None } else { Some(&header_wide) },
            if body.is_empty() { None } else { Some(body.as_ptr() as *const core::ffi::c_void) },
            body.len() as u32,
            body.len() as u32,
            0,
        )
        .map_err(|e| format!("发送请求失败：{}", e.message()))?;
        WinHttpReceiveResponse(req.0, core::ptr::null_mut()).map_err(|e| format!("等待响应失败：{}", e.message()))?;

        let mut status: u32 = 0;
        let mut len = std::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as *mut core::ffi::c_void),
            &mut len,
            core::ptr::null_mut(),
        )
        .map_err(|e| format!("读取状态码失败：{}", e.message()))?;

        let mut out = Vec::new();
        loop {
            let mut available: u32 = 0;
            WinHttpQueryDataAvailable(req.0, &mut available).map_err(|e| format!("读取响应失败：{}", e.message()))?;
            if available == 0 {
                break;
            }
            let start = out.len();
            out.resize(start + available as usize, 0);
            let mut read: u32 = 0;
            WinHttpReadData(req.0, out[start..].as_mut_ptr() as *mut core::ffi::c_void, available, &mut read)
                .map_err(|e| format!("读取响应失败：{}", e.message()))?;
            out.truncate(start + read as usize);
            if out.len() > 4 * 1024 * 1024 {
                return Err("响应过大".into());
            }
        }
        Ok(HttpResponse { status: status as u16, body: out })
    }
}

/// 流式下载远程文件到本地路径（走系统代理和证书，自动跟随 HTTPS 重定向），并周期性回调下载进度。
#[cfg(windows)]
pub fn download_to_file_with_progress<F>(
    url: &str,
    dest_path: &std::path::Path,
    mut on_progress: F,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>),
{
    use std::io::Write;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinHttp::*;

    let (is_https, host, port, path) = split_url(url)?;

    struct Handle(*mut core::ffi::c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }
    let check = |h: *mut core::ffi::c_void, what: &str| -> Result<Handle, String> {
        if h.is_null() {
            Err(format!(
                "{}失败：{}",
                what,
                windows::core::Error::from_win32().message()
            ))
        } else {
            Ok(Handle(h))
        }
    };

    unsafe {
        let session = check(
            WinHttpOpen(
                &HSTRING::from("PrismStudio-Updater"),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            ),
            "初始化下载网络",
        )?;
        WinHttpSetTimeouts(session.0, 15_000, 20_000, 30_000, 120_000)
            .map_err(|e| e.message())?;
        let connect = check(
            WinHttpConnect(session.0, &HSTRING::from(host), port, 0),
            "连接下载服务器",
        )?;
        let flags = if is_https {
            WINHTTP_FLAG_SECURE
        } else {
            WINHTTP_OPEN_REQUEST_FLAGS::default()
        };
        let req = check(
            WinHttpOpenRequest(
                connect.0,
                &HSTRING::from("GET"),
                &HSTRING::from(path.as_str()),
                PCWSTR::null(),
                PCWSTR::null(),
                core::ptr::null(),
                flags,
            ),
            "创建下载请求",
        )?;
        WinHttpSendRequest(req.0, None, None, 0, 0, 0)
            .map_err(|e| format!("发送下载请求失败：{}", e.message()))?;
        WinHttpReceiveResponse(req.0, core::ptr::null_mut())
            .map_err(|e| format!("等待下载响应失败：{}", e.message()))?;

        let mut status: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as *mut core::ffi::c_void),
            &mut status_len,
            core::ptr::null_mut(),
        )
        .map_err(|e| format!("读取下载状态码失败：{}", e.message()))?;

        if !(200..300).contains(&status) {
            return Err(format!("下载便携更新包失败：HTTP {}", status));
        }

        let mut total_bytes: Option<u64> = None;
        let mut cl_buf = [0u16; 64];
        let mut cl_len = (cl_buf.len() * 2) as u32;
        if WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_CONTENT_LENGTH,
            PCWSTR::null(),
            Some(cl_buf.as_mut_ptr() as *mut core::ffi::c_void),
            &mut cl_len,
            core::ptr::null_mut(),
        )
        .is_ok()
        {
            let count = (cl_len as usize) / 2;
            let cl_str = String::from_utf16_lossy(&cl_buf[..count]);
            if let Ok(parsed) = cl_str.trim().trim_end_matches('\0').parse::<u64>() {
                if parsed > 0 {
                    total_bytes = Some(parsed);
                }
            }
        }

        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建临时下载目录失败：{e}"))?;
        }
        let mut file = std::fs::File::create(dest_path)
            .map_err(|e| format!("创建临时下载文件失败：{e}"))?;

        on_progress(0, total_bytes);

        let mut downloaded: u64 = 0;
        let mut last_reported: u64 = 0;
        let mut chunk = vec![0u8; 64 * 1024];
        const MAX_DOWNLOAD_BYTES: u64 = 300 * 1024 * 1024;

        loop {
            let mut available: u32 = 0;
            WinHttpQueryDataAvailable(req.0, &mut available)
                .map_err(|e| format!("读取下载数据长度失败：{}", e.message()))?;
            if available == 0 {
                break;
            }
            let to_read = (available as usize).min(chunk.len()) as u32;
            let mut read: u32 = 0;
            WinHttpReadData(
                req.0,
                chunk.as_mut_ptr() as *mut core::ffi::c_void,
                to_read,
                &mut read,
            )
            .map_err(|e| format!("读取下载流失败：{}", e.message()))?;
            if read == 0 {
                break;
            }
            file.write_all(&chunk[..read as usize])
                .map_err(|e| format!("写入下载文件失败：{e}"))?;
            downloaded += read as u64;
            if downloaded > MAX_DOWNLOAD_BYTES {
                return Err("下载文件超过安全体积上限（300 MB）".into());
            }
            if downloaded - last_reported >= 64 * 1024 || total_bytes == Some(downloaded) {
                last_reported = downloaded;
                on_progress(downloaded, total_bytes);
            }
        }

        file.flush().map_err(|e| format!("刷新下载文件失败：{e}"))?;
        on_progress(downloaded, total_bytes.or(Some(downloaded)));
        Ok(downloaded)
    }
}

#[cfg(not(windows))]
pub fn download_to_file_with_progress<F>(
    _url: &str,
    _dest_path: &std::path::Path,
    _on_progress: F,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>),
{
    Err("仅支持 Windows 便携版流式下载".into())
}

#[cfg(not(windows))]
pub fn request(_method: &str, _url: &str, _headers: &[(&str, &str)], _body: Option<&[u8]>) -> Result<HttpResponse, String> {
    Err("当前系统不支持".into())
}

#[cfg(test)]
mod tests {
    /// 需要联网：cargo test win_http -- --ignored
    #[test]
    #[ignore]
    fn fetches_a_public_https_document_through_the_system_proxy() {
        let r = super::request("GET", "https://auth.openai.com/.well-known/openid-configuration", &[("Accept", "application/json")], None).unwrap();
        assert_eq!(r.status, 200);
        assert!(r.text().contains("token_endpoint"));
    }
}
