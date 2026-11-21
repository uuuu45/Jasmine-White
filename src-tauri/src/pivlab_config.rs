use std::{collections::BTreeMap, fs, io::Read, path::{Path, PathBuf}};
use serde::{Deserialize, Serialize};

use crate::{
    conditions::{blocking, experiment_root, raw_directory},
    experiment::{directory_exists, is_link},
    pivlab::{JobDirectory, Settings},
};

const PREPROCESSING: &str = "pivlab_preprocessing.mat";
const ROI: &str = "roi.mat";
pub(crate) type Mat = BTreeMap<String, Vec<f64>>;

pub(crate) fn config_dir(root: &str) -> Result<PathBuf, String> {
    Ok(experiment_root(root)?.join("00_config"))
}

pub(crate) fn roi_dir(root: &str, case: &str) -> Result<PathBuf, String> {
    raw_directory(root, case)?.parent().map(Path::to_path_buf).ok_or("工况目录无效。".into())
}

pub(crate) fn read_mat_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    if !directory_exists(path.parent().ok_or("配置目录无效。")?)? {
        return Ok(None);
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !meta.is_file() || is_link(&meta) || meta.len() > 4096 {
        return Err(format!("无法读取配置文件：{}", path.display()));
    }
    fs::read(path).map(Some).map_err(|error| error.to_string())
}

pub(crate) fn write_mat_file(directory: &Path, name: &str, fields: &[(&str, &[f64])]) -> Result<String, String> {
    if !directory_exists(directory)? {
        match fs::create_dir(directory) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && directory_exists(directory)? => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    let work = JobDirectory::create(directory, &format!(".mat-{}", crate::pivlab::job_id()?))?;
    let mut bytes = Vec::new();
    // Level 4 MAT, IEEE little-endian, real double row vectors.
    for (field, values) in fields {
        for header in [0, 1, values.len() as u32, 0, field.len() as u32 + 1] {
            bytes.extend(header.to_le_bytes());
        }
        bytes.extend(field.as_bytes());
        bytes.push(0);
        for value in *values {
            bytes.extend(value.to_le_bytes());
        }
    }
    let pending = work.0.join(name);
    fs::write(&pending, bytes).map_err(|error| error.to_string())?;
    let path = directory.join(name);
    fs::rename(pending, &path).map_err(|error| format!("无法保存 {}：{error}", path.display()))?;
    Ok(path.display().to_string())
}

pub(crate) fn decode_mat(bytes: &[u8]) -> Result<Mat, String> {
    fn parse(mut bytes: &[u8]) -> Option<Mat> {
        let mut fields = Mat::new();
        while !bytes.is_empty() {
            let mut header = [0; 20];
            bytes.read_exact(&mut header).ok()?;
            let [kind, rows, columns, imag, length]: [u32; 5] =
                std::array::from_fn(|i| u32::from_le_bytes(header[i*4..i*4+4].try_into().unwrap()));
            if kind != 0 || rows != 1 || imag != 0 || !(2..=64).contains(&length) || columns > 16 {
                return None;
            }
            let (name, rest) = bytes.split_at_checked(length as usize)?;
            let field = std::str::from_utf8(name.strip_suffix(&[0])?).ok()?;
            let (values, rest) = rest.split_at_checked(columns as usize * 8)?;
            fields.insert(field.to_owned(), values.chunks_exact(8).map(|value| {
                f64::from_le_bytes(value.try_into().unwrap())
            }).collect());
            bytes = rest;
        }
        Some(fields)
    }
    parse(bytes).ok_or("MAT 文件格式无效或不受支持。".into())
}

pub(crate) fn scalar(mat: &Mat, name: &str, min: u32, max: u32) -> Result<u32, String> {
    if let Some([value]) = mat.get(name).map(Vec::as_slice) {
        if value.fract() == 0.0 && (f64::from(min)..=f64::from(max)).contains(value) {
            return Ok(*value as u32);
        }
    }
    Err(format!("MAT 配置中的 {name} 无效。"))
}

fn decode_settings(bytes: &[u8]) -> Result<Settings, String> {
    let mat = decode_mat(bytes)?;
    let settings = Settings {
        pairing: ["adjacent", "pairwise"][scalar(&mat, "pairing_mode", 0, 1)? as usize].into(),
        background: ["off", "mean", "minimum"][scalar(&mat, "background_mode", 0, 2)? as usize].into(),
        auto_contrast: scalar(&mat, "Autolimit", 0, 1)? == 1,
        clahe: scalar(&mat, "clahe_enable", 0, 1)? == 1,
        clahe_size: scalar(&mat, "clahe_size", 2, 4096)?,
        highpass: scalar(&mat, "enable_highpass", 0, 1)? == 1,
        highpass_size: scalar(&mat, "highp_size", 1, 255)?,
        wiener: scalar(&mat, "wienerwurst", 0, 1)? == 1,
        wiener_size: scalar(&mat, "wienerwurstsize", 1, 255)?,
    };
    Ok(settings)
}

#[derive(Serialize)]
pub struct Configuration {
    path: String,
    settings: Settings,
}

pub(crate) fn batch_configuration(root: &str) -> Result<(Vec<u8>, Settings), String> {
    let bytes = read_mat_file(&config_dir(root)?.join(PREPROCESSING))?
        .ok_or("请先在参数配置中保存 MATLAB 参数。")?;
    let settings = decode_settings(&bytes)?;
    Ok((bytes, settings))
}

#[tauri::command]
pub async fn load_piv_configuration(root: String) -> Result<Option<Configuration>, String> {
    blocking(move || {
        let path = config_dir(&root)?.join(PREPROCESSING);
        read_mat_file(&path)?.map(|bytes| {
            Ok(Configuration { path: path.display().to_string(), settings: decode_settings(&bytes)? })
        }).transpose()
    }).await
}

#[tauri::command]
pub async fn save_piv_configuration(root: String, settings: Settings) -> Result<Configuration, String> {
    blocking(move || {
        settings.validate()?;
        let path = write_preprocessing(&config_dir(&root)?, &settings)?;
        Ok(Configuration { path, settings })
    }).await
}

pub(crate) fn write_preprocessing(directory: &Path, settings: &Settings) -> Result<String, String> {
    write_mat_file(directory, PREPROCESSING, &[
        ("pairing_mode", &[u8::from(settings.pairing == "pairwise").into()]),
        ("background_mode", &[match settings.background.as_str() { "mean" => 1.0, "minimum" => 2.0, _ => 0.0 }]),
        ("Autolimit", &[u8::from(settings.auto_contrast).into()]),
        ("clahe_enable", &[u8::from(settings.clahe).into()]),
        ("clahe_size", &[settings.clahe_size.into()]),
        ("enable_highpass", &[u8::from(settings.highpass).into()]),
        ("highp_size", &[settings.highpass_size.into()]),
        ("enable_intenscap", &[0.0]),
        ("wienerwurst", &[u8::from(settings.wiener).into()]),
        ("wienerwurstsize", &[settings.wiener_size.into()]),
    ])
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Roi {
    pub(crate) rect: Option<[u32; 4]>,
    image_size: [u32; 2],
}

impl Roi {
    fn validate(&self) -> Result<(), String> {
        let [height, width] = self.image_size;
        if height == 0 || width == 0 || self.rect.is_some_and(|[x, y, w, h]| {
            x == 0 || y == 0 || w == 0 || h == 0 || x.saturating_add(w) > width || y.saturating_add(h) > height
        }) {
            return Err("ROI 必须位于图像内，宽和高至少为 1。".into());
        }
        Ok(())
    }
}

fn decode_roi(bytes: &[u8]) -> Result<Roi, String> {
    fn vector<const N: usize>(values: &[f64]) -> Result<[u32; N], String> {
        if values.len() != N || values.iter().any(|&value| {
            value.fract() != 0.0 || !(1.0..=f64::from(u32::MAX)).contains(&value)
        }) {
            return Err("ROI MAT 文件包含无效坐标。".into());
        }
        Ok(std::array::from_fn(|i| values[i] as u32))
    }
    let mat = decode_mat(bytes)?;
    let image_size = vector(mat.get("image_size").map(Vec::as_slice).unwrap_or_default())?;
    let rect = match mat.get("roirect").map(Vec::as_slice) {
        Some([]) => None,
        Some(values) => Some(vector(values)?),
        None => return Err("ROI MAT 文件缺少 roirect。".into()),
    };
    let roi = Roi { rect, image_size };
    roi.validate()?;
    Ok(roi)
}

pub(crate) fn batch_roi(root: &str, case: &str) -> Result<Option<Vec<u8>>, String> {
    let bytes = read_mat_file(&roi_dir(root, case)?.join(ROI))?;
    if let Some(bytes) = &bytes {
        decode_roi(bytes)?;
    }
    Ok(bytes)
}

pub(crate) fn load_roi(root: &str, case: &str) -> Result<Option<Roi>, String> {
    read_mat_file(&roi_dir(root, case)?.join(ROI))?.as_deref().map(decode_roi).transpose()
}
