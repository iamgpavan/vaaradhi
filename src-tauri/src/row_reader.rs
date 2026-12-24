//! Reading an import file (CSV or JSON) the UI handed over as bytes, into rows
//! for a table or documents for a collection. Parsing is lazy: drivers pull rows
//! in batches, so a file is held once (as text) and never as a second, parsed copy.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use serde_json::value::RawValue;

use crate::error::{AppError, AppResult};

/// Largest file accepted for import.
pub const MAX_BYTES: usize = 256 << 20;
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Csv,
    Json,
}

/// How to read the file and which file column feeds which target column.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub format: Format,
    /// CSV: field separator (`,` `;` or tab).
    #[serde(default = "comma")]
    pub delimiter: char,
    /// CSV: the first record names the columns (and is not imported).
    #[serde(default = "yes")]
    pub header: bool,
    /// CSV: empty fields become NULL instead of empty strings.
    #[serde(default)]
    pub empty_is_null: bool,
    /// Target column ← source (CSV field index, or JSON key). Empty for documents.
    #[serde(default)]
    pub mapping: Vec<Mapping>,
}

fn comma() -> char {
    ','
}
fn yes() -> bool {
    true
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Mapping {
    pub column: String,
    pub source: Source,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(untagged)]
pub enum Source {
    Index(usize),
    Key(String),
}

#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub rows: u64,
}

type OnProgress = Box<dyn FnMut(Progress) + Send>;

/// One import: the file text, how to read it, and where progress goes.
pub struct Import {
    text: String,
    pub spec: Spec,
    on_progress: Mutex<Option<OnProgress>>,
    last: Mutex<Instant>,
}

pub type Data = Arc<Import>;

/// Table rows read from an import file, one value per mapped column.
pub type Rows<'a> = Box<dyn Iterator<Item = AppResult<Vec<Option<String>>>> + 'a>;

impl Import {
    pub fn new(bytes: Vec<u8>, spec: Spec) -> AppResult<Self> {
        if bytes.len() > MAX_BYTES {
            return Err(AppError::Invalid("import files are limited to 256 MB"));
        }
        let mut text = String::from_utf8(bytes)
            .map_err(|_| AppError::Invalid("the file is not UTF-8 text"))?;
        if text.starts_with('\u{feff}') {
            text.drain(..3);
        }
        if spec.format == Format::Csv && ![',', ';', '\t', '|'].contains(&spec.delimiter) {
            return Err(AppError::Invalid("unsupported CSV delimiter"));
        }
        Ok(Self {
            text,
            spec,
            on_progress: Mutex::new(None),
            last: Mutex::new(Instant::now()),
        })
    }

    pub fn on_progress(self, f: impl FnMut(Progress) + Send + 'static) -> Self {
        *self
            .on_progress
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Box::new(f));
        self
    }

    /// Report rows done, at most every 250 ms (always when `force`).
    pub fn progress(&self, rows: u64, force: bool) {
        let mut last = self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !force && last.elapsed() < PROGRESS_EVERY {
            return;
        }
        *last = Instant::now();
        if let Some(f) = self
            .on_progress
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_mut()
        {
            f(Progress { rows });
        }
    }

    /// Target column names, in the order `rows` yields values.
    pub fn columns(&self) -> Vec<String> {
        self.spec.mapping.iter().map(|m| m.column.clone()).collect()
    }

    /// Rows for a table: one value per mapped column. Errors name the record number.
    pub fn rows(&self) -> AppResult<Rows<'_>> {
        if self.spec.mapping.is_empty() {
            return Err(AppError::Invalid("map at least one column"));
        }
        match self.spec.format {
            Format::Csv => {
                let mut records = Csv::new(&self.text, self.spec.delimiter);
                let header = if self.spec.header {
                    records.next().transpose()?.unwrap_or_default()
                } else {
                    Vec::new()
                };
                let idx: Vec<usize> = self
                    .spec
                    .mapping
                    .iter()
                    .map(|m| match &m.source {
                        Source::Index(i) => Ok(*i),
                        Source::Key(k) => header.iter().position(|h| h == k).ok_or(
                            AppError::Invalid("a mapped CSV column is not in the header"),
                        ),
                    })
                    .collect::<AppResult<_>>()?;
                let empty_null = self.spec.empty_is_null;
                Ok(Box::new(records.map(move |r| {
                    let r = r?;
                    Ok(idx
                        .iter()
                        .map(|&i| match r.get(i) {
                            None => None,
                            Some(v) if v.is_empty() && empty_null => None,
                            Some(v) => Some(v.clone()),
                        })
                        .collect())
                })))
            }
            Format::Json => {
                let keys: Vec<String> = self
                    .spec
                    .mapping
                    .iter()
                    .map(|m| match &m.source {
                        Source::Key(k) => k.clone(),
                        Source::Index(i) => i.to_string(),
                    })
                    .collect();
                Ok(Box::new(self.raw_records()?.map(move |r| {
                    let r = r?;
                    if !r.get().starts_with('{') {
                        return Err(AppError::Invalid("every JSON record must be an object"));
                    }
                    let obj: HashMap<String, &RawValue> =
                        serde_json::from_str(r.get()).map_err(bad_json)?;
                    keys.iter()
                        .map(|k| obj.get(k).map_or(Ok(None), |v| json_text(v)))
                        .collect()
                })))
            }
        }
    }

    /// The records of a JSON file, each still as the text in the file: an array's
    /// items, or one value per non-empty line (NDJSON).
    fn raw_records(&self) -> AppResult<Box<dyn Iterator<Item = AppResult<&RawValue>> + '_>> {
        let t = self.text.trim_start();
        if t.starts_with('[') {
            let all: Vec<&RawValue> = serde_json::from_str(t).map_err(|e| {
                AppError::Connection(format!("not valid JSON (line {}): {e}", e.line()))
            })?;
            return Ok(Box::new(all.into_iter().map(Ok)));
        }
        Ok(Box::new(
            self.text
                .lines()
                .enumerate()
                .filter(|(_, l)| !l.trim().is_empty())
                .map(|(n, l)| {
                    serde_json::from_str(l).map_err(|e| {
                        AppError::Connection(format!("line {}: not valid JSON: {e}", n + 1))
                    })
                }),
        ))
    }

    /// Records as JSON objects (collections). CSV records become string fields,
    /// named by the mapping.
    pub fn documents(&self) -> AppResult<Box<dyn Iterator<Item = AppResult<Json>> + '_>> {
        match self.spec.format {
            Format::Json => Ok(Box::new(
                self.raw_records()?
                    .map(|r| serde_json::from_str(r?.get()).map_err(bad_json)),
            )),
            Format::Csv => {
                let cols = self.columns();
                Ok(Box::new(self.rows()?.map(move |r| {
                    let r = r?;
                    Ok(Json::Object(
                        cols.iter()
                            .zip(r)
                            .filter_map(|(c, v)| v.map(|v| (c.clone(), Json::String(v))))
                            .collect(),
                    ))
                })))
            }
        }
    }
}

fn bad_json(e: serde_json::Error) -> AppError {
    AppError::Connection(format!("not valid JSON: {e}"))
}

/// A JSON value as the text a SQL column receives: strings unquoted, null as NULL,
/// anything else as written, without the spacing between tokens. Parsing a number would round it to an `f64`,
/// losing digits of a long decimal or a large integer.
fn json_text(v: &RawValue) -> AppResult<Option<String>> {
    match v.get() {
        "null" => Ok(None),
        s if s.starts_with('"') => serde_json::from_str(s).map(Some).map_err(bad_json),
        s => Ok(Some(compact(s))),
    }
}

/// Valid JSON text without the whitespace outside its strings.
fn compact(s: &str) -> String {
    let (mut quoted, mut escaped) = (false, false);
    s.chars()
        .filter(|&c| {
            if quoted {
                match c {
                    _ if escaped => escaped = false,
                    '\\' => escaped = true,
                    '"' => quoted = false,
                    _ => {}
                }
                return true;
            }
            quoted = c == '"';
            !c.is_ascii_whitespace()
        })
        .collect()
}

/// RFC 4180 records: quoted fields may hold the delimiter, quotes (doubled) and
/// line breaks; CRLF or LF line endings; a trailing line break adds no record.
pub struct Csv<'a> {
    s: &'a str,
    pos: usize,
    delim: char,
    record: u64,
}

impl<'a> Csv<'a> {
    pub fn new(s: &'a str, delim: char) -> Self {
        Self {
            s,
            pos: 0,
            delim,
            record: 0,
        }
    }
}

impl Iterator for Csv<'_> {
    type Item = AppResult<Vec<String>>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            match self.read()? {
                // A blank line is not a record.
                (Ok(f), false) if f.len() == 1 && f[0].is_empty() => self.record -= 1,
                (r, _) => return Some(r),
            }
        }
    }
}

impl Csv<'_> {
    /// One line's record, and whether any field was quoted.
    fn read(&mut self) -> Option<(AppResult<Vec<String>>, bool)> {
        if self.pos >= self.s.len() {
            return None;
        }
        self.record += 1;
        let mut fields = Vec::new();
        let mut field = String::new();
        let mut chars = self.s[self.pos..].char_indices().peekable();
        let mut quoted = false;
        let mut was_quoted = false;
        let mut at_start = true;
        let mut consumed = self.s.len() - self.pos;
        while let Some((i, c)) = chars.next() {
            if quoted {
                if c == '"' {
                    if chars.peek().is_some_and(|&(_, n)| n == '"') {
                        chars.next();
                        field.push('"');
                    } else {
                        quoted = false;
                    }
                } else {
                    field.push(c);
                }
                continue;
            }
            match c {
                '"' if at_start => {
                    quoted = true;
                    was_quoted = true;
                    at_start = false;
                }
                c if c == self.delim => {
                    fields.push(std::mem::take(&mut field));
                    at_start = true;
                }
                '\r' if chars.peek().is_some_and(|&(_, n)| n == '\n') => {}
                '\n' => {
                    consumed = i + 1;
                    break;
                }
                c => {
                    field.push(c);
                    at_start = false;
                }
            }
        }
        if quoted {
            let record = self.record;
            self.pos = self.s.len();
            return Some((
                Err(AppError::Connection(format!(
                    "record {record}: a quoted field is never closed"
                ))),
                true,
            ));
        }
        fields.push(field);
        self.pos += consumed;
        Some((Ok(fields), was_quoted))
    }
}

/// Text-format `COPY` field: backslash, tab, newline and carriage return escaped; NULL is `\N`.
pub fn copy_field(out: &mut String, v: Option<&str>) {
    let Some(v) = v else {
        out.push_str("\\N");
        return;
    };
    for c in v.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c => out.push(c),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn csv(s: &str) -> Vec<Vec<String>> {
        Csv::new(s, ',').map(Result::unwrap).collect()
    }

    fn spec(v: Json) -> Spec {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn csv_handles_quotes_line_breaks_and_endings() {
        assert_eq!(
            csv("a,b\r\n1,\"x, \"\"y\"\"\r\nz\"\n2,\n"),
            [vec!["a", "b"], vec!["1", "x, \"y\"\r\nz"], vec!["2", ""]]
        );
        assert_eq!(csv("a"), [vec!["a"]]);
        assert_eq!(csv("a,b\n\n\r\n1,2"), [vec!["a", "b"], vec!["1", "2"]]);
        assert_eq!(csv("\"\"\n"), [vec![""]]);
        let err = Csv::new("a\n\"open", ',').nth(1).unwrap().unwrap_err();
        assert!(err.to_string().contains("record 2"), "{err}");
        assert_eq!(
            Csv::new("a;b\tc", ';').next().unwrap().unwrap(),
            ["a", "b\tc"]
        );
    }

    #[test]
    fn maps_csv_columns_by_header_or_index_with_bom_and_nulls() {
        let imp = Import::new(
            "\u{feff}id,name,note\n1,Asha,\n2,,x\n3\n".as_bytes().to_vec(),
            spec(json!({ "format": "csv", "emptyIsNull": true,
                         "mapping": [{ "column": "nm", "source": "name" }, { "column": "id", "source": 0 }] })),
        )
        .unwrap();
        let rows: Vec<_> = imp.rows().unwrap().map(Result::unwrap).collect();
        assert_eq!(
            rows,
            [
                vec![Some("Asha".into()), Some("1".into())],
                vec![None, Some("2".into())],
                // Ragged: a missing field is NULL.
                vec![None, Some("3".into())],
            ]
        );
        assert_eq!(imp.columns(), ["nm", "id"]);
        let bad = Import::new(
            b"id\n1".to_vec(),
            spec(json!({ "format": "csv", "mapping": [{ "column": "x", "source": "nope" }] })),
        )
        .unwrap();
        assert!(bad.rows().is_err());
    }

    #[test]
    fn reads_json_arrays_and_ndjson() {
        let m = json!([{ "column": "a", "source": "a" }, { "column": "b", "source": "b" }]);
        let arr = Import::new(
            br#"[{"a": 1, "b": {"x": true}}, {"a": "s", "b": null}]"#.to_vec(),
            spec(json!({ "format": "json", "mapping": m })),
        )
        .unwrap();
        let rows: Vec<_> = arr.rows().unwrap().map(Result::unwrap).collect();
        assert_eq!(
            rows,
            [
                vec![Some("1".into()), Some(r#"{"x":true}"#.into())],
                vec![Some("s".into()), None]
            ]
        );

        let nd = Import::new(
            b"{\"a\":1}\n\n{\"a\":2}\nnot json\n".to_vec(),
            spec(json!({ "format": "json" })),
        )
        .unwrap();
        let docs: Vec<_> = nd.documents().unwrap().collect();
        assert_eq!(docs.len(), 3);
        assert!(docs[2].as_ref().unwrap_err().to_string().contains("line 4"));
    }

    #[test]
    fn json_numbers_keep_every_digit() {
        let imp = Import::new(
            br#"[{"a": 12345678901234567890.123456789, "b": 123456789012345678901234567890},
                 {"a": 1.10, "b": "tab\tand \u00e9"}]"#
                .to_vec(),
            spec(json!({ "format": "json",
                         "mapping": [{ "column": "a", "source": "a" }, { "column": "b", "source": "b" }] })),
        )
        .unwrap();
        let rows: Vec<_> = imp.rows().unwrap().map(Result::unwrap).collect();
        assert_eq!(
            rows,
            [
                vec![
                    Some("12345678901234567890.123456789".into()),
                    Some("123456789012345678901234567890".into())
                ],
                vec![Some("1.10".into()), Some("tab\tand é".into())],
            ]
        );
    }

    #[test]
    fn nested_json_is_compacted_outside_strings_only() {
        assert_eq!(
            compact("{\n  \"b\": [1.10, \"x  \\\" y\"],\n  \"a\": {}\n}"),
            r#"{"b":[1.10,"x  \" y"],"a":{}}"#
        );
    }

    #[test]
    fn json_records_must_be_objects() {
        let imp = Import::new(
            b"[1]".to_vec(),
            spec(json!({ "format": "json", "mapping": [{ "column": "a", "source": "a" }] })),
        )
        .unwrap();
        assert!(imp.rows().unwrap().next().unwrap().is_err());
    }

    #[test]
    fn rejects_non_utf8_and_odd_delimiters() {
        assert!(Import::new(vec![0xff, 0xfe, 0x00], spec(json!({ "format": "csv" }))).is_err());
        assert!(
            Import::new(
                b"a".to_vec(),
                spec(json!({ "format": "csv", "delimiter": "x" }))
            )
            .is_err()
        );
    }

    #[test]
    fn copy_fields_are_escaped() {
        let mut s = String::new();
        copy_field(&mut s, Some("a\\b\tc\nd\re"));
        s.push('\t');
        copy_field(&mut s, None);
        assert_eq!(s, "a\\\\b\\tc\\nd\\re\t\\N");
    }
}
