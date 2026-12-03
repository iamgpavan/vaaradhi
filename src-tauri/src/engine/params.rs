//! Query parameters: `:name` in every SQL engine, `$1…` in Postgres, `?` in MySQL
//! and SQLite. Placeholders inside strings, quoted names, comments and dollar
//! quotes are left alone, as are `::casts` and slices like `a[i:j]`.
//!
//! MySQL and SQLite bind the values as real parameters (`?`). Postgres runs user
//! SQL over the simple protocol (so any result type comes back as text), which has
//! no parameters; its values become standard string literals instead: quotes are
//! doubled, a space keeps the literal from merging with a preceding `E`/`U&`/`B`/`X`
//! prefix, and the caller first checks `standard_conforming_strings` is on, so
//! backslashes are plain characters. An untyped literal is type-checked by
//! Postgres exactly like a parameter.

use std::collections::HashMap;

use serde::Deserialize;

use crate::error::{AppError, AppResult};

#[derive(Deserialize, Debug, Clone)]
pub struct Param {
    pub name: String,
    pub value: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Postgres,
    MySql,
    Sqlite,
}

#[derive(Debug, PartialEq)]
pub struct Bound {
    pub sql: String,
    /// Values for the `?` markers, in order (empty for Postgres).
    pub values: Vec<Option<String>>,
}

/// A placeholder found in the text: byte range and the name its value is keyed by
/// (`id` for `:id`, `1` for `$1` and for the first `?`).
#[derive(Debug, PartialEq)]
struct Found {
    start: usize,
    end: usize,
    name: String,
}

fn ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn ident_part(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn find(sql: &str, kind: Kind) -> Vec<Found> {
    let b: Vec<(usize, char)> = sql.char_indices().collect();
    let at = |i: usize| b.get(i).map(|x| x.1);
    let pos = |i: usize| b.get(i).map_or(sql.len(), |x| x.0);
    let mut out = Vec::new();
    let mut positional = 0;
    let mut i = 0;
    // Skip a quoted run that started at `i`; `close` doubled is an escaped quote.
    let skip = |i: &mut usize, close: char, backslash: bool| {
        *i += 1;
        while let Some(c) = at(*i) {
            if backslash && c == '\\' {
                *i += 2;
                continue;
            }
            if c == close {
                if at(*i + 1) == Some(close) {
                    *i += 2;
                    continue;
                }
                *i += 1;
                return;
            }
            *i += 1;
        }
    };
    while let Some(c) = at(i) {
        let next = at(i + 1);
        let prev = i.checked_sub(1).and_then(at);
        let line_comment = (c == '-'
            && next == Some('-')
            && (kind != Kind::MySql || at(i + 2).is_none_or(char::is_whitespace)))
            || (c == '#' && kind == Kind::MySql);
        if line_comment {
            while at(i).is_some_and(|c| c != '\n') {
                i += 1;
            }
            continue;
        }
        match c {
            '/' if next == Some('*') => {
                let mut depth = 0;
                while let Some(c) = at(i) {
                    if c == '/' && at(i + 1) == Some('*') {
                        depth += 1;
                        i += 2;
                    } else if c == '*' && at(i + 1) == Some('/') {
                        depth -= 1;
                        i += 2;
                        // Only Postgres nests block comments.
                        if depth == 0 || kind != Kind::Postgres {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            '\'' => {
                let e_string = kind == Kind::Postgres
                    && matches!(prev, Some('e' | 'E'))
                    && i.checked_sub(2).and_then(at).is_none_or(|p| !ident_part(p));
                skip(&mut i, '\'', kind == Kind::MySql || e_string);
            }
            '"' => skip(&mut i, '"', kind == Kind::MySql),
            '`' if kind != Kind::Postgres => skip(&mut i, '`', false),
            '[' if kind == Kind::Sqlite => skip(&mut i, ']', false),
            '$' if kind == Kind::Postgres && prev.is_none_or(|p| !ident_part(p)) => {
                let mut j = i + 1;
                if at(j).is_some_and(ident_start) {
                    while at(j).is_some_and(|c| c.is_alphanumeric() || c == '_') {
                        j += 1;
                    }
                }
                if at(j) == Some('$') {
                    // Dollar quote: skip to the matching tag.
                    let tag: String = b[i..=j].iter().map(|x| x.1).collect();
                    let rest = &sql[pos(j + 1)..];
                    let end = rest
                        .find(&tag)
                        .map_or(sql.len(), |k| pos(j + 1) + k + tag.len());
                    while pos(i) < end {
                        i += 1;
                    }
                } else if next.is_some_and(|c| c.is_ascii_digit()) {
                    let mut j = i + 1;
                    while at(j).is_some_and(|c| c.is_ascii_digit()) {
                        j += 1;
                    }
                    let digits: String = b[i + 1..j].iter().map(|x| x.1).collect();
                    let name = digits.trim_start_matches('0').to_owned();
                    out.push(Found {
                        start: pos(i),
                        end: pos(j),
                        name,
                    });
                    i = j;
                } else {
                    i += 1;
                }
            }
            '?' if kind != Kind::Postgres => {
                positional += 1;
                out.push(Found {
                    start: pos(i),
                    end: pos(i + 1),
                    name: positional.to_string(),
                });
                i += 1;
            }
            ':' if next.is_some_and(ident_start)
                && prev.is_none_or(|p| p.is_whitespace() || "(,=<>+-*/|!%^~&".contains(p)) =>
            {
                let mut j = i + 1;
                while at(j).is_some_and(|c| c.is_alphanumeric() || c == '_') {
                    j += 1;
                }
                let name: String = b[i + 1..j].iter().map(|x| x.1).collect();
                out.push(Found {
                    start: pos(i),
                    end: pos(j),
                    name,
                });
                i = j;
            }
            _ => i += 1,
        }
    }
    out
}

/// Names of the placeholders in `sql`, in order of first use.
#[cfg(test)]
pub fn names(sql: &str, kind: Kind) -> Vec<String> {
    let mut seen = Vec::new();
    for f in find(sql, kind) {
        if !seen.contains(&f.name) {
            seen.push(f.name);
        }
    }
    seen
}

/// Replace every placeholder with its value: a `?` marker plus the value in
/// `values` (MySQL, SQLite), or a string literal / `NULL` (Postgres).
pub fn bind(sql: &str, kind: Kind, params: &[Param]) -> AppResult<Bound> {
    let by_name: HashMap<String, &Option<String>> = params
        .iter()
        .map(|p| {
            let name = p.name.trim_start_matches([':', '$']);
            let name = if name.chars().all(|c| c.is_ascii_digit()) {
                name.trim_start_matches('0')
            } else {
                name
            };
            (name.to_owned(), &p.value)
        })
        .collect();
    let mut out = String::with_capacity(sql.len());
    let mut values = Vec::new();
    let mut last = 0;
    for f in find(sql, kind) {
        let value = by_name
            .get(&f.name)
            .ok_or(AppError::Invalid("a query parameter has no value"))?;
        out.push_str(&sql[last..f.start]);
        match kind {
            Kind::Postgres => match value {
                None => out.push_str(" NULL"),
                Some(v) => {
                    if v.contains('\0') {
                        return Err(AppError::Invalid(
                            "parameter values cannot contain NUL characters",
                        ));
                    }
                    out.push_str(" '");
                    out.push_str(&v.replace('\'', "''"));
                    out.push('\'');
                }
            },
            Kind::MySql | Kind::Sqlite => {
                out.push('?');
                values.push((*value).clone());
            }
        }
        last = f.end;
    }
    out.push_str(&sql[last..]);
    Ok(Bound { sql: out, values })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(name: &str, value: Option<&str>) -> Param {
        Param {
            name: name.into(),
            value: value.map(str::to_owned),
        }
    }

    #[test]
    fn finds_placeholders_but_not_lookalikes() {
        let sql = "select :a, x::text, arr[i:j], ':b', \":c\", $$ :d $$, $tag$ $1 $tag$, E'\\' :e', $2 -- :f\n /* :g /* :h */ :i */ from t where id = :a and y = $10";
        assert_eq!(names(sql, Kind::Postgres), ["a", "2", "10"]);
        assert_eq!(
            names("select ? , `?`, '?', :n # ?\n", Kind::MySql),
            ["1", "n"]
        );
        assert_eq!(
            names("select ?, [?], ?, :n -- ?", Kind::Sqlite),
            ["1", "2", "n"]
        );
        // Postgres JSON operators are not placeholders.
        assert!(names("select doc ? 'k', doc ?| array['a']", Kind::Postgres).is_empty());
        // Assignments and named arguments are not either.
        assert!(names("set @x := 1", Kind::MySql).is_empty());
        assert_eq!(names("f(a => :v)", Kind::Postgres), ["v"]);
    }

    #[test]
    fn postgres_values_become_safe_literals() {
        let b = bind(
            "select * from t where name = :name and id = $1 and note is :n and e = E:name",
            Kind::Postgres,
            &[
                p("name", Some("x' or '1'='1 --")),
                p("$1", Some("7")),
                p("n", None),
            ],
        )
        .unwrap();
        assert_eq!(
            b.sql,
            "select * from t where name =  'x'' or ''1''=''1 --' and id =  '7' and note is  NULL and e = E:name"
        );
        assert!(b.values.is_empty());
        // Backslashes stay plain characters (standard_conforming_strings is checked by the caller).
        assert_eq!(
            bind("select :v", Kind::Postgres, &[p("v", Some("a\\'b"))])
                .unwrap()
                .sql,
            "select  'a\\''b'"
        );
        assert!(bind("select :v", Kind::Postgres, &[p("v", Some("a\0"))]).is_err());
    }

    #[test]
    fn mysql_and_sqlite_bind_in_order() {
        let b = bind(
            "select :a, ?, :a, ?",
            Kind::MySql,
            &[p("a", Some("1")), p("1", Some("2")), p("2", None)],
        )
        .unwrap();
        assert_eq!(b.sql, "select ?, ?, ?, ?");
        assert_eq!(
            b.values,
            [Some("1".into()), Some("2".into()), Some("1".into()), None]
        );
    }

    #[test]
    fn every_placeholder_needs_a_value() {
        let err = bind("select :a, :b", Kind::Sqlite, &[p("a", Some("1"))]).unwrap_err();
        assert!(err.to_string().contains("no value"), "{err}");
        // No placeholders: the text is unchanged.
        assert_eq!(
            bind("select 1", Kind::Postgres, &[]).unwrap().sql,
            "select 1"
        );
    }
}
