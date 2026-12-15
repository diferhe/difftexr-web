use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use difftexr::graphics::{self, Graphics, Resolution};
use difftexr::project::{self, FileError, Files, Probe};
use difftexr::synctex::LineMap;
use difftexr::{CitationMarkup, Colour, GraphicsMarkup, MathMarkup, Style, TextCommand};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const OLD_IMAGES_DIR: &str = "difftexr-old-images";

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
        }
    }
}

impl DiffOptions {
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

/// Normalizes a relative POSIX path, stripping `./` and resolving `..` safely
/// within the project root. Returns `None` if the path is empty, absolute, or
/// escapes above the root.
fn normalize_rel_path(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    if normalized.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Resolves `rel` relative to `root` (a normalized project-relative directory,
/// or `""` for the project root), returning a normalized project-relative path
/// or `None` if `rel` is absolute or escapes above the project root.
fn resolve_from_root(root: &str, rel: &Path) -> Option<String> {
    if rel.is_absolute() {
        return None;
    }
    let rel_str = rel.to_str()?;
    let normalized = rel_str.replace('\\', "/");
    if normalized.starts_with('/') {
        return None;
    }
    let mut parts: Vec<String> = if root.is_empty() {
        Vec::new()
    } else {
        root.split('/').map(str::to_owned).collect()
    };
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other.to_owned()),
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Splits a normalized project-relative `mainFile` into `(parent_dir, basename)`.
fn split_main_file(raw: &str, label: &str) -> Result<(String, String), String> {
    let norm = normalize_rel_path(raw)
        .ok_or_else(|| format!("invalid {label} mainFile {raw:?}: expected a relative path"))?;
    match norm.rsplit_once('/') {
        Some((dir, base)) => Ok((dir.to_owned(), base.to_owned())),
        None => Ok((String::new(), norm)),
    }
}

/// In-memory [`Files`] implementation rooted at `mainFile`'s parent directory,
/// backed by project-relative normalized POSIX paths.
struct MemoryFiles {
    root: String,
    files: HashMap<String, Vec<u8>>,
}

impl MemoryFiles {
    fn from_project(project: &ProjectInput, label: &str) -> Result<(Self, String, String), String> {
        let (main_dir, main_basename) = split_main_file(&project.main_file, label)?;
        let mut files = HashMap::with_capacity(project.files.len());
        for entry in &project.files {
            let norm = normalize_rel_path(&entry.path).ok_or_else(|| {
                format!(
                    "invalid file path {:?} in {label} project: expected a relative path inside project root",
                    entry.path
                )
            })?;
            files.insert(norm, entry.bytes.clone());
        }
        Ok((
            Self {
                root: main_dir.clone(),
                files,
            },
            main_dir,
            main_basename,
        ))
    }
}

impl Files for MemoryFiles {
    fn read(&self, path: &Path) -> io::Result<String> {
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
        let mut header = String::from("\\documentclass{article}\n");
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
        output: PathBuf::from("/work/diff.tex"),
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

pub fn run_project_diff_inner(
    old_project: &ProjectInput,
    new_project: &ProjectInput,
    options: &DiffOptions,
) -> Result<DiffResult, String> {
    let opts = options.to_difftexr_options()?;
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
    let new_doc = project::read(&new_files, Path::new(&new_main_basename), options.flatten)
        .map_err(|e| {
            format!(
                "failed to read new main file {:?}: {e}",
                new_project.main_file
            )
        })?;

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
            old_images_dir: (opts.graphics_markup == GraphicsMarkup::Both)
                .then(|| OLD_IMAGES_DIR.to_owned()),
        };
        difftexr::diff_with_graphics(&old_doc.text, &new_doc.text, &opts, &graphics)
    };

    let mut old_images = Vec::with_capacity(result.old_images.len());
    if opts.graphics_markup == GraphicsMarkup::Both {
        for img in &result.old_images {
            let mut reader = old_files
                .open_binary(&img.source)
                .map_err(|e| format!("failed to read old image {}: {e}", img.source.display()))?;
            let mut bytes = Vec::new();
            reader
                .read_to_end(&mut bytes)
                .map_err(|e| format!("failed to read old image {}: {e}", img.source.display()))?;
            old_images.push(OldImageAsset {
                path: format!("{OLD_IMAGES_DIR}/{}", img.name),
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

    let output_path = PathBuf::from("/work").join(&new_main_dir).join("diff.tex");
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
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Alpha.\n"),
            ],
        );
        let new = project(
            "paper/./sub/../main.tex",
            &[
                (
                    "paper/main.tex",
                    b"\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n",
                ),
                ("paper/sections/intro.tex", b"Beta.\n"),
            ],
        );
        let res = run_project_diff_inner(&old, &new, &DiffOptions::default()).unwrap();

        assert_eq!(
            res.source_files,
            vec!["paper/main.tex", "paper/sections/intro.tex"]
        );
        assert!(res.text.contains("\\DIFdel{Alpha}"), "{}", res.text);
        assert!(res.text.contains("\\DIFadd{Beta}"), "{}", res.text);

        let parsed = LineMap::parse(&res.line_map_text).unwrap();
        assert_eq!(parsed.output, PathBuf::from("/work/paper/diff.tex"));
        assert_eq!(
            parsed.files,
            vec![
                PathBuf::from("/work/paper/main.tex"),
                PathBuf::from("/work/paper/sections/intro.tex"),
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
            normalize_rel_path("paper/./sub/../main.tex").as_deref(),
            Some("paper/main.tex")
        );
        assert_eq!(normalize_rel_path("../outside.tex"), None);
        assert_eq!(normalize_rel_path("/abs/main.tex"), None);
        assert_eq!(normalize_rel_path(""), None);
        assert_eq!(normalize_rel_path("."), None);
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
