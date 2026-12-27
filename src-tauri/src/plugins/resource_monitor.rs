#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemResources {
    cpu_cores: usize,
    total_ram_bytes: u64,
    available_ram_bytes: u64,
    target_free_disk_bytes: u64,
    target_drive: String,
    recommended_workers_eco: usize,
    recommended_workers_normal: usize,
    recommended_workers_fast: usize,
}

fn recommend(available: u64, cap: usize, reserve: f64, util: f64) -> usize {
    let gib = available as f64 / 1024_f64.powi(3);
    let budget = (gib - reserve).max(0.0) * util;
    ((budget / 0.85).floor() as usize).clamp(1, cap)
}

#[tauri::command]
pub(crate) fn inspect_system_resources(root: Option<String>) -> Result<SystemResources, String> {
    #[cfg(windows)]
    {
        use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let target = root.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| ".".into());
        let target = dunce::canonicalize(target).map_err(|err| format!("无法定位目标目录：{err}"))?;
        let target_drive = target.components().next().ok_or("无法定位目标卷。")?
            .as_os_str().to_string_lossy().into_owned();
        let mut path: Vec<_> = target.as_os_str().encode_wide().collect();
        if !path.ends_with(&[b'\\' as u16]) { path.push(b'\\' as u16); }
        path.push(0);
        let mut free = 0;
        if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, null_mut(), null_mut()) } == 0 {
            return Err(format!("无法查询目标卷空间：{}", std::io::Error::last_os_error()));
        }
        let memory = windows::physical_memory().ok_or("无法查询物理内存。")?;
        let available = memory.ullAvailPhys;
        Ok(SystemResources {
            cpu_cores: std::thread::available_parallelism().map_or(1, |n| n.get()),
            total_ram_bytes: memory.ullTotalPhys,
            available_ram_bytes: available,
            target_free_disk_bytes: free,
            target_drive,
            recommended_workers_eco: recommend(available, 3, 3.0, 0.60),
            recommended_workers_normal: recommend(available, 6, 2.0, 0.80),
            recommended_workers_fast: recommend(available, 10, 1.0, 0.92),
        })
    }
    #[cfg(not(windows))]
    {
        let _ = root;
        Err("系统资源预检目前仅支持 Windows。".into())
    }
}

#[cfg(test)]
#[test]
fn resource_recommendations_respect_memory() {
    assert_eq!(recommend(0, 10, 1.0, 0.92), 1);
    assert_eq!(recommend(5 << 30, 6, 2.0, 0.80), 2);
    assert_eq!(recommend(64 << 30, 3, 3.0, 0.60), 3);
    #[cfg(windows)]
    {
        let resources = inspect_system_resources(None).unwrap();
        assert!(resources.total_ram_bytes >= resources.available_ram_bytes && resources.total_ram_bytes > 0);
        assert!(!resources.target_drive.is_empty());
    }
}

#[derive(Default, serde::Serialize)]
pub struct Usage {
    cpu: Option<f64>,
    memory: Option<f64>,
    gpu: Option<f64>,
}

#[tauri::command]
async fn sample_usage() -> Result<Usage, String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(windows::sample)
        .await
        .map_err(|error| error.to_string());

    #[cfg(not(windows))]
    Ok(Usage::default())
}

pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("resource-monitor")
        .invoke_handler(tauri::generate_handler![sample_usage])
        .build()
}

#[cfg(windows)]
mod windows {
    use super::Usage;
    use std::{
        collections::HashMap,
        mem::size_of,
        ptr::{null, null_mut},
        slice,
        sync::{Mutex, OnceLock},
    };
    use windows_sys::Win32::System::{
        Performance::{
            PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData,
            PdhGetFormattedCounterArrayW, PdhGetFormattedCounterValue, PdhOpenQueryW,
            PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE,
            PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        },
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
    };

    static COUNTERS: OnceLock<Option<Mutex<Counters>>> = OnceLock::new();

    struct Counters {
        query: PDH_HQUERY,
        cpu: PDH_HCOUNTER,
        gpu: PDH_HCOUNTER,
    }

    // PDH query handles are not thread-affine. Access is serialized by COUNTERS.
    unsafe impl Send for Counters {}

    impl Drop for Counters {
        fn drop(&mut self) {
            unsafe { PdhCloseQuery(self.query) };
        }
    }

    impl Counters {
        fn open() -> Option<Self> {
            let mut query = null_mut();
            if unsafe { PdhOpenQueryW(null(), 0, &mut query) } != 0 {
                return None;
            }
            let add = |path: &str| {
                let wide: Vec<_> = path.encode_utf16().chain([0]).collect();
                let mut counter = null_mut();
                if unsafe { PdhAddEnglishCounterW(query, wide.as_ptr(), 0, &mut counter) } != 0 {
                    return null_mut();
                }
                counter
            };
            Some(Self {
                query,
                cpu: add(r"\Processor Information(_Total)\% Processor Time"),
                gpu: add(r"\GPU Engine(*)\Utilization Percentage"),
            })
        }

        fn cpu(&self) -> Option<f64> {
            if self.cpu.is_null() {
                return None;
            }
            let mut value = PDH_FMT_COUNTERVALUE::default();
            (unsafe { PdhGetFormattedCounterValue(self.cpu, PDH_FMT_DOUBLE, null_mut(), &mut value) }
                == 0)
                .then(|| counter_value(&value))
                .flatten()
        }

        fn gpu(&self) -> Option<f64> {
            if self.gpu.is_null() {
                return None;
            }
            let mut bytes = 0;
            let mut count = 0;
            let mut data = Vec::<u64>::new();
            for _ in 0..3 {
                let ptr = if data.is_empty() { null_mut() } else { data.as_mut_ptr().cast() };
                match unsafe {
                    PdhGetFormattedCounterArrayW(self.gpu, PDH_FMT_DOUBLE, &mut bytes, &mut count, ptr)
                } {
                    0 if !ptr.is_null() => {
                        if count as usize > data.len() * size_of::<u64>() / size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() {
                            return None;
                        }
                        let items = unsafe { slice::from_raw_parts(ptr, count as usize) };
                        return busiest_engine(items, &data);
                    }
                    PDH_MORE_DATA if bytes <= 16 * 1024 * 1024 => {
                        data.resize((bytes as usize).div_ceil(size_of::<u64>()), 0);
                    }
                    _ => return None,
                }
            }
            None
        }
    }

    fn counter_value(value: &PDH_FMT_COUNTERVALUE) -> Option<f64> {
        if !matches!(value.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA) {
            return None;
        }
        let reading = unsafe { value.Anonymous.doubleValue };
        reading.is_finite().then(|| reading.clamp(0.0, 100.0))
    }

    fn busiest_engine(items: &[PDH_FMT_COUNTERVALUE_ITEM_W], data: &[u64]) -> Option<f64> {
        let mut engines = HashMap::<String, f64>::new();
        // Windows reports one instance per process and engine. Sum the processes
        // that share an engine, then take the busiest engine across adapters.
        let words = unsafe { slice::from_raw_parts(data.as_ptr().cast::<u16>(), data.len() * 4) };
        for item in items {
            let Some(value) = counter_value(&item.FmtValue) else { continue };
            let Some(offset) = (item.szName as usize).checked_sub(words.as_ptr() as usize) else { continue };
            let Some(buffer) = words.get(offset / size_of::<u16>()..) else { continue };
            let Some(end) = buffer.iter().position(|&word| word == 0) else { continue };
            let name = String::from_utf16_lossy(&buffer[..end]);
            let Some((_, engine)) = name.split_once("_luid_") else { continue };
            let key = engine.split('#').next().unwrap_or(engine);
            *engines.entry(key.to_owned()).or_default() += value;
        }
        engines.into_values().reduce(f64::max).map(|value| value.min(100.0))
    }

    pub(super) fn physical_memory() -> Option<MEMORYSTATUSEX> {
        let mut memory = MEMORYSTATUSEX { dwLength: size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 || memory.ullTotalPhys == 0 {
            return None;
        }
        Some(memory)
    }

    fn memory() -> Option<f64> {
        let memory = physical_memory()?;
        let used = memory.ullTotalPhys.saturating_sub(memory.ullAvailPhys);
        Some(100.0 * used as f64 / memory.ullTotalPhys as f64)
    }

    pub fn sample() -> Usage {
        let mut usage = Usage { memory: memory(), ..Usage::default() };
        if let Some(counters) = COUNTERS.get_or_init(|| Counters::open().map(Mutex::new)) {
            if let Ok(counters) = counters.lock() {
                if unsafe { PdhCollectQueryData(counters.query) } == 0 {
                    usage.cpu = counters.cpu();
                    usage.gpu = counters.gpu();
                }
            }
        }
        usage
    }
}
