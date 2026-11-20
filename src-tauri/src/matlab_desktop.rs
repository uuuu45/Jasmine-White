use std::{io, process::{Command, Output}};

#[cfg(windows)]
mod window {
    use std::{collections::HashSet, mem::size_of, ptr, thread, time::Duration};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HWND, INVALID_HANDLE_VALUE, LPARAM},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowLongW, GetWindowTextW, GetWindowThreadProcessId,
            IsIconic, IsWindowVisible, ShowWindowAsync, GWL_STYLE, SW_SHOWMINNOACTIVE,
            WS_MINIMIZEBOX,
        },
    };

    fn child_processes(root: u32) -> HashSet<u32> {
        let mut ids = HashSet::from([root]);
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return ids;
            }
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..std::mem::zeroed()
            };
            let mut entries = Vec::new();
            let mut success = Process32FirstW(snapshot, &mut entry);
            while success != 0 {
                entries.push((entry.th32ProcessID, entry.th32ParentProcessID));
                success = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
            loop {
                let before = ids.len();
                for (pid, parent) in &entries {
                    if ids.contains(parent) {
                        ids.insert(*pid);
                    }
                }
                if ids.len() == before {
                    return ids;
                }
            }
        }
    }

    struct Search {
        processes: HashSet<u32>,
        handle: HWND,
    }

    unsafe extern "system" fn find_desktop(window: HWND, data: LPARAM) -> i32 {
        let search = &mut *(data as *mut Search);
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        if search.processes.contains(&pid) && IsWindowVisible(window) != 0
            && GetWindowLongW(window, GWL_STYLE) as u32 & WS_MINIMIZEBOX != 0
        {
            let mut title = [0u16; 256];
            let len = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32) as usize;
            if String::from_utf16_lossy(&title[..len]).starts_with("MATLAB") {
                search.handle = window;
                return 0;
            }
        }
        1
    }

    pub fn minimize_on_start(child: &mut std::process::Child) -> std::io::Result<()> {
        // Minimize the desktop once so the user can restore it while the job continues.
        while child.try_wait()?.is_none() {
            let mut search = Search { processes: child_processes(child.id()), handle: ptr::null_mut() };
            unsafe {
                EnumWindows(Some(find_desktop), &mut search as *mut Search as LPARAM);
                if !search.handle.is_null()
                    && (IsIconic(search.handle) != 0 || ShowWindowAsync(search.handle, SW_SHOWMINNOACTIVE) != 0)
                {
                    return Ok(());
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }
}

pub(crate) fn output(command: &mut Command) -> io::Result<Output> {
    #[cfg(windows)]
    command.arg("-wait");
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()?;
    #[cfg(windows)]
    window::minimize_on_start(&mut child)?;
    child.wait_with_output()
}
