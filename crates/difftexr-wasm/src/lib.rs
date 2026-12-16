use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use difftexr::graphics::{self, Graphics, Resolution};
use difftexr::project::{self, FileError, Files, Probe};
use difftexr::synctex::LineMap;
use difftexr::{CitationMarkup, Colour, GraphicsMarkup, MathMarkup, Style, TextCommand};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const OLD_IMAGES_DIR: &str = "difftexr-old-images";
const DEFAULT_OUTPUT_NAME: &str = "diff.tex";

/// Maximum total input bytes accepted for a single project (50 MiB).
pub const MAX_PROJECT_BYTES: usize = 50 * 1024 * 1024;
/// Maximum flattened document bytes accepted for diffing (16 MiB).
pub const MAX_FLATTENED_BYTES: usize = 16 * 1024 * 1024;
/// Maximum number of files accepted in a single project.
pub const MAX_PROJECT_FILES: usize = 500;
/// Maximum byte length accepted for any project path or output filename.
pub const MAX_PATH_LEN: usize = 512;
/// Maximum number of path segments accepted for any project path.
pub const MAX_PATH_DEPTH: usize = 32;

fn default_style() -> String {
    "underline".to_owned()
}

fn default_math_markup() -> String {
    "whole".to_owned()
}

fn default_citation_markup() -> String {
    "whole".to_owned()
}

fn default_graphics_markup() -> String {
    "new-only".to_owned()
}

fn default_flatten() -> bool {
    true
}

fn default_add_color() -> String {
    "blue".to_owned()
}

fn default_del_color() -> String {
    "red".to_owned()
}

fn default_time_limit_ms() -> Option<u64> {
    Some(difftexr::DEFAULT_TIME_LIMIT.as_millis() as u64)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffOptions {
    #[serde(default = "default_style")]
    pub style: String,
    #[serde(default = "default_math_markup")]
    pub math_markup: String,
    #[serde(default = "default_citation_markup")]
    pub citation_markup: String,
    #[serde(default = "default_graphics_markup")]
    pub graphics_markup: String,
    #[serde(default = "default_flatten")]
    pub flatten: bool,
    #[serde(default = "default_add_color")]
    pub add_color: String,
    #[serde(default = "default_del_color")]
    pub del_color: String,
    #[serde(default)]
    pub text_commands: Vec<String>,
    #[serde(default = "default_time_limit_ms")]
    pub time_limit_ms: Option<u64>,
    #[serde(default)]
    pub output_name: Option<String>,
}

impl Default for DiffOptions {
    fn default() -> Self {
        Self {
            style: default_style(),
            math_markup: default_math_markup(),
            citation_markup: default_citation_markup(),
            graphics_markup: default_graphics_markup(),
            flatten: default_flatten(),
            add_color: default_add_color(),
            del_color: default_del_color(),
            text_commands: Vec::new(),
            time_limit_ms: default_time_limit_ms(),
            output_name: None,
        }
    }
}

impl DiffOptions {
    pub fn validated_output_name(&self) -> Result<&str, String> {
        match self.output_name.as_deref() {
            Some(name) => validate_output_name(name),
            None => Ok(DEFAULT_OUTPUT_NAME),
        }
    }

    pub fn to_difftexr_options(&self) -> Result<difftexr::Options, String> {
        let style = match self.style.as_str() {
            "underline" => Style::Underline,
            "cfont" => Style::Cfont,
            other => {
                return Err(format!(
                    "invalid style {other:?}: expected \"underline\" or \"cfont\""
                ));
            }
        };
        let math_markup = match self.math_markup.as_str() {
            "whole" => MathMarkup::Whole,
            "fine" => MathMarkup::Fine,
            other => {
                return Err(format!(
                    "invalid mathMarkup {other:?}: expected \"whole\" or \"fine\""
                ));
            }
        };
        let citation_markup = match self.citation_markup.as_str() {
            "whole" => CitationMarkup::Whole,
            "keys" => CitationMarkup::Keys,
            "off" => CitationMarkup::Off,
            other => {
                return Err(format!(
                    "invalid citationMarkup {other:?}: expected \"whole\", \"keys\", or \"off\""
                ));
            }
        };
        let graphics_markup = match self.graphics_markup.as_str() {
            "new-only" => GraphicsMarkup::NewOnly,
            "both" => GraphicsMarkup::Both,
            "none" => GraphicsMarkup::None,
            other => {
                return Err(format!(
                    "invalid graphicsMarkup {other:?}: expected \"new-only\", \"both\", or \"none\""
                ));
            }
        };
        let add_colour = Colour::parse(&self.add_color)
            .map_err(|e| format!("invalid addColor {:?}: {e}", self.add_color))?;
        let del_colour = Colour::parse(&self.del_color)
            .map_err(|e| format!("invalid delColor {:?}: {e}", self.del_color))?;
        let text_commands = self
            .text_commands
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(TextCommand::new)
            .collect();
        let time_limit = self.time_limit_ms.map(Duration::from_millis);

        Ok(difftexr::Options {
            style,
            citation_markup,
            math_markup,
            text_commands,
            time_limit,
            graphics_markup,
            add_colour,
            del_colour,
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileInput {
    pub path: String,
    #[serde(with = "serde_bytes")]
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub main_file: String,
    pub files: Vec<ProjectFileInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OldImageAsset {
    pub path: String,
    #[serde(with = "serde_bytes")]
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub text: String,
    pub compilable_text: String,
    pub is_fragment: bool,
    pub uses_graphics: bool,
    pub wrapper_header_lines: u32,
    pub line_map: Vec<u32>,
    pub line_map_file_indices: Vec<u32>,
    pub line_map_text: String,
    pub source_files: Vec<String>,
    pub old_images: Vec<OldImageAsset>,
    pub flatten_warnings: Vec<String>,
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_ascii_control(s: &str) -> bool {
    s.bytes().any(|b| b.is_ascii_control())
}

fn validate_output_name(name: &str) -> Result<&str, String> {
    if name.is_empty() {
        return Err("invalid outputName: must not be empty".to_owned());
    }
    if name.len() > MAX_PATH_LEN {
        return Err(format!(
            "invalid outputName: exceeds maximum length of {MAX_PATH_LEN} bytes"
        ));
    }
    if name != name.trim() {
        return Err(format!(
            "invalid outputName {name:?}: must not have leading or trailing whitespace"
        ));
    }
    if has_ascii_control(name) {
        return Err(format!(
            "invalid outputName {name:?}: must not contain ASCII control characters"
        ));
    }
    if name.contains('/') || name.contains('\\') {
        return Err(format!(
            "invalid outputName {name:?}: must be a plain filename without path separators"
        ));
    }
    if has_windows_drive_prefix(name) {
        return Err(format!(
            "invalid outputName {name:?}: must not contain a Windows drive prefix"
        ));
    }
    if name.contains([':', '*', '?', '"', '<', '>', '|']) {
        return Err(format!(
            "invalid outputName {name:?}: contains forbidden filename characters"
        ));
    }
    if name == "." || name.contains("..") {
        return Err(format!(
            "invalid outputName {name:?}: must not be '.' or contain '..'"
        ));
    }
    if name.eq_ignore_ascii_case(OLD_IMAGES_DIR) {
        return Err(format!(
            "invalid outputName {name:?}: collides with reserved directory {OLD_IMAGES_DIR:?}"
        ));
    }
    Ok(name)
}

/// Normalizes a relative POSIX project path, stripping redundant `.` segments.
/// Returns `None` if the path is empty, absolute, contains `..` traversal,
/// exceeds [`MAX_PATH_LEN`] UTF-8 bytes or [`MAX_PATH_DEPTH`] segments,
/// contains ASCII control characters or a Windows drive prefix in any segment,
/// or ends with a path separator.
fn normalize_rel_path(path: &str) -> Option<String> {
    if path.is_empty() || path.len() > MAX_PATH_LEN || has_ascii_control(path) {
        return None;
    }
    if path.starts_with('/') || path.starts_with('\\') || has_windows_drive_prefix(path) {
        return None;
    }
    let normalized = path.replace('\\', "/");
    if normalized.ends_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => return None,
            other => {
                if has_windows_drive_prefix(other) {
                    return None;
                }
                parts.push(other);
                if parts.len() > MAX_PATH_DEPTH {
                    return None;
                }
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("/");
    if joined.len() > MAX_PATH_LEN {
        return None;
    }
    Some(joined)
}

/// Resolves `rel` relative to `root` (a normalized project-relative directory,
/// or `""` for the project root), returning a normalized project-relative path
/// or `None` if `rel` is absolute, exceeds [`MAX_PATH_LEN`] or
/// [`MAX_PATH_DEPTH`], contains control characters or a drive prefix, or
/// escapes above the project root.
fn resolve_from_root(root: &str, rel: &Path) -> Option<String> {
    if rel.is_absolute() {
        return None;
    }
    let rel_str = rel.to_str()?;
    if rel_str.is_empty()
        || rel_str.len() > MAX_PATH_LEN
        || has_ascii_control(rel_str)
        || rel_str.starts_with('/')
        || rel_str.starts_with('\\')
        || has_windows_drive_prefix(rel_str)
    {
        return None;
    }
    let normalized = rel_str.replace('\\', "/");
    if normalized.ends_with('/') {
        return None;
    }
    let mut parts: Vec<String> = if root.is_empty() {
        Vec::new()
    } else {
        root.split('/').map(str::to_owned).collect()
    };
    if parts.len() > MAX_PATH_DEPTH {
        return None;
    }
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => {
                if has_windows_drive_prefix(other) {
                    return None;
                }
                parts.push(other.to_owned());
                if parts.len() > MAX_PATH_DEPTH {
                    return None;
                }
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("/");
    if joined.len() > MAX_PATH_LEN {
        return None;
    }
    Some(joined)
}

/// Splits a normalized project-relative `mainFile` into
/// `(canonical_path, parent_dir, basename)`.
fn split_main_file(raw: &str, label: &str) -> Result<(String, String, String), String> {
    let norm = normalize_rel_path(raw)
        .ok_or_else(|| format!("invalid {label} mainFile {raw:?}: expected a relative path"))?;
    match norm.rsplit_once('/') {
        Some((dir, base)) => {
            let dir = dir.to_owned();
            let base = base.to_owned();
            Ok((norm, dir, base))
        }
        None => Ok((norm.clone(), String::new(), norm)),
    }
}

/// In-memory [`Files`] implementation rooted at the parent directory of `mainFile`,
/// storing normalized relative POSIX paths.
struct MemoryFiles {
    root: String,
    files: HashMap<String, Vec<u8>>,
    read_bytes: AtomicUsize,
    budget_exceeded: AtomicBool,
}

impl MemoryFiles {
    fn from_project(project: &ProjectInput, label: &str) -> Result<(Self, String, String), String> {
        if project.files.len() > MAX_PROJECT_FILES {
            return Err(format!(
                "{label} project has {} files, exceeding maximum of {MAX_PROJECT_FILES}",
                project.files.len()
            ));
        }
        let (main_norm, main_dir, main_basename) = split_main_file(&project.main_file, label)?;
        let mut total_bytes: usize = 0;
        let mut files = HashMap::with_capacity(project.files.len());
        let mut files_lower: HashSet<String> = HashSet::with_capacity(project.files.len());
        let mut dirs_lower: HashSet<String> = HashSet::new();

        for entry in &project.files {
            total_bytes = total_bytes
                .checked_add(entry.bytes.len())
                .filter(|&sum| sum <= MAX_PROJECT_BYTES)
                .ok_or_else(|| {
                    format!(
                        "{label} project exceeds maximum total size of {MAX_PROJECT_BYTES} bytes"
                    )
                })?;

            let norm = normalize_rel_path(&entry.path).ok_or_else(|| {
                format!(
                    "invalid file path {:?} in {label} project: expected a relative path inside project root",
                    entry.path
                )
            })?;

            if files.contains_key(&norm) {
                return Err(format!(
                    "duplicate canonical path {norm:?} in {label} project"
                ));
            }
            let norm_lower = norm.to_ascii_lowercase();
            if dirs_lower.contains(&norm_lower) {
                return Err(format!(
                    "path conflict in {label} project: {norm:?} is both a file and a directory"
                ));
            }
            for (idx, _) in norm_lower.match_indices('/') {
                let prefix_lower = &norm_lower[..idx];
                if files_lower.contains(prefix_lower) {
                    return Err(format!(
                        "path conflict in {label} project: {:?} is both a file and a directory prefix of {norm:?}",
                        &norm[..idx]
                    ));
                }
                dirs_lower.insert(prefix_lower.to_owned());
            }

            files_lower.insert(norm_lower);
            files.insert(norm, entry.bytes.clone());
        }

        if !files.contains_key(&main_norm) {
            return Err(format!(
                "{label} mainFile {:?} (resolved to {main_norm:?}) was not found in project files",
                project.main_file
            ));
        }

        Ok((
            Self {
                root: main_dir.clone(),
                files,
                read_bytes: AtomicUsize::new(0),
                budget_exceeded: AtomicBool::new(false),
            },
            main_dir,
            main_basename,
        ))
    }

    fn budget_exceeded(&self) -> bool {
        self.budget_exceeded.load(Ordering::Relaxed)
    }
}

impl Files for MemoryFiles {
    fn read(&self, path: &Path) -> io::Result<String> {
        if self.budget_exceeded.load(Ordering::Relaxed) {
            return Err(io::Error::other(format!(
                "flattened document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
            )));
        }
        let key = resolve_from_root(&self.root, path).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("{} is outside the project root", path.display()),
            )
        })?;
        let bytes = self.files.get(&key).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("{} not found", path.display()),
            )
        })?;
        let next_bytes = self
            .read_bytes
            .load(Ordering::Relaxed)
            .saturating_add(bytes.len());
        if next_bytes > MAX_FLATTENED_BYTES {
            self.budget_exceeded.store(true, Ordering::Relaxed);
            return Err(io::Error::other(format!(
                "flattened document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
            )));
        }
        self.read_bytes.store(next_bytes, Ordering::Relaxed);
        String::from_utf8(bytes.clone()).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{} is not valid UTF-8", path.display()),
            )
        })
    }

    fn open_binary(&self, path: &Path) -> Result<Box<dyn Read + '_>, FileError> {
        let key = resolve_from_root(&self.root, path).ok_or_else(|| {
            FileError::Unsupported(format!("{} is outside the project root", path.display()))
        })?;
        let bytes = self.files.get(&key).ok_or(FileError::NotFound)?;
        Ok(Box::new(io::Cursor::new(bytes.as_slice())))
    }

    fn probe(&self, paths: &[&Path]) -> Vec<Probe> {
        paths
            .iter()
            .map(|path| match resolve_from_root(&self.root, path) {
                None => {
                    Probe::Unsupported(format!("{} is outside the project root", path.display()))
                }
                Some(key) if self.files.contains_key(&key) => Probe::File,
                Some(_) => Probe::Missing,
            })
            .collect()
    }
}

fn line_starts(text: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(text.match_indices('\n').map(|(i, _)| i + 1))
        .collect()
}

fn line_at(starts: &[usize], offset: usize) -> usize {
    starts.partition_point(|&s| s <= offset).max(1)
}

fn compute_line_map(diff: &difftexr::Diff, new_text: &str) -> Vec<u32> {
    let starts = line_starts(new_text);
    let text = &diff.text;
    let mut lines = Vec::new();
    let mut start = 0;
    while start < text.len() || lines.is_empty() {
        let end = text[start..].find('\n').map_or(text.len(), |i| start + i);
        let line = &text[start..end];
        let first = start + (line.len() - line.trim_start().len());
        let src_offset = diff.source_position(first);
        let line_no = line_at(&starts, src_offset);
        lines.push(u32::try_from(line_no).unwrap_or(u32::MAX));
        start = end + 1;
    }
    lines
}

fn wrap_compilable(result: &difftexr::Diff, opts: &difftexr::Options) -> (String, usize) {
    if result.is_fragment {
        let mut header =
            String::from("\\documentclass{article}\n\\usepackage{amsmath,amssymb,graphicx}\n");
        header.push_str(&difftexr::preamble_extension(opts, result.uses_graphics));
        header.push_str("\\begin{document}\n");
        let header_lines = header.bytes().filter(|&b| b == b'\n').count();
        let mut wrapped = header;
        wrapped.push_str(&result.text);
        wrapped.push_str("\n\\end{document}\n");
        (wrapped, header_lines)
    } else {
        (result.text.clone(), 0)
    }
}

pub fn run_diff_inner(
    old: &str,
    new_text: &str,
    options: &DiffOptions,
) -> Result<DiffResult, String> {
    let opts = options.to_difftexr_options()?;
    let output_name = options.validated_output_name()?;
    if old.len() > MAX_FLATTENED_BYTES {
        return Err(format!(
            "old document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
        ));
    }
    if new_text.len() > MAX_FLATTENED_BYTES {
        return Err(format!(
            "new document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
        ));
    }

    let result = difftexr::diff(old, new_text, &opts);
    let line_map = compute_line_map(&result, new_text);
    let line_map_file_indices = vec![0; line_map.len()];
    let (compilable_text, wrapper_header_lines) = wrap_compilable(&result, &opts);

    let mut map_lines = Vec::with_capacity(wrapper_header_lines + line_map.len());
    if result.is_fragment {
        map_lines.extend(std::iter::repeat_n((0, 1), wrapper_header_lines));
    }
    map_lines.extend(line_map.iter().map(|&line| (0, line as usize)));

    let line_map_text = LineMap {
        output: PathBuf::from("/work").join(output_name),
        files: vec![PathBuf::from("/work/new.tex")],
        lines: map_lines,
    }
    .to_text();

    Ok(DiffResult {
        text: result.text,
        compilable_text,
        is_fragment: result.is_fragment,
        uses_graphics: result.uses_graphics,
        wrapper_header_lines: u32::try_from(wrapper_header_lines).unwrap_or(u32::MAX),
        line_map,
        line_map_file_indices,
        line_map_text,
        source_files: vec!["new.tex".to_owned()],
        old_images: Vec::new(),
        flatten_warnings: Vec::new(),
    })
}

/// Chooses a TeX-safe directory name under `new_main_dir` for copied old images.
/// The name does not collide (ignoring ASCII case) with `output_name` or with any
/// file, directory prefix, or ancestor path in `new_files`. It uses only ASCII
/// letters, digits, and hyphens (no `_`) so that `difftexr::graphics::usable_directory`
/// accepts it.
fn choose_old_images_dir(
    new_files: &MemoryFiles,
    new_main_dir: &str,
    output_name: &str,
) -> Result<String, String> {
    let existing_lower: Vec<String> = new_files
        .files
        .keys()
        .map(|k| k.to_ascii_lowercase())
        .collect();
    let main_dir_lower = new_main_dir.to_ascii_lowercase();
    let collides = |candidate: &str| -> bool {
        if candidate.eq_ignore_ascii_case(output_name) {
            return true;
        }
        let cand_lower = candidate.to_ascii_lowercase();
        let full = if main_dir_lower.is_empty() {
            cand_lower
        } else {
            format!("{main_dir_lower}/{cand_lower}")
        };
        let prefix = format!("{full}/");
        existing_lower.iter().any(|p| {
            p == &full
                || p.starts_with(&prefix)
                || (full.starts_with(p.as_str()) && full.as_bytes().get(p.len()) == Some(&b'/'))
        })
    };

    if !collides(OLD_IMAGES_DIR) {
        return Ok(OLD_IMAGES_DIR.to_owned());
    }
    let max_candidates = MAX_PROJECT_FILES + 64;
    for n in 2..=max_candidates {
        let candidate = format!("{OLD_IMAGES_DIR}-{n}");
        if !collides(&candidate) {
            return Ok(candidate);
        }
    }
    Err(format!(
        "unable to choose a collision-free old images directory under {new_main_dir:?}"
    ))
}

pub fn run_project_diff_inner(
    old_project: &ProjectInput,
    new_project: &ProjectInput,
    options: &DiffOptions,
) -> Result<DiffResult, String> {
    let opts = options.to_difftexr_options()?;
    let output_name = options.validated_output_name()?;
    let (old_files, _old_main_dir, old_main_basename) =
        MemoryFiles::from_project(old_project, "old")?;
    let (new_files, new_main_dir, new_main_basename) =
        MemoryFiles::from_project(new_project, "new")?;

    let old_doc = project::read(&old_files, Path::new(&old_main_basename), options.flatten)
        .map_err(|e| {
            format!(
                "failed to read old main file {:?}: {e}",
                old_project.main_file
            )
        })?;
    if old_files.budget_exceeded() || old_doc.text.len() > MAX_FLATTENED_BYTES {
        return Err(format!(
            "old project flattened document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
        ));
    }
    let new_doc = project::read(&new_files, Path::new(&new_main_basename), options.flatten)
        .map_err(|e| {
            format!(
                "failed to read new main file {:?}: {e}",
                new_project.main_file
            )
        })?;
    if new_files.budget_exceeded() || new_doc.text.len() > MAX_FLATTENED_BYTES {
        return Err(format!(
            "new project flattened document exceeds maximum size of {MAX_FLATTENED_BYTES} bytes"
        ));
    }

    let old_images_dir = if opts.graphics_markup == GraphicsMarkup::Both {
        Some(choose_old_images_dir(
            &new_files,
            &new_main_dir,
            output_name,
        )?)
    } else {
        None
    };

    let result = if opts.graphics_markup == GraphicsMarkup::None {
        difftexr::diff(&old_doc.text, &new_doc.text, &opts)
    } else {
        let mut old_resolved = graphics::resolve_text(&old_doc.text, &old_files, None);
        let mut new_resolved = graphics::resolve_text(&new_doc.text, &new_files, None);
        for (resolved, document) in [(&mut old_resolved, &old_doc), (&mut new_resolved, &new_doc)] {
            for (start, resolution) in &mut resolved.resolutions {
                if document.is_relocated(*start) {
                    *resolution = Resolution::Unknown;
                }
            }
        }
        let graphics = Graphics {
            old: old_resolved.resolutions,
            new: new_resolved.resolutions,
            old_images_dir: old_images_dir.clone(),
        };
        difftexr::diff_with_graphics(&old_doc.text, &new_doc.text, &opts, &graphics)
    };

    let mut old_images = Vec::with_capacity(result.old_images.len());
    if let Some(ref dir) = old_images_dir {
        for img in &result.old_images {
            let mut reader = old_files
                .open_binary(&img.source)
                .map_err(|e| format!("failed to read old image {}: {e}", img.source.display()))?;
            let mut bytes = Vec::new();
            reader
                .read_to_end(&mut bytes)
                .map_err(|e| format!("failed to read old image {}: {e}", img.source.display()))?;
            old_images.push(OldImageAsset {
                path: format!("{dir}/{}", img.name),
                bytes,
            });
        }
    }

    let mut flatten_warnings = old_doc.warnings.clone();
    flatten_warnings.extend(new_doc.warnings.iter().cloned());

    let source_files: Vec<String> = new_doc
        .files
        .iter()
        .map(|f| {
            resolve_from_root(&new_main_dir, f)
                .unwrap_or_else(|| f.to_string_lossy().replace('\\', "/"))
        })
        .collect();

    let output_path = PathBuf::from("/work").join(&new_main_dir).join(output_name);
    let map_files: Vec<PathBuf> = source_files
        .iter()
        .map(|p| PathBuf::from("/work").join(p))
        .collect();
    let mut map = LineMap::new(&result, &new_doc, output_path, map_files);

    let line_map: Vec<u32> = map
        .lines
        .iter()
        .map(|&(_, line)| u32::try_from(line).unwrap_or(u32::MAX))
        .collect();
    let line_map_file_indices: Vec<u32> = map
        .lines
        .iter()
        .map(|&(file, _)| u32::try_from(file).unwrap_or(u32::MAX))
        .collect();

    let (compilable_text, wrapper_header_lines) = wrap_compilable(&result, &opts);
    if result.is_fragment {
        let mut wrapped_lines = Vec::with_capacity(wrapper_header_lines + map.lines.len());
        wrapped_lines.extend(std::iter::repeat_n((0, 1), wrapper_header_lines));
        wrapped_lines.extend(map.lines);
        map.lines = wrapped_lines;
    }
    let line_map_text = map.to_text();

    Ok(DiffResult {
        text: result.text,
        compilable_text,
        is_fragment: result.is_fragment,
        uses_graphics: result.uses_graphics,
        wrapper_header_lines: u32::try_from(wrapper_header_lines).unwrap_or(u32::MAX),
        line_map,
        line_map_file_indices,
        line_map_text,
        source_files,
        old_images,
        flatten_warnings,
    })
}

pub fn rewrite_log_inner(raw_log: &str, line_map_text: &str) -> String {
    let Ok(map) = LineMap::parse(line_map_text) else {
        return raw_log.to_owned();
    };
    let normalized: Cow<'_, str> = if !raw_log.is_empty() && !raw_log.ends_with('\n') {
        Cow::Owned(format!("{raw_log}\n"))
    } else {
        Cow::Borrowed(raw_log)
    };
    match difftexr::log::rewrite(normalized.as_bytes(), &map, Path::new("/work")) {
        Ok(bytes) => String::from_utf8(bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
        Err(_) => raw_log.to_owned(),
    }
}

fn collapse_work_path(rel_under_work: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for seg in rel_under_work.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        Some("/work".to_owned())
    } else {
        Some(format!("/work/{}", parts.join("/")))
    }
}

/// Normalizes a SyncTeX `Input:<tag>:<path>` path from BusyTeX (`/home/web_user/project_dir/...`,
/// relative `./...`, or `../...`) onto `/work/...` so it matches `LineMap` entries.
/// Paths that traverse above `/work` are left outside `/work` so they never collide with
/// project files of the same relative name.
fn normalize_synctex_input_path(raw_path: &str, base_dir: &Path) -> String {
    const BUSYTEX_ROOT: &str = "/home/web_user/project_dir";
    let posix = raw_path.replace('\\', "/");

    if posix == BUSYTEX_ROOT {
        return "/work".to_owned();
    }
    if let Some(rest) = posix.strip_prefix("/home/web_user/project_dir/") {
        return collapse_work_path(rest).unwrap_or_else(|| raw_path.to_owned());
    }
    if posix == "/work" {
        return "/work".to_owned();
    }
    if let Some(rest) = posix.strip_prefix("/work/") {
        return collapse_work_path(rest).unwrap_or_else(|| raw_path.to_owned());
    }
    if posix.starts_with('/') {
        return posix;
    }

    let base_str = base_dir.to_string_lossy().replace('\\', "/");
    let rel_base = base_str
        .strip_prefix("/work/")
        .unwrap_or(if base_str == "/work" { "" } else { &base_str });
    let combined = if rel_base.is_empty() {
        posix
    } else {
        format!("{rel_base}/{posix}")
    };
    collapse_work_path(&combined).unwrap_or_else(|| raw_path.to_owned())
}

/// Rewrites a plain SyncTeX Version 1 document using `line_map_text` so records from the
/// generated diff source resolve back to the user's original source files under `/work`.
pub fn rewrite_synctex_inner(raw_synctex: &str, line_map_text: &str) -> Result<String, String> {
    let map = LineMap::parse(line_map_text)?;
    let base_dir = map.output.parent().unwrap_or_else(|| Path::new("/work"));

    let mut normalized = String::with_capacity(raw_synctex.len());
    for line in raw_synctex.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        let ending = &line[body.len()..];
        if let Some(rest) = body.strip_prefix("Input:")
            && let Some((tag, raw_path)) = rest.split_once(':')
        {
            let clean_path = normalize_synctex_input_path(raw_path, base_dir);
            normalized.push_str("Input:");
            normalized.push_str(tag);
            normalized.push(':');
            normalized.push_str(&clean_path);
            normalized.push_str(ending);
        } else {
            normalized.push_str(line);
        }
    }

    difftexr::synctex::rewrite(&normalized, &map, base_dir)
}

fn parse_options(options: JsValue) -> Result<DiffOptions, JsValue> {
    if options.is_undefined() || options.is_null() {
        Ok(DiffOptions::default())
    } else {
        serde_wasm_bindgen::from_value(options)
            .map_err(|e| JsValue::from_str(&format!("invalid options: {e}")))
    }
}

#[wasm_bindgen]
pub fn run_diff(old: &str, new_text: &str, options: JsValue) -> Result<JsValue, JsValue> {
    let opts = parse_options(options)?;
    let result = run_diff_inner(old, new_text, &opts).map_err(|e| JsValue::from_str(&e))?;
    serde_wasm_bindgen::to_value(&result)
        .map_err(|e| JsValue::from_str(&format!("failed to serialize diff result: {e}")))
}

#[wasm_bindgen]
pub fn run_project_diff(
    old_project: JsValue,
    new_project: JsValue,
    options: JsValue,
) -> Result<JsValue, JsValue> {
    let old_proj: ProjectInput = serde_wasm_bindgen::from_value(old_project)
        .map_err(|e| JsValue::from_str(&format!("invalid old project: {e}")))?;
    let new_proj: ProjectInput = serde_wasm_bindgen::from_value(new_project)
        .map_err(|e| JsValue::from_str(&format!("invalid new project: {e}")))?;
    let opts = parse_options(options)?;
    let result =
        run_project_diff_inner(&old_proj, &new_proj, &opts).map_err(|e| JsValue::from_str(&e))?;
    serde_wasm_bindgen::to_value(&result)
        .map_err(|e| JsValue::from_str(&format!("failed to serialize diff result: {e}")))
}

#[wasm_bindgen]
pub fn rewrite_log(raw_log: &str, line_map_text: &str) -> String {
    rewrite_log_inner(raw_log, line_map_text)
}

#[wasm_bindgen]
pub fn rewrite_synctex(raw_synctex: &str, line_map_text: &str) -> Result<String, JsValue> {
    rewrite_synctex_inner(raw_synctex, line_map_text).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(main_file: &str, files: &[(&str, &[u8])]) -> ProjectInput {
        ProjectInput {
            main_file: main_file.to_owned(),
            files: files
                .iter()
                .map(|(path, bytes)| ProjectFileInput {
                    path: (*path).to_owned(),
                    bytes: bytes.to_vec(),
                })
                .collect(),
        }
    }

    #[test]
    fn full_document_diff_and_line_map() {
        let old = "\\documentclass{article}\n\\begin{document}\nOld text.\n\\end{document}\n";
        let new = "\\documentclass{article}\n\\begin{document}\nNew text.\n\\end{document}\n";
        let res = run_diff_inner(old, new, &DiffOptions::default()).unwrap();

        assert!(!res.is_fragment);
        assert!(!res.uses_graphics);
        assert_eq!(res.wrapper_header_lines, 0);
        assert_eq!(res.compilable_text, res.text);
        assert!(res.text.contains("\\DIFdel{Old }"));
        assert!(res.text.contains("\\DIFadd{New }"));
        assert_eq!(res.source_files, vec!["new.tex"]);
        assert_eq!(res.line_map_file_indices, vec![0; res.line_map.len()]);
        assert!(res.old_images.is_empty());
        assert!(res.flatten_warnings.is_empty());

        let new_line_idx = res
            .text
            .lines()
            .position(|l| l.contains("\\DIFadd{New }"))
            .expect("diff text should contain added line");
        assert_eq!(res.line_map[new_line_idx], 3);

        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(parsed.output, PathBuf::from("/work/diff.tex"));
        assert_eq!(parsed.files, vec![PathBuf::from("/work/new.tex")]);
        assert_eq!(parsed.lines.len(), res.line_map.len());
        assert_eq!(parsed.lines[new_line_idx], (0, 3));
    }

    #[test]
    fn fragment_wrapping_and_log_rewriting() {
        let old = "First line.\nSecond line.\n";
        let new = "First line.\nSecond \\undefinedcommand line.\n";
        let res = run_diff_inner(old, new, &DiffOptions::default()).unwrap();

        assert!(res.is_fragment);
        assert!(res.wrapper_header_lines > 0);
        assert!(
            res.compilable_text
                .starts_with("\\documentclass{article}\n")
        );
        assert!(res.compilable_text.ends_with("\n\\end{document}\n"));

        let prefix = res
            .compilable_text
            .strip_suffix(&format!("{}\n\\end{{document}}\n", res.text))
            .expect("compilableText should wrap result.text");
        assert_eq!(
            prefix.bytes().filter(|&b| b == b'\n').count(),
            res.wrapper_header_lines as usize
        );

        let err_line_in_compilable = res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\undefinedcommand"))
            .expect("wrapped text should contain error command")
            + 1;

        let raw_log = format!(
            "This is pdfTeX\n\
             (./diff.tex\n\
             ! Undefined control sequence.\n\
             l.{err_line_in_compilable} Second \\undefinedcommand\n\
             )\n"
        );
        let rewritten = rewrite_log_inner(&raw_log, &res.line_map_text);
        assert!(rewritten.contains("new.tex"), "{rewritten}");
        assert!(
            rewritten.contains("l.2 Second \\undefinedcommand"),
            "{rewritten}"
        );
    }

    #[test]
    fn project_fragment_wrapping_prepends_header_lines() {
        let old = project("main.tex", &[("main.tex", b"Hello old.\n")]);
        let new = project(
            "main.tex",
            &[("main.tex", b"Hello new.\nBad \\oops line.\n")],
        );
        let res = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();

        assert!(res.is_fragment);
        assert!(res.wrapper_header_lines > 0);
        assert_eq!(res.source_files, vec!["main.tex"]);
        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(
            parsed.lines.len(),
            res.wrapper_header_lines as usize + res.line_map.len()
        );
        for entry in &parsed.lines[..res.wrapper_header_lines as usize] {
            assert_eq!(*entry, (0, 1));
        }

        let err_line = res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\oops"))
            .unwrap()
            + 1;
        let raw_log = format!(
            "This is pdfTeX\n(./diff.tex\n! Undefined control sequence.\nl.{err_line} Bad \\oops\n)\n"
        );
        let rewritten = rewrite_log_inner(&raw_log, &res.line_map_text);
        assert!(rewritten.contains("/work/main.tex"), "{rewritten}");
        assert!(rewritten.contains("l.2 Bad \\oops"), "{rewritten}");
    }

    #[test]
    fn multi_file_flatten_line_map_and_log_rewrite_for_included_file() {
        let old = project(
            "main.tex",
            &[
                (
                    "main.tex",
                    b"\\documentclass{article}\n\\begin{document}\nIntro.\n\\input{sections/ch1}\n\\end{document}\n",
                ),
                ("sections/ch1.tex", b"First paragraph.\nOld sentence.\n"),
            ],
        );
        let new = project(
            "main.tex",
            &[
                (
                    "main.tex",
                    b"\\documentclass{article}\n\\begin{document}\nIntro.\n\\input{sections/ch1}\n\\end{document}\n",
                ),
                (
                    "sections/ch1.tex",
                    b"First paragraph.\nNew \\badmacro sentence.\n",
                ),
            ],
        );
        let res = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();

        assert!(!res.is_fragment);
        assert_eq!(res.source_files, vec!["main.tex", "sections/ch1.tex"]);
        assert!(res.flatten_warnings.is_empty());

        let err_line_idx = res
            .text
            .lines()
            .position(|l| l.contains("\\badmacro"))
            .expect("diff text should contain included error macro");
        assert_eq!(res.line_map_file_indices[err_line_idx], 1);
        assert_eq!(res.line_map[err_line_idx], 2);

        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(parsed.output, PathBuf::from("/work/diff.tex"));
        assert_eq!(
            parsed.files,
            vec![
                PathBuf::from("/work/main.tex"),
                PathBuf::from("/work/sections/ch1.tex"),
            ]
        );
        assert_eq!(parsed.lines[err_line_idx], (1, 2));

        let err_line_1based = err_line_idx + 1;
        let raw_log = format!(
            "This is pdfTeX\n\
             (./diff.tex\n\
             ! Undefined control sequence.\n\
             l.{err_line_1based} ... \\badmacro\n\
             )\n"
        );
        let rewritten = rewrite_log_inner(&raw_log, &res.line_map_text);
        assert!(
            rewritten.contains("(/work/sections/ch1.tex"),
            "rewritten log should attribute error to included file:\n{rewritten}"
        );
        assert!(
            rewritten.contains("l.2 ... \\badmacro"),
            "rewritten log should map line number to line 2 of ch1.tex:\n{rewritten}"
        );
    }

    #[test]
    fn nested_main_file_resolves_relative_includes_and_paths() {
        let old = project(
            "./paper/main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\input{../shared/note}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Alpha.\n"),
                ("shared/note.tex", b"Shared old.\n"),
            ],
        );
        let new = project(
            "paper/./main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\input{../shared/note}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Beta.\n"),
                ("shared/note.tex", b"Shared new.\n"),
            ],
        );
        let res = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();

        assert_eq!(
            res.source_files,
            vec![
                "paper/main.tex",
                "paper/sections/intro.tex",
                "shared/note.tex",
            ]
        );
        assert!(res.text.contains("\\DIFdel{Alpha}"), "{}", res.text);
        assert!(res.text.contains("\\DIFadd{Beta}"), "{}", res.text);
        assert!(res.text.contains("\\DIFdel{old}"), "{}", res.text);
        assert!(res.text.contains("\\DIFadd{new}"), "{}", res.text);

        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(parsed.output, PathBuf::from("/work/paper/diff.tex"));
        assert_eq!(
            parsed.files,
            vec![
                PathBuf::from("/work/paper/main.tex"),
                PathBuf::from("/work/paper/sections/intro.tex"),
                PathBuf::from("/work/shared/note.tex"),
            ]
        );
    }

    #[test]
    fn flatten_false_and_missing_include_warnings() {
        let old = project(
            "main.tex",
            &[(
                "main.tex",
                b"\\documentclass{article}\n\\begin{document}\n\\input{sections/missing}\n\\end{document}\n",
            )],
        );
        let new = project(
            "main.tex",
            &[(
                "main.tex",
                b"\\documentclass{article}\n\\begin{document}\n\\input{sections/missing}\n\\end{document}\n",
            )],
        );
        let with_flatten = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();
        assert!(
            !with_flatten.flatten_warnings.is_empty(),
            "missing include should emit flatten warning"
        );

        let no_flatten = run_project_diff_inner(
            &old,
            &new,
            &DiffOptions {
                flatten: false,
                ..DiffOptions::default()
            },
        )
        .unwrap();
        assert!(no_flatten.flatten_warnings.is_empty());
        assert_eq!(no_flatten.source_files, vec!["main.tex"]);
    }

    #[test]
    fn graphics_comparison_modes_and_old_images_bytes() {
        let doc = b"\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\
            \\includegraphics{figures/changed}\n\
            \\includegraphics{figures/same}\n\
            \\end{document}\n";
        let old_changed = b"\x89PNG\r\n\x1a\nOLD-CHANGED-IMAGE-BYTES";
        let new_changed = b"\x89PNG\r\n\x1a\nNEW-CHANGED-IMAGE-BYTES";
        let same_img = b"\x89PNG\r\n\x1a\nUNCHANGED-IMAGE-BYTES";

        let old_proj = project(
            "main.tex",
            &[
                ("main.tex", doc),
                ("figures/changed.png", old_changed),
                ("figures/same.png", same_img),
            ],
        );
        let new_proj = project(
            "main.tex",
            &[
                ("main.tex", doc),
                ("figures/changed.png", new_changed),
                ("figures/same.png", same_img),
            ],
        );

        // 1. new-only: changed image is framed, unchanged is not, oldImages is empty.
        let new_only = run_project_diff_inner(
            &old_proj,
            &new_proj,
            &DiffOptions {
                graphics_markup: "new-only".to_owned(),
                ..DiffOptions::default()
            },
        )
        .unwrap();
        assert!(new_only.uses_graphics, "{}", new_only.text);
        assert!(new_only.old_images.is_empty());
        assert!(
            new_only.text.contains(
                "\\DIFgraphicsnext%DIFAUXCMD\n\\DIFaddFL{\\includegraphics{figures/changed}}"
            ),
            "{}",
            new_only.text
        );
        assert!(
            !new_only
                .text
                .contains("\\DIFaddFL{\\includegraphics{figures/same}}"),
            "unchanged image must stay unframed:\n{}",
            new_only.text
        );

        // 2. both: changed image shows old image copy and returns exact old bytes.
        let both = run_project_diff_inner(
            &old_proj,
            &new_proj,
            &DiffOptions {
                graphics_markup: "both".to_owned(),
                ..DiffOptions::default()
            },
        )
        .unwrap();
        assert!(both.uses_graphics, "{}", both.text);
        assert_eq!(both.old_images.len(), 1);
        assert!(
            both.old_images[0].path.starts_with("difftexr-old-images/"),
            "{}",
            both.old_images[0].path
        );
        assert_eq!(both.old_images[0].bytes, old_changed);
        assert!(
            both.text.contains("\\DIFgraphicsboth{")
                && both.text.contains(&both.old_images[0].path),
            "diff output should reference old image path {}:\n{}",
            both.old_images[0].path,
            both.text
        );
        assert!(
            !both
                .text
                .contains("\\DIFaddFL{\\includegraphics{figures/same}}"),
            "unchanged image must stay unframed:\n{}",
            both.text
        );

        // 3. none: neither image is framed and no oldImages are returned.
        let none = run_project_diff_inner(
            &old_proj,
            &new_proj,
            &DiffOptions {
                graphics_markup: "none".to_owned(),
                ..DiffOptions::default()
            },
        )
        .unwrap();
        assert!(!none.uses_graphics, "{}", none.text);
        assert!(none.old_images.is_empty());

        // 4. All images unchanged -> uses_graphics is false even under both.
        let unchanged = run_project_diff_inner(
            &old_proj,
            &old_proj,
            &DiffOptions {
                graphics_markup: "both".to_owned(),
                ..DiffOptions::default()
            },
        )
        .unwrap();
        assert!(!unchanged.uses_graphics, "{}", unchanged.text);
        assert!(unchanged.old_images.is_empty());
    }

    #[test]
    fn relocated_subfile_graphics_are_marked_unknown() {
        let main = b"\\documentclass{article}\n\\usepackage{graphicx}\n\\usepackage{subfiles}\n\
            \\begin{document}\n\\subfile{sub/ch}\n\\end{document}\n";
        let sub = b"\\documentclass[../main]{subfiles}\n\\begin{document}\n\
            \\includegraphics{fig}\n\\end{document}\n";
        let old_proj = project(
            "main.tex",
            &[
                ("main.tex", main),
                ("sub/ch.tex", sub),
                ("fig.png", b"ROOT-OLD"),
                ("sub/fig.png", b"SUB-SAME"),
            ],
        );
        let new_proj = project(
            "main.tex",
            &[
                ("main.tex", main),
                ("sub/ch.tex", sub),
                ("fig.png", b"ROOT-NEW"),
                ("sub/fig.png", b"SUB-SAME"),
            ],
        );
        let res = run_project_diff_inner(
            &old_proj,
            &new_proj,
            &DiffOptions {
                graphics_markup: "both".to_owned(),
                ..DiffOptions::default()
            },
        )
        .unwrap();
        // Because the image stands in a relocated \subfile, its resolution is
        // forced to Unknown rather than comparing the root directory's fig.png.
        assert!(!res.uses_graphics, "{}", res.text);
        assert!(res.old_images.is_empty());
    }

    #[test]
    fn rewrite_log_preserves_newline_before_footer_when_input_is_trimmed() {
        let old = "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n";
        let new =
            "\\documentclass{article}\n\\begin{document}\nHello \\undefinedcmd.\n\\end{document}\n";
        let res = run_diff_inner(old, new, &DiffOptions::default()).unwrap();
        let err_line = res
            .text
            .lines()
            .position(|l| l.contains("\\undefinedcmd"))
            .unwrap()
            + 1;

        // BusyTeX often trims trailing newlines from log output.
        let trimmed_log = format!(
            "This is pdfTeX\n\
             (./diff.tex\n\
             ! Undefined control sequence.\n\
             l.{err_line} Hello \\undefinedcmd."
        );
        assert!(!trimmed_log.ends_with('\n'));

        let rewritten = rewrite_log_inner(&trimmed_log, &res.line_map_text);
        let lines: Vec<&str> = rewritten.lines().collect();
        let last = *lines.last().expect("rewritten log should have footer line");
        assert!(
            last.starts_with("% difftexr log 1 "),
            "footer must be on its own line:\n{rewritten}"
        );
        let diag_line = lines
            .iter()
            .find(|l| l.contains("l.3 Hello \\undefinedcmd."))
            .expect("rewritten log should contain mapped diagnostic line");
        assert!(
            !diag_line.contains("% difftexr log 1 "),
            "footer must not be glued onto diagnostic line: {diag_line:?}"
        );
    }

    #[test]
    fn options_deserialization_and_validation() {
        let empty: DiffOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.style, "underline");
        assert_eq!(empty.math_markup, "whole");
        assert_eq!(empty.citation_markup, "whole");
        assert_eq!(empty.graphics_markup, "new-only");
        assert!(empty.flatten);
        assert_eq!(empty.add_color, "blue");
        assert_eq!(empty.del_color, "red");
        assert!(empty.text_commands.is_empty());
        assert_eq!(empty.time_limit_ms, Some(10_000));

        let custom: DiffOptions = serde_json::from_str(
            r#"{
                "style": "cfont",
                "mathMarkup": "fine",
                "citationMarkup": "keys",
                "graphicsMarkup": "both",
                "flatten": false,
                "addColor": "HTML:1f77b4",
                "delColor": "red!70!black",
                "textCommands": ["\\tag", ""],
                "timeLimitMs": null
            }"#,
        )
        .unwrap();
        let opts = custom.to_difftexr_options().unwrap();
        assert_eq!(opts.style, Style::Cfont);
        assert_eq!(opts.math_markup, MathMarkup::Fine);
        assert_eq!(opts.citation_markup, CitationMarkup::Keys);
        assert_eq!(opts.graphics_markup, GraphicsMarkup::Both);
        assert!(!custom.flatten);
        assert_eq!(opts.text_commands, vec![TextCommand::new("tag")]);
        assert_eq!(opts.time_limit, None);

        let bad_color = DiffOptions {
            add_color: "not valid!".to_owned(),
            ..DiffOptions::default()
        };
        let err = run_diff_inner("a", "b", &bad_color).unwrap_err();
        assert!(err.contains("addColor"), "{err}");

        let bad_style = DiffOptions {
            style: "bold".to_owned(),
            ..DiffOptions::default()
        };
        let err = run_diff_inner("a", "b", &bad_style).unwrap_err();
        assert!(err.contains("style"), "{err}");

        let bad_graphics = DiffOptions {
            graphics_markup: "invalid".to_owned(),
            ..DiffOptions::default()
        };
        let err = run_diff_inner("a", "b", &bad_graphics).unwrap_err();
        assert!(err.contains("graphicsMarkup"), "{err}");
    }

    #[test]
    fn path_normalization_rejects_escape_and_absolute() {
        assert_eq!(
            normalize_rel_path("./main.tex").as_deref(),
            Some("main.tex")
        );
        assert_eq!(
            normalize_rel_path("paper/./main.tex").as_deref(),
            Some("paper/main.tex")
        );
        assert_eq!(
            normalize_rel_path("paper\\sections\\intro.tex").as_deref(),
            Some("paper/sections/intro.tex")
        );
        // Any ".." segment is rejected for uploaded project paths (JS/Rust parity),
        // while resolve_from_root still resolves safe LaTeX relative includes inside root.
        assert_eq!(normalize_rel_path("paper/./sub/../main.tex"), None);
        assert_eq!(normalize_rel_path("../outside.tex"), None);
        assert_eq!(
            resolve_from_root("paper/sub", Path::new("../main.tex")).as_deref(),
            Some("paper/main.tex")
        );
        assert_eq!(
            resolve_from_root("paper", Path::new("../../outside.tex")),
            None
        );
        assert_eq!(normalize_rel_path("/abs/main.tex"), None);
        assert_eq!(normalize_rel_path("\\abs\\main.tex"), None);
        assert_eq!(normalize_rel_path("C:main.tex"), None);
        assert_eq!(normalize_rel_path("C:/main.tex"), None);
        assert_eq!(normalize_rel_path("d:\\paper\\main.tex"), None);
        assert_eq!(normalize_rel_path("./C:/main.tex"), None);
        assert_eq!(normalize_rel_path("a/C:b.tex"), None);
        assert_eq!(normalize_rel_path("bad\nname.tex"), None);
        assert_eq!(normalize_rel_path("bad\0name.tex"), None);
        assert_eq!(normalize_rel_path("bad\tname.tex"), None);
        assert_eq!(normalize_rel_path("bad\x1fname.tex"), None);
        assert_eq!(normalize_rel_path("bad\x7fname.tex"), None);
        assert_eq!(normalize_rel_path("dir/"), None);
        assert_eq!(normalize_rel_path(""), None);
        assert_eq!(normalize_rel_path("."), None);
    }

    #[test]
    fn project_validation_rejects_duplicates_prefix_conflicts_bad_paths_and_missing_main() {
        let valid = project("main.tex", &[("main.tex", b"Hello.\n")]);

        // Duplicate canonical paths
        let dup = project(
            "main.tex",
            &[("main.tex", b"First.\n"), ("./main.tex", b"Second.\n")],
        );
        let err = run_project_diff_inner(&dup, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("duplicate canonical path"), "{err}");

        // File/directory prefix conflict: file first, then nested path
        let conflict_fwd = project(
            "main.tex",
            &[
                ("main.tex", b"Hello.\n"),
                ("foo", b"file"),
                ("foo/bar.tex", b"nested"),
            ],
        );
        let err =
            run_project_diff_inner(&conflict_fwd, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("path conflict"), "{err}");

        // File/directory prefix conflict: nested path first, then file
        let conflict_rev = project(
            "main.tex",
            &[
                ("main.tex", b"Hello.\n"),
                ("foo/bar.tex", b"nested"),
                ("foo", b"file"),
            ],
        );
        let err =
            run_project_diff_inner(&valid, &conflict_rev, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("path conflict"), "{err}");

        // Case-insensitive file/directory prefix conflicts (both orderings)
        let ci_conflict_1 = project(
            "Paper/main.tex",
            &[("Paper/main.tex", b"Hello.\n"), ("paper", b"file")],
        );
        let err =
            run_project_diff_inner(&ci_conflict_1, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("path conflict"), "{err}");

        let ci_conflict_2 = project(
            "Paper/main.tex",
            &[("paper", b"file"), ("Paper/main.tex", b"Hello.\n")],
        );
        let err =
            run_project_diff_inner(&valid, &ci_conflict_2, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("path conflict"), "{err}");

        // Control character in file path
        let ctrl_file = project(
            "main.tex",
            &[("main.tex", b"Hello.\n"), ("sec\ntion.tex", b"x")],
        );
        let err = run_project_diff_inner(&ctrl_file, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid file path"), "{err}");

        // Windows drive prefix in file path and mainFile
        let drive_file = project(
            "main.tex",
            &[("main.tex", b"Hello.\n"), ("C:/secret.tex", b"x")],
        );
        let err = run_project_diff_inner(&drive_file, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid file path"), "{err}");

        let drive_main = project("C:\\main.tex", &[("main.tex", b"Hello.\n")]);
        let err = run_project_diff_inner(&drive_main, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid old mainFile"), "{err}");

        // Control character in mainFile
        let ctrl_main = project("main\x7f.tex", &[("main.tex", b"Hello.\n")]);
        let err = run_project_diff_inner(&valid, &ctrl_main, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid new mainFile"), "{err}");

        // Missing mainFile in project files
        let missing_main = project("missing.tex", &[("main.tex", b"Hello.\n")]);
        let err =
            run_project_diff_inner(&valid, &missing_main, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("was not found in project files"), "{err}");
    }

    #[test]
    fn resource_budgets_reject_oversized_projects_files_and_flattened_expansion() {
        let small = project("main.tex", &[("main.tex", b"Hello.\n")]);

        // 1. Project total byte budget (> 50 MiB)
        let big_project = ProjectInput {
            main_file: "main.tex".to_owned(),
            files: vec![
                ProjectFileInput {
                    path: "main.tex".to_owned(),
                    bytes: b"Hello.\n".to_vec(),
                },
                ProjectFileInput {
                    path: "huge.bin".to_owned(),
                    bytes: vec![0u8; MAX_PROJECT_BYTES],
                },
            ],
        };
        let err =
            run_project_diff_inner(&big_project, &small, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("exceeds maximum total size"), "{err}");

        // 2. Project file count limit (> 500 files)
        let many_files = ProjectInput {
            main_file: "f0.tex".to_owned(),
            files: (0..=MAX_PROJECT_FILES)
                .map(|i| ProjectFileInput {
                    path: format!("f{i}.tex"),
                    bytes: b"x".to_vec(),
                })
                .collect(),
        };
        let err = run_project_diff_inner(&many_files, &small, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("exceeding maximum"), "{err}");

        // 3. Flattened expansion budget (> 16 MiB) via exponential \input DAG
        // Each level includes the next level twice; 20 levels * 1 KiB leaf = 1 GiB
        // if unbounded, while total project bytes is under 3 KiB.
        let mut bomb_files = Vec::new();
        for level in 0..20 {
            let next = level + 1;
            let content = format!("\\input{{l{next}}}\n\\input{{l{next}}}\n");
            bomb_files.push(ProjectFileInput {
                path: format!("l{level}.tex"),
                bytes: content.into_bytes(),
            });
        }
        bomb_files.push(ProjectFileInput {
            path: "l20.tex".to_owned(),
            bytes: vec![b'a'; 1024],
        });
        let bomb_project = ProjectInput {
            main_file: "l0.tex".to_owned(),
            files: bomb_files,
        };
        let err =
            run_project_diff_inner(&small, &bomb_project, &DiffOptions::default()).unwrap_err();
        assert!(
            err.contains("flattened document exceeds maximum size"),
            "{err}"
        );

        // 4. Single-file run_diff_inner budget (> 16 MiB)
        let oversized_str = "a".repeat(MAX_FLATTENED_BYTES + 1);
        let err = run_diff_inner(&oversized_str, "b", &DiffOptions::default()).unwrap_err();
        assert!(err.contains("exceeds maximum size"), "{err}");
    }

    #[test]
    fn output_name_option_sets_line_map_output_and_validates() {
        let opts: DiffOptions =
            serde_json::from_str(r#"{"outputName": "__difftexr_diff.tex"}"#).unwrap();
        assert_eq!(opts.validated_output_name().unwrap(), "__difftexr_diff.tex");

        // Null / omitted outputName falls back to "diff.tex"
        let default_opts: DiffOptions = serde_json::from_str(r#"{"outputName": null}"#).unwrap();
        assert_eq!(default_opts.validated_output_name().unwrap(), "diff.tex");

        // run_diff_inner uses custom outputName in LineMap.output
        let res = run_diff_inner(
            "\\documentclass{article}\n\\begin{document}\nOld.\n\\end{document}\n",
            "\\documentclass{article}\n\\begin{document}\nNew \\badcmd.\n\\end{document}\n",
            &opts,
        )
        .unwrap();
        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(parsed.output, PathBuf::from("/work/__difftexr_diff.tex"));

        // run_project_diff_inner combines new_main_dir + outputName in LineMap.output
        let old = project(
            "paper/main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{diff}\n\\end{document}\n",
                ),
                ("paper/diff.tex", b"Old section.\n"),
            ],
        );
        let new = project(
            "paper/main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{diff}\n\\end{document}\n",
                ),
                ("paper/diff.tex", b"New \\badcmd section.\n"),
            ],
        );
        let proj_res = run_project_diff_inner(&old, &new, &opts).unwrap();
        let proj_parsed = LineMap::parse(&proj_res.line_map_text).unwrap();
        assert_eq!(
            proj_parsed.output,
            PathBuf::from("/work/paper/__difftexr_diff.tex")
        );

        let err_line = proj_res
            .text
            .lines()
            .position(|l| l.contains("\\badcmd"))
            .unwrap()
            + 1;
        let raw_log = format!(
            "This is pdfTeX\n\
             (./paper/__difftexr_diff.tex\n\
             ! Undefined control sequence.\n\
             l.{err_line} New \\badcmd section.\n\
             )\n"
        );
        let rewritten = rewrite_log_inner(&raw_log, &proj_res.line_map_text);
        assert!(rewritten.contains("/work/paper/diff.tex"), "{rewritten}");
        assert!(
            rewritten.contains("l.1 New \\badcmd section."),
            "{rewritten}"
        );

        // Invalid outputName values are rejected
        let too_long = format!("{}.tex", "a".repeat(MAX_PATH_LEN));
        let bad_names: Vec<&str> = vec![
            "",
            " ",
            " diff.tex",
            "diff.tex ",
            ".",
            "..",
            "a..b.tex",
            "sub/diff.tex",
            "sub\\diff.tex",
            "C:diff.tex",
            "foo:bar.tex",
            "diff*.tex",
            "diff?.tex",
            "diff\"a.tex",
            "diff<a>.tex",
            "diff|b.tex",
            "diff\n.tex",
            "diff\0.tex",
            "diff\x7f.tex",
            OLD_IMAGES_DIR,
            &too_long,
        ];
        for bad in bad_names {
            let bad_opts = DiffOptions {
                output_name: Some(bad.to_owned()),
                ..DiffOptions::default()
            };
            let err = run_diff_inner("a", "b", &bad_opts).unwrap_err();
            assert!(
                err.contains("outputName"),
                "expected outputName error for {bad:?}, got: {err}"
            );
            let err = run_project_diff_inner(&old, &new, &bad_opts).unwrap_err();
            assert!(
                err.contains("outputName"),
                "expected outputName error for {bad:?}, got: {err}"
            );
        }
    }

    #[test]
    fn path_length_and_depth_bounds_are_enforced() {
        assert_eq!(MAX_PATH_LEN, 512);
        assert_eq!(MAX_PATH_DEPTH, 32);
        assert_eq!(MAX_PROJECT_FILES, 500);
        assert_eq!(MAX_PROJECT_BYTES, 50 * 1024 * 1024);
        assert_eq!(MAX_FLATTENED_BYTES, 16 * 1024 * 1024);

        let exact_len = format!("{}.tex", "a".repeat(MAX_PATH_LEN - 4));
        assert_eq!(exact_len.len(), MAX_PATH_LEN);
        assert_eq!(
            normalize_rel_path(&exact_len).as_deref(),
            Some(exact_len.as_str())
        );

        let over_len = format!("{}.tex", "a".repeat(MAX_PATH_LEN - 3));
        assert_eq!(over_len.len(), MAX_PATH_LEN + 1);
        assert_eq!(normalize_rel_path(&over_len), None);
        assert_eq!(resolve_from_root("", Path::new(&over_len)), None);

        // UTF-8 multi-byte path length is bounded by MAX_PATH_LEN UTF-8 bytes
        let utf8_exact = "é".repeat(MAX_PATH_LEN / 2);
        assert_eq!(utf8_exact.len(), MAX_PATH_LEN);
        assert_eq!(
            normalize_rel_path(&utf8_exact).as_deref(),
            Some(utf8_exact.as_str())
        );
        let utf8_over = "é".repeat(MAX_PATH_LEN / 2 + 1);
        assert_eq!(utf8_over.len(), MAX_PATH_LEN + 2);
        assert_eq!(normalize_rel_path(&utf8_over), None);

        let exact_depth = format!("{}f.tex", "d/".repeat(MAX_PATH_DEPTH - 1));
        assert_eq!(exact_depth.split('/').count(), MAX_PATH_DEPTH);
        assert_eq!(
            normalize_rel_path(&exact_depth).as_deref(),
            Some(exact_depth.as_str())
        );
        assert_eq!(
            resolve_from_root("", Path::new(&exact_depth)).as_deref(),
            Some(exact_depth.as_str())
        );

        let over_depth = format!("{}f.tex", "d/".repeat(MAX_PATH_DEPTH));
        assert_eq!(over_depth.split('/').count(), MAX_PATH_DEPTH + 1);
        assert_eq!(normalize_rel_path(&over_depth), None);
        assert_eq!(resolve_from_root("", Path::new(&over_depth)), None);

        // Resolving a relative path from a nested root must also enforce combined depth & length
        let deep_root = vec!["d"; MAX_PATH_DEPTH - 1].join("/");
        assert_eq!(
            resolve_from_root(&deep_root, Path::new("f.tex")).as_deref(),
            Some(exact_depth.as_str())
        );
        assert_eq!(resolve_from_root(&deep_root, Path::new("sub/f.tex")), None);

        // Project ingestion rejects paths exceeding MAX_PATH_LEN or MAX_PATH_DEPTH
        let valid = project("main.tex", &[("main.tex", b"Hello.\n")]);
        let too_long_proj = project("main.tex", &[("main.tex", b"Hello.\n"), (&over_len, b"x")]);
        let err =
            run_project_diff_inner(&too_long_proj, &valid, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid file path"), "{err}");

        let too_deep_proj = project(
            "main.tex",
            &[("main.tex", b"Hello.\n"), (&over_depth, b"x")],
        );
        let err =
            run_project_diff_inner(&valid, &too_deep_proj, &DiffOptions::default()).unwrap_err();
        assert!(err.contains("invalid file path"), "{err}");
    }

    #[test]
    fn old_images_dir_avoids_root_and_nested_collisions() {
        let doc = b"\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\
            \\includegraphics{fig}\n\\end{document}\n";
        let old_img = b"\x89PNG\r\n\x1a\nOLD-BYTES";
        let new_img = b"\x89PNG\r\n\x1a\nNEW-BYTES";
        let both_opts = DiffOptions {
            graphics_markup: "both".to_owned(),
            ..DiffOptions::default()
        };

        // 1. Root collision (case-insensitive directory prefix in new project)
        let old_root = project("main.tex", &[("main.tex", doc), ("fig.png", old_img)]);
        let new_root = project(
            "main.tex",
            &[
                ("main.tex", doc),
                ("fig.png", new_img),
                ("Difftexr-Old-Images/keep.png", b"USER-ASSET"),
            ],
        );
        let res_root = run_project_diff_inner(&old_root, &new_root, &both_opts).unwrap();
        assert_eq!(res_root.old_images.len(), 1);
        assert!(
            res_root.old_images[0]
                .path
                .starts_with("difftexr-old-images-2/"),
            "{}",
            res_root.old_images[0].path
        );
        assert!(
            res_root.text.contains(&res_root.old_images[0].path),
            "{}",
            res_root.text
        );
        assert_eq!(res_root.old_images[0].bytes, old_img);

        // 2. Root collision with both difftexr-old-images and custom outputName
        let opts_with_output_collision = DiffOptions {
            graphics_markup: "both".to_owned(),
            output_name: Some("difftexr-old-images-2".to_owned()),
            ..DiffOptions::default()
        };
        let res_out_col =
            run_project_diff_inner(&old_root, &new_root, &opts_with_output_collision).unwrap();
        assert_eq!(res_out_col.old_images.len(), 1);
        assert!(
            res_out_col.old_images[0]
                .path
                .starts_with("difftexr-old-images-3/"),
            "{}",
            res_out_col.old_images[0].path
        );
        assert!(
            res_out_col.text.contains(&res_out_col.old_images[0].path),
            "{}",
            res_out_col.text
        );

        // 3. Nested mainFile: file and directory collisions under paper/
        let old_nested = project(
            "paper/main.tex",
            &[("paper/main.tex", doc), ("paper/fig.png", old_img)],
        );
        let new_nested = project(
            "paper/main.tex",
            &[
                ("paper/main.tex", doc),
                ("paper/fig.png", new_img),
                ("paper/difftexr-old-images", b"USER-FILE"),
                ("paper/difftexr-old-images-2/keep.png", b"USER-FILE-2"),
            ],
        );
        let res_nested = run_project_diff_inner(&old_nested, &new_nested, &both_opts).unwrap();
        assert_eq!(res_nested.old_images.len(), 1);
        assert!(
            res_nested.old_images[0]
                .path
                .starts_with("difftexr-old-images-3/"),
            "{}",
            res_nested.old_images[0].path
        );
        assert!(
            res_nested.text.contains(&res_nested.old_images[0].path),
            "{}",
            res_nested.text
        );

        // 4. Nested mainFile with unrelated root difftexr-old-images/ does not collide
        let new_nested_no_col = project(
            "paper/main.tex",
            &[
                ("paper/main.tex", doc),
                ("paper/fig.png", new_img),
                ("difftexr-old-images/unrelated.png", b"ROOT-ONLY"),
            ],
        );
        let res_no_col =
            run_project_diff_inner(&old_nested, &new_nested_no_col, &both_opts).unwrap();
        assert_eq!(res_no_col.old_images.len(), 1);
        assert!(
            res_no_col.old_images[0]
                .path
                .starts_with("difftexr-old-images/"),
            "{}",
            res_no_col.old_images[0].path
        );

        // 5. Defensive loop bound: if new_main_dir itself conflicts with a file
        // in a synthetic MemoryFiles, choose_old_images_dir returns Err cleanly.
        let mut synthetic_files = HashMap::new();
        synthetic_files.insert("paper".to_owned(), b"file".to_vec());
        let synthetic = MemoryFiles {
            root: "Paper".to_owned(),
            files: synthetic_files,
            read_bytes: AtomicUsize::new(0),
            budget_exceeded: AtomicBool::new(false),
        };
        let err = choose_old_images_dir(&synthetic, "Paper", "diff.tex").unwrap_err();
        assert!(
            err.contains("unable to choose a collision-free old images directory"),
            "{err}"
        );
    }

    #[test]
    fn fragment_wrapper_includes_math_and_graphics_packages_with_exact_line_map() {
        let old = project(
            "fragment.tex",
            &[
                (
                    "fragment.tex",
                    b"\\begin{align*}\na &= b\n\\end{align*}\n\\includegraphics{fig.png}\n",
                ),
                ("fig.png", b"\x89PNG\r\n\x1a\nSAME"),
            ],
        );
        let new = project(
            "fragment.tex",
            &[
                (
                    "fragment.tex",
                    b"\\begin{align*}\na &= c \\unknownmath\n\\end{align*}\n\\includegraphics{fig.png}\n",
                ),
                ("fig.png", b"\x89PNG\r\n\x1a\nSAME"),
            ],
        );
        let res = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();

        assert!(res.is_fragment);
        // Image is unchanged so uses_graphics is false, yet graphicx must still
        // be loaded in the fragment wrapper.
        assert!(!res.uses_graphics);
        assert!(
            res.compilable_text
                .starts_with("\\documentclass{article}\n\\usepackage{amsmath,amssymb,graphicx}\n"),
            "fragment wrapper must load amsmath, amssymb, and graphicx:\n{}",
            res.compilable_text
        );
        assert!(res.compilable_text.ends_with("\n\\end{document}\n"));

        let prefix = res
            .compilable_text
            .strip_suffix(&format!("{}\n\\end{{document}}\n", res.text))
            .expect("compilableText should wrap result.text");
        let actual_header_lines = prefix.bytes().filter(|&b| b == b'\n').count();
        assert_eq!(actual_header_lines, res.wrapper_header_lines as usize);

        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(
            parsed.lines.len(),
            res.wrapper_header_lines as usize + res.line_map.len()
        );
        for entry in &parsed.lines[..res.wrapper_header_lines as usize] {
            assert_eq!(*entry, (0, 1));
        }

        let err_line_in_compilable = res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\unknownmath"))
            .expect("wrapped fragment should contain \\unknownmath")
            + 1;
        let raw_log = format!(
            "This is pdfTeX\n\
             (./diff.tex\n\
             ! Undefined control sequence.\n\
             l.{err_line_in_compilable} a &= c \\unknownmath\n\
             )\n"
        );
        let rewritten = rewrite_log_inner(&raw_log, &res.line_map_text);
        assert!(rewritten.contains("/work/fragment.tex"), "{rewritten}");
        assert!(
            rewritten.contains("l.2 a &= c \\unknownmath"),
            "rewritten log should map to line 2 of fragment.tex:\n{rewritten}"
        );
    }

    #[test]
    fn rewrite_synctex_handles_single_nested_fragment_and_unflattened() {
        // 1. Single-file with BusyTeX root + `/./` segment
        let old_single =
            "\\documentclass{article}\n\\begin{document}\nOld line.\n\\end{document}\n";
        let new_single =
            "\\documentclass{article}\n\\begin{document}\nNew line.\n\\end{document}\n";
        let single_res = run_diff_inner(old_single, new_single, &DiffOptions::default()).unwrap();
        let new_line_num = single_res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\DIFadd{New"))
            .unwrap()
            + 1;
        let single_synctex = format!(
            "SyncTeX Version:1\n\
             Input:1:/home/web_user/project_dir/./diff.tex\n\
             Input:2:/texlive/texmf-dist/tex/latex/base/article.cls\n\
             Output:pdf\n\
             Magnification:1000\n\
             Unit:1\n\
             X Offset:0\n\
             Y Offset:0\n\
             Content:\n\
             !123\n\
             {{1\n\
             (1,{new_line_num}:4718592,9437184:1310720,786432,0\n\
             )\n\
             }}1\n\
             !42\n"
        );
        let rewritten_single =
            rewrite_synctex_inner(&single_synctex, &single_res.line_map_text).unwrap();
        assert!(
            rewritten_single.contains("Input:3:/work/new.tex"),
            "{rewritten_single}"
        );
        assert!(
            rewritten_single.contains("h") || rewritten_single.contains("(3,3:"),
            "{rewritten_single}"
        );
        let lines_single: Vec<&str> = rewritten_single.lines().collect();
        let first_bang = rewritten_single.find('!').unwrap();
        assert!(
            lines_single.iter().any(|l| l == &format!("!{first_bang}")),
            "{rewritten_single}"
        );

        // 2. Nested multi-file flattened project under `paper/`
        let nested_old = project(
            "paper/main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Intro baseline.\n"),
            ],
        );
        let nested_new = project(
            "paper/main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Intro revised sentence.\n"),
            ],
        );
        let nested_res =
            run_project_diff_inner(&nested_old, &nested_new, &DiffOptions::default()).unwrap();
        let intro_line = nested_res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\DIFadd{revised"))
            .unwrap()
            + 1;
        let nested_synctex = format!(
            "SyncTeX Version:1\n\
             Input:1:/home/web_user/project_dir/paper/./diff.tex\n\
             Output:pdf\n\
             Content:\n\
             !1\n\
             {{1\n\
             (1,{intro_line}:4718592,9437184:1310720,786432,0\n\
             )\n\
             }}1\n"
        );
        let rewritten_nested =
            rewrite_synctex_inner(&nested_synctex, &nested_res.line_map_text).unwrap();
        assert!(
            rewritten_nested.contains("Input:2:/work/paper/main.tex"),
            "{rewritten_nested}"
        );
        assert!(
            rewritten_nested.contains("Input:3:/work/paper/sections/intro.tex"),
            "{rewritten_nested}"
        );
        assert!(
            rewritten_nested.contains("(3,1:4718592,9437184:1310720,786432,0"),
            "expected included section line 1:\n{rewritten_nested}"
        );

        // 3. Fragment mode maps wrapper-offset lines back to original fragment lines
        let frag_res = run_diff_inner(
            "First.\nSecond.\n",
            "First.\nUpdated.\n",
            &DiffOptions::default(),
        )
        .unwrap();
        assert!(frag_res.is_fragment);
        let frag_diff_line = frag_res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\DIFadd{Updated"))
            .unwrap()
            + 1;
        let frag_synctex = format!(
            "SyncTeX Version:1\n\
             Input:1:./diff.tex\n\
             Output:pdf\n\
             Content:\n\
             !1\n\
             {{1\n\
             x1,{frag_diff_line}:4718592,9437184\n\
             }}1\n"
        );
        let rewritten_frag = rewrite_synctex_inner(&frag_synctex, &frag_res.line_map_text).unwrap();
        assert!(
            rewritten_frag.contains("x2,2:4718592,9437184"),
            "fragment line 2 expected:\n{rewritten_frag}"
        );

        // 4. Unflattened project preserves direct child inputs alongside main diff rewriting
        let unflat_opts = DiffOptions {
            flatten: false,
            ..DiffOptions::default()
        };
        let unflat_res = run_project_diff_inner(&nested_old, &nested_new, &unflat_opts).unwrap();
        let main_doc_line = unflat_res
            .compilable_text
            .lines()
            .position(|l| l.contains("\\input{sections/intro}"))
            .unwrap()
            + 1;
        let unflat_synctex = format!(
            "SyncTeX Version:1\n\
             Input:1:/home/web_user/project_dir/paper/diff.tex\n\
             Input:2:/home/web_user/project_dir/paper/sections/intro.tex\n\
             Output:pdf\n\
             Content:\n\
             !1\n\
             {{1\n\
             (1,{main_doc_line}:4718592,9437184:100,100,0\n\
             x2,1:5000000,9437184\n\
             )\n\
             }}1\n"
        );
        let rewritten_unflat =
            rewrite_synctex_inner(&unflat_synctex, &unflat_res.line_map_text).unwrap();
        assert!(
            rewritten_unflat.contains("Input:2:/work/paper/sections/intro.tex"),
            "{rewritten_unflat}"
        );
        assert!(
            rewritten_unflat.contains("Input:3:/work/paper/main.tex"),
            "{rewritten_unflat}"
        );
        assert!(
            rewritten_unflat.contains("(3,3:") && rewritten_unflat.contains("x2,1:"),
            "{rewritten_unflat}"
        );

        // 5. Rejects traversal above /work while allowing valid sibling paths inside /work
        let escape_synctex = format!(
            "SyncTeX Version:1\n\
             Input:1:/home/web_user/project_dir/paper/diff.tex\n\
             Input:2:/home/web_user/project_dir/paper/../sections/intro.tex\n\
             Input:3:/home/web_user/project_dir/paper/../../shared/chapter.tex\n\
             Output:pdf\n\
             Content:\n\
             !1\n\
             {{1\n\
             (1,{main_doc_line}:4718592,9437184:100,100,0\n\
             x2,1:5000000,9437184\n\
             x3,1:5000000,9000000\n\
             )\n\
             }}1\n"
        );
        let rewritten_escape =
            rewrite_synctex_inner(&escape_synctex, &unflat_res.line_map_text).unwrap();
        assert!(
            rewritten_escape.contains("Input:2:/work/sections/intro.tex"),
            "{rewritten_escape}"
        );
        assert!(
            !rewritten_escape.contains("Input:3:/work/shared/chapter.tex"),
            "{rewritten_escape}"
        );
        assert!(
            rewritten_escape
                .contains("Input:3:/home/web_user/project_dir/paper/../../shared/chapter.tex"),
            "{rewritten_escape}"
        );
    }

    #[test]
    fn rewrite_log_returns_raw_on_error() {
        let raw = "not a matching log";
        assert_eq!(rewrite_log_inner(raw, "invalid map"), raw);

        let res = run_diff_inner("a", "b", &DiffOptions::default()).unwrap();
        assert_eq!(rewrite_log_inner(raw, &res.line_map_text), raw);
    }

    #[test]
    fn version_is_non_empty() {
        assert_eq!(version(), env!("CARGO_PKG_VERSION"));
    }
}
