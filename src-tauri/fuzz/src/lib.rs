//! Fuzz harnesses for the app's text parsers. The parser files are compiled
//! straight from `../src` (no copies), next to a two-variant stand-in for the
//! app's error type, which is all they use.
//!
//! Each harness takes raw bytes and must never panic. Where a parser has a
//! property worth checking, the harness asserts it too.

pub mod error {
    /// The two `AppError` variants the fuzzed modules use.
    #[derive(Debug)]
    pub enum AppError {
        Invalid(&'static str),
        Connection(String),
    }
    pub type AppResult<T> = Result<T, AppError>;

    impl std::fmt::Display for AppError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            match self {
                AppError::Invalid(m) => f.write_str(m),
                AppError::Connection(m) => f.write_str(m),
            }
        }
    }
}

#[path = "../../src/engine/danger.rs"]
#[allow(dead_code)]
mod danger;
#[path = "../../src/engine/params.rs"]
#[allow(dead_code)]
mod params;
#[path = "../../src/row_reader.rs"]
#[allow(dead_code)]
mod row_reader;

/// The destructive-statement check: any text, any engine dialect.
pub fn sql_danger(data: &[u8]) {
    let Ok(s) = std::str::from_utf8(data) else {
        return;
    };
    let first = danger::sql_danger(s);
    // Deterministic, and a trailing comment never makes a statement safe.
    assert_eq!(first, danger::sql_danger(s));
    if first.is_some() && !s.contains("--") && !s.contains("/*") && !s.contains('#') {
        assert!(
            danger::sql_danger(&format!("{s}\n-- note")).is_some(),
            "{s:?}"
        );
    }
    let _ = danger::redis_danger(&s.to_ascii_uppercase());
}

/// Parameter binding. On Postgres a value is written into the SQL as a literal,
/// so it must come out as exactly one quoted string, whatever it contains.
pub fn params_bind(data: &[u8]) {
    let Ok(s) = std::str::from_utf8(data) else {
        return;
    };
    // First line: the SQL. The rest: the value for every name.
    let (sql, value) = s.split_once('\n').unwrap_or((s, ""));
    let names = ["a", "1", "id", "x_1"];
    let params: Vec<params::Param> = names
        .iter()
        .map(|n| params::Param {
            name: (*n).to_owned(),
            value: Some(value.to_owned()),
        })
        .collect();
    for kind in [
        params::Kind::Postgres,
        params::Kind::MySql,
        params::Kind::Sqlite,
    ] {
        let _ = params::bind(sql, kind, &params);
    }
    if !value.contains('\0') {
        let bound = params::bind("SELECT :a", params::Kind::Postgres, &params).unwrap();
        assert_eq!(
            bound.sql,
            format!("SELECT  '{}'", value.replace('\'', "''"))
        );
        let bound = params::bind("SELECT ?", params::Kind::Sqlite, &params).unwrap();
        assert_eq!((bound.sql.as_str(), bound.values.len()), ("SELECT ?", 1));
    }
}

fn import(format: row_reader::Format, data: &[u8]) {
    let Some((&flags, body)) = data.split_first() else {
        return;
    };
    let delimiter = [',', ';', '\t', '|'][usize::from(flags & 3)];
    let mapping = (0..3)
        .map(|i| row_reader::Mapping {
            column: format!("c{i}"),
            source: if format == row_reader::Format::Json {
                row_reader::Source::Key(["id", "name", "a.b"][i].to_owned())
            } else {
                row_reader::Source::Index(i)
            },
        })
        .collect();
    let spec = row_reader::Spec {
        format,
        delimiter,
        header: flags & 4 != 0,
        empty_is_null: flags & 8 != 0,
        mapping,
    };
    let Ok(imp) = row_reader::Import::new(body.to_vec(), spec) else {
        return;
    };
    if let Ok(rows) = imp.rows() {
        // Every row that parses has one value per mapped column.
        for row in rows.take(10_000).flatten() {
            assert_eq!(row.len(), 3);
        }
    }
    if format == row_reader::Format::Json
        && let Ok(docs) = imp.documents()
    {
        for _ in docs.take(10_000) {}
    }
}

/// CSV import: any bytes, every delimiter, header and NULL setting.
pub fn import_csv(data: &[u8]) {
    import(row_reader::Format::Csv, data);
}

/// JSON import: rows by key and whole documents.
pub fn import_json(data: &[u8]) {
    import(row_reader::Format::Json, data);
}

#[cfg(test)]
mod tests {
    /// Small deterministic generator, so the stable test run needs no fuzzer.
    fn inputs(seeds: &[&str], n: usize) -> Vec<Vec<u8>> {
        let alphabet = b"'\"`;:$?\\-/*#\n\r\t ,|{}[]()aZ0189_.\xc3\xa9\x00DROPdeleteWHERE";
        let mut out: Vec<Vec<u8>> = seeds.iter().map(|s| s.as_bytes().to_vec()).collect();
        let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
        for i in 0..n {
            let base = seeds[i % seeds.len()].as_bytes();
            let mut v = base.to_vec();
            for _ in 0..(i % 7) + 1 {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let at = if v.is_empty() {
                    0
                } else {
                    (x as usize) % (v.len() + 1)
                };
                let b = alphabet[(x >> 32) as usize % alphabet.len()];
                match x % 3 {
                    0 => v.insert(at, b),
                    1 if at < v.len() => {
                        v.remove(at);
                    }
                    _ if at < v.len() => v[at] = b,
                    _ => v.push(b),
                }
            }
            out.push(v);
        }
        out
    }

    #[test]
    fn sql_danger() {
        let seeds = [
            "DROP TABLE t",
            "select 'DROP TABLE x'",
            "DELETE FROM t",
            "delete from t where id = 1",
            "/* x */ TRUNCATE t; select 1",
            "UPDATE t SET a = $$it's$$",
            "select `a` from b -- DROP",
            "FLUSHALL",
        ];
        for v in inputs(&seeds, 20_000) {
            super::sql_danger(&v);
        }
    }

    #[test]
    fn params_bind() {
        let seeds = [
            "select :a, :id\nit's",
            "select $1 where x = '$1'\nv",
            "select ? -- ?\n\\'",
            "select :a::int, ':a'\n",
            "select \"col:a\" from t /* :a */\nx",
        ];
        for v in inputs(&seeds, 20_000) {
            super::params_bind(&v);
        }
    }

    #[test]
    fn import_csv() {
        let seeds = [
            "\x04id,name\n1,Ann\n2,\"B, \"\"Bo\"\"\"\n",
            "\x01a;b;c\r\n1;;3\r\n",
            "\x0e\u{feff}x\ty\n\"multi\nline\"\t2\n",
            "\x03\"unterminated|1\n",
        ];
        for v in inputs(&seeds, 20_000) {
            super::import_csv(&v);
        }
    }

    #[test]
    fn import_json() {
        let seeds = [
            "\x00[{\"id\": 1, \"name\": \"Ann\"}, {\"id\": null}]",
            "\x00{\"id\": 2, \"a\": {\"b\": [1, 2]}}",
            "\x00[1, \"x\", null, {\"name\": {\"deep\": true}}]",
            "\x00{\"id\": 1}\n{\"id\": 2}",
        ];
        for v in inputs(&seeds, 20_000) {
            super::import_json(&v);
        }
    }
}
