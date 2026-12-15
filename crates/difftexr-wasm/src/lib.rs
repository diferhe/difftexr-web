use std::path::{Path, PathBuf};
use std::time::Duration;

use difftexr::synctex::LineMap;
use difftexr::{CitationMarkup, Colour, GraphicsMarkup, MathMarkup, Style, TextCommand};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

fn default_style() -> String {
    "underline".to_owned()
}

fn default_math_markup() -> String {
    "whole".to_owned()
}

fn default_citation_markup() -> String {
    "whole".to_owned()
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
            graphics_markup: GraphicsMarkup::default(),
            add_colour,
            del_colour,
        })
    }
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
    pub line_map_text: String,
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

pub fn run_diff_inner(
    old: &str,
    new_text: &str,
    options: &DiffOptions,
) -> Result<DiffResult, String> {
    let opts = options.to_difftexr_options()?;
    let result = difftexr::diff(old, new_text, &opts);
    let line_map = compute_line_map(&result, new_text);

    let (compilable_text, wrapper_header_lines) = if result.is_fragment {
        let mut header = String::from("\\documentclass{article}\n");
        header.push_str(&difftexr::preamble_extension(&opts, result.uses_graphics));
        header.push_str("\\begin{document}\n");
        let header_lines = header.bytes().filter(|&b| b == b'\n').count();
        let mut wrapped = header;
        wrapped.push_str(&result.text);
        wrapped.push_str("\n\\end{document}\n");
        (wrapped, header_lines)
    } else {
        (result.text.clone(), 0)
    };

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
        line_map_text,
    })
}

pub fn rewrite_log_inner(raw_log: &str, line_map_text: &str) -> String {
    let Ok(map) = LineMap::parse(line_map_text) else {
        return raw_log.to_owned();
    };
    match difftexr::log::rewrite(raw_log.as_bytes(), &map, Path::new("/work")) {
        Ok(bytes) => String::from_utf8(bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
        Err(_) => raw_log.to_owned(),
    }
}

#[wasm_bindgen]
pub fn run_diff(old: &str, new_text: &str, options: JsValue) -> Result<JsValue, JsValue> {
    let opts: DiffOptions = if options.is_undefined() || options.is_null() {
        DiffOptions::default()
    } else {
        serde_wasm_bindgen::from_value(options)
            .map_err(|e| JsValue::from_str(&format!("invalid options: {e}")))?
    };
    let result = run_diff_inner(old, new_text, &opts).map_err(|e| JsValue::from_str(&e))?;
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

        // Find the output line containing "New " and check it maps to line 3 of `new`.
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

        // Verify wrapperHeaderLines equals exact `\n` count before `result.text`.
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
    fn options_deserialization_and_validation() {
        let empty: DiffOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.style, "underline");
        assert_eq!(empty.math_markup, "whole");
        assert_eq!(empty.citation_markup, "whole");
        assert_eq!(empty.add_color, "blue");
        assert_eq!(empty.del_color, "red");
        assert!(empty.text_commands.is_empty());
        assert_eq!(empty.time_limit_ms, Some(10_000));

        let custom: DiffOptions = serde_json::from_str(
            r#"{
                "style": "cfont",
                "mathMarkup": "fine",
                "citationMarkup": "keys",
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
    }

    #[test]
    fn rewrite_log_returns_raw_on_error() {
        let raw = "not a matching log";
        assert_eq!(rewrite_log_inner(raw, "invalid map"), raw);

        let res = run_diff_inner("a", "b", &DiffOptions::default()).unwrap();
        // Raw log does not mention diff.tex -> rewrite returns Err -> returns raw unchanged.
        assert_eq!(rewrite_log_inner(raw, &res.line_map_text), raw);
    }

    #[test]
    fn version_is_non_empty() {
        assert_eq!(version(), env!("CARGO_PKG_VERSION"));
    }
}
