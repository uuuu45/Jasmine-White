#[tauri::command]
pub(crate) fn read_input_clipboard() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        use std::{mem::size_of, ptr::null_mut, slice};
        use windows_sys::Win32::System::{
            DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard},
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        };

        const CF_UNICODETEXT: u32 = 13;
        // The clipboard retains ownership of the handle and buffer.
        unsafe {
            if OpenClipboard(null_mut()) == 0 {
                return Err("无法打开剪贴板。".into());
            }
            let result = (|| {
                if IsClipboardFormatAvailable(CF_UNICODETEXT) == 0 {
                    return Ok(None);
                }
                let handle = GetClipboardData(CF_UNICODETEXT);
                if handle.is_null() {
                    return Err("无法读取剪贴板文本。".into());
                }
                let length = GlobalSize(handle) / size_of::<u16>();
                let buffer = GlobalLock(handle).cast::<u16>();
                if buffer.is_null() {
                    return Err("无法读取剪贴板文本。".into());
                }
                let words = slice::from_raw_parts(buffer, length);
                let text = words.split(|word| *word == 0).next().unwrap_or_default();
                let result = String::from_utf16_lossy(text);
                GlobalUnlock(handle);
                Ok(Some(result))
            })();
            CloseClipboard();
            result
        }
    }
    #[cfg(not(windows))]
    Ok(None)
}
