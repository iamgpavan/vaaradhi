//! Dialect-neutral SQL generation for table browsing, shared by every SQL engine.
//!
//! Safety rules (all dialects):
//! - Column names come from the catalog; filters/sorts naming anything else are rejected,
//!   and every identifier is quoted by the dialect.
//! - Filter values are always bound parameters, never spliced into SQL.

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Eq,
    Ne,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
    NotContains,
    StartsWith,
    EndsWith,
    In,
    NotIn,
    IsNull,
    NotNull,
    Between,
}

#[derive(Deserialize, Debug)]
pub struct Filter {
    pub column: String,
    pub op: FilterOp,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub values: Vec<String>,
}

#[derive(Deserialize, Debug)]
pub struct Sort {
    pub column: String,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RowsQuery {
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub filters: Vec<Filter>,
    /// OR the filters together instead of AND.
    #[serde(default)]
    pub any: bool,
    /// Optional raw `WHERE` fragment, ANDed with the filters.
    #[serde(default)]
    pub raw: Option<String>,
    #[serde(default)]
    pub sort: Vec<Sort>,
    /// Ignored by exports, which take every row.
    #[serde(default)]
    pub limit: u32,
    #[serde(default)]
    pub offset: u64,
}

impl RowsQuery {
    /// Whether [`break_ties`](Self::break_ties) has anything to do.
    pub fn sorted(&self) -> bool {
        !self.sort.is_empty()
    }

    /// Finish the user's sort with the primary key. Rows with equal sort values
    /// have no order of their own, so the server may return them differently for
    /// each page, repeating some rows and never showing others. The key goes in
    /// the direction of the last column, which an index on it can still serve.
    /// Unsorted queries stay as they are: ordering them could cost a filter its index.
    pub fn break_ties(&mut self, pk: &[String]) {
        let Some(desc) = self.sort.last().map(|s| s.desc) else {
            return;
        };
        for column in pk {
            if !self.sort.iter().any(|s| &s.column == column) {
                self.sort.push(Sort {
                    column: column.clone(),
                    desc,
                });
            }
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
}

#[derive(Debug, PartialEq)]
pub enum Param {
    One(String),
    /// A whole list bound as one array parameter (dialects with arrays).
    Many(Vec<String>),
}

pub trait Dialect {
    fn quote(&self, ident: &str) -> String;
    /// Placeholder for the n-th (1-based) parameter.
    fn placeholder(&self, n: usize) -> String;
    /// A parameter coerced to the column's type for comparisons.
    fn typed(&self, placeholder: &str, _ty: &str) -> String {
        placeholder.to_owned()
    }
    /// A column rendered as text (for substring matching).
    fn as_text(&self, ident: &str) -> String;
    /// `strpos`-style substring test (case-insensitive), true when found.
    fn contains(&self, text: &str, p: &str) -> String;
    /// Bind IN lists as a single array parameter.
    fn array_in(&self) -> bool {
        false
    }
    /// Character-length function.
    fn length(&self) -> &'static str {
        "length"
    }
    /// Case-insensitive suffix test; `a` and `b` bind the same value.
    fn ends_with(&self, text: &str, a: &str, b: &str) -> String {
        format!(
            "lower(substr({text}, -{}({a}))) = lower({b})",
            self.length()
        )
    }
}

/// Build `WHERE …` and `ORDER BY …` with bound parameters, validating every column.
pub fn build_clauses(
    q: &RowsQuery,
    cols: &[Column],
    d: &dyn Dialect,
) -> AppResult<(String, String, Vec<Param>)> {
    let find = |name: &str| {
        cols.iter()
            .find(|c| c.name == name)
            .ok_or(AppError::Invalid("unknown column"))
    };
    let mut params: Vec<Param> = Vec::new();
    let mut push = |p: Param| {
        params.push(p);
        d.placeholder(params.len())
    };

    let mut conds = Vec::new();
    for f in &q.filters {
        let col = find(&f.column)?;
        let id = d.quote(&col.name);
        let ty = &col.ty;
        let value = || {
            f.value
                .clone()
                .ok_or(AppError::Invalid("filter needs a value"))
        };
        let text = d.as_text(&id);
        let cond = match f.op {
            FilterOp::IsNull => format!("{id} IS NULL"),
            FilterOp::NotNull => format!("{id} IS NOT NULL"),
            FilterOp::Contains => d.contains(&text, &push(Param::One(value()?))),
            FilterOp::NotContains => {
                format!("NOT ({})", d.contains(&text, &push(Param::One(value()?))))
            }
            FilterOp::StartsWith | FilterOp::EndsWith => {
                // Compare a prefix/suffix of the same length; no LIKE wildcards to escape.
                let v = value()?;
                let a = push(Param::One(v.clone()));
                let b = push(Param::One(v));
                let len = d.length();
                if f.op == FilterOp::StartsWith {
                    format!("lower(substr({text}, 1, {len}({a}))) = lower({b})")
                } else {
                    d.ends_with(&text, &a, &b)
                }
            }
            FilterOp::In | FilterOp::NotIn => {
                if f.values.is_empty() {
                    return Err(AppError::Invalid("IN filter needs at least one value"));
                }
                let neg = if f.op == FilterOp::NotIn { "NOT " } else { "" };
                if d.array_in() {
                    let p = push(Param::Many(f.values.clone()));
                    format!("{neg}({id} = ANY({p}::text[]::{ty}[]))")
                } else {
                    let list: Vec<String> = f
                        .values
                        .iter()
                        .map(|v| d.typed(&push(Param::One(v.clone())), ty))
                        .collect();
                    format!("{id} {neg}IN ({})", list.join(", "))
                }
            }
            FilterOp::Between => {
                let [lo, hi] = f.values.as_slice() else {
                    return Err(AppError::Invalid("BETWEEN needs two values"));
                };
                let a = d.typed(&push(Param::One(lo.clone())), ty);
                let b = d.typed(&push(Param::One(hi.clone())), ty);
                format!("{id} BETWEEN {a} AND {b}")
            }
            op => {
                let sym = match op {
                    FilterOp::Eq => "=",
                    FilterOp::Ne => "<>",
                    FilterOp::Gt => ">",
                    FilterOp::Gte => ">=",
                    FilterOp::Lt => "<",
                    _ => "<=",
                };
                format!("{id} {sym} {}", d.typed(&push(Param::One(value()?)), ty))
            }
        };
        conds.push(cond);
    }

    let mut where_parts = Vec::new();
    if !conds.is_empty() {
        let joined = conds.join(if q.any { " OR " } else { " AND " });
        where_parts.push(format!("({joined})"));
    }
    if let Some(raw) = q.raw.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
        // A single prepared statement cannot smuggle a second one; engines run it read-only.
        // Newlines end a trailing `--`/`#` comment, so the fragment cannot comment out
        // the ORDER BY / LIMIT that follow (row fetches also stop at the limit).
        where_parts.push(format!("(\n{raw}\n)"));
    }
    let where_sql = if where_parts.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", where_parts.join(" AND "))
    };

    let mut order = Vec::new();
    for s in &q.sort {
        let col = find(&s.column)?;
        order.push(format!(
            "{} {}",
            d.quote(&col.name),
            if s.desc { "DESC" } else { "ASC" }
        ));
    }
    let order_sql = if order.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order.join(", "))
    };
    Ok((where_sql, order_sql, params))
}

/// Lexical flavours for statement counting outside Postgres.
#[derive(Clone, Copy, PartialEq)]
pub enum Flavor {
    /// `'…'` and `"…"` strings with backslash escapes, `` `…` `` identifiers, `#`, `-- ` and `/* */` comments.
    MySql,
    /// MySQL with `NO_BACKSLASH_ESCAPES` (or `"…"` as identifiers under `ANSI_QUOTES`).
    MySqlNoBackslash,
    /// `'…'` strings, `"…"`, `` `…` `` and `[…]` identifiers, `--` and `/* */` comments.
    Sqlite,
}

/// MySQL statements in `sql`, read both with and without backslash escapes (the
/// server's `sql_mode` decides). Text the two readings disagree on counts as
/// several statements, so it can never slip a second one past the check.
pub fn mysql_statement_count(sql: &str) -> usize {
    let a = statement_count(sql, Flavor::MySql);
    let b = statement_count(sql, Flavor::MySqlNoBackslash);
    if a == b { a } else { a.max(b).max(2) }
}

/// Count non-empty statements, honouring quotes and comments of the flavour.
pub fn statement_count(sql: &str, flavor: Flavor) -> usize {
    let b: Vec<char> = sql.chars().collect();
    let (mut i, mut count, mut content) = (0, 0, false);
    let skip_quoted = |i: &mut usize, close: char, backslash: bool| {
        *i += 1;
        while *i < b.len() {
            if backslash && b[*i] == '\\' {
                *i += 2;
                continue;
            }
            if b[*i] == close {
                if b.get(*i + 1) == Some(&close) {
                    *i += 2;
                    continue;
                }
                break;
            }
            *i += 1;
        }
    };
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        let line_comment = (c == '-'
            && next == Some('-')
            && (flavor == Flavor::Sqlite || b.get(i + 2).is_none_or(|x| x.is_whitespace())))
            || (c == '#' && flavor != Flavor::Sqlite);
        if line_comment {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
            continue;
        }
        match c {
            '/' if next == Some('*') => {
                i += 2;
                while i < b.len() && !(b[i] == '*' && b.get(i + 1) == Some(&'/')) {
                    i += 1;
                }
                i += 2;
                continue;
            }
            '\'' => {
                content = true;
                skip_quoted(&mut i, '\'', flavor == Flavor::MySql);
            }
            '"' => {
                content = true;
                skip_quoted(&mut i, '"', flavor == Flavor::MySql);
            }
            '`' => {
                content = true;
                skip_quoted(&mut i, '`', false);
            }
            '[' if flavor == Flavor::Sqlite => {
                content = true;
                skip_quoted(&mut i, ']', false);
            }
            ';' => {
                if content {
                    count += 1;
                }
                content = false;
            }
            c if !c.is_whitespace() => content = true,
            _ => {}
        }
        i += 1;
    }
    count + usize::from(content)
}

/// First keyword of a statement, uppercased (comments and whitespace skipped).
pub fn first_keyword(sql: &str) -> String {
    let mut s = sql.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--").or_else(|| s.strip_prefix('#')) {
            s = rest.split_once('\n').map_or("", |(_, r)| r).trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.split_once("*/").map_or("", |(_, r)| r).trim_start();
        } else {
            break;
        }
    }
    s.chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Q;
    impl Dialect for Q {
        fn quote(&self, i: &str) -> String {
            format!("`{}`", i.replace('`', "``"))
        }
        fn placeholder(&self, _: usize) -> String {
            "?".into()
        }
        fn as_text(&self, i: &str) -> String {
            format!("CAST({i} AS CHAR)")
        }
        fn contains(&self, t: &str, p: &str) -> String {
            format!("LOCATE(LOWER({p}), LOWER({t})) > 0")
        }
    }

    fn cols() -> Vec<Column> {
        vec![
            Column {
                name: "id".into(),
                ty: "int".into(),
            },
            Column {
                name: "we`ird".into(),
                ty: "text".into(),
            },
        ]
    }

    fn rq(filters: Vec<Filter>) -> RowsQuery {
        RowsQuery {
            schema: "s".into(),
            table: "t".into(),
            filters,
            any: false,
            raw: None,
            sort: vec![],
            limit: 1,
            offset: 0,
        }
    }

    #[test]
    fn question_mark_dialect_expands_in_lists_and_quotes() {
        let f = Filter {
            column: "we`ird".into(),
            op: FilterOp::In,
            value: None,
            values: vec!["a".into(), "b".into()],
        };
        let (w, _, p) = build_clauses(&rq(vec![f]), &cols(), &Q).unwrap();
        assert_eq!(w, " WHERE (`we``ird` IN (?, ?))");
        assert_eq!(p, vec![Param::One("a".into()), Param::One("b".into())]);
    }

    #[test]
    fn values_stay_parameters() {
        let f = Filter {
            column: "id".into(),
            op: FilterOp::Eq,
            value: Some("1 OR 1=1".into()),
            values: vec![],
        };
        let (w, _, p) = build_clauses(&rq(vec![f]), &cols(), &Q).unwrap();
        assert_eq!(w, " WHERE (`id` = ?)");
        assert_eq!(p, vec![Param::One("1 OR 1=1".into())]);
    }

    #[test]
    fn ties_are_broken_by_the_primary_key() {
        let order = |sort: serde_json::Value, pk: &[&str]| {
            let mut q: RowsQuery = serde_json::from_value(
                serde_json::json!({ "schema": "s", "table": "t", "sort": sort }),
            )
            .unwrap();
            q.break_ties(&pk.iter().map(|c| c.to_string()).collect::<Vec<_>>());
            q.sort
                .iter()
                .map(|s| format!("{}{}", s.column, if s.desc { "-" } else { "+" }))
                .collect::<Vec<_>>()
                .join(" ")
        };
        use serde_json::json;
        let status = json!([{ "column": "status", "desc": true }]);
        assert_eq!(order(status.clone(), &["a", "b"]), "status- a- b-");
        assert_eq!(order(status, &[]), "status-");
        // A key column already in the sort keeps its place and direction.
        assert_eq!(
            order(
                json!([{ "column": "b", "desc": true }, { "column": "x" }]),
                &["a", "b"]
            ),
            "b- x+ a+"
        );
        assert_eq!(order(json!([]), &["a"]), "");
    }

    #[test]
    fn mysql_statement_counting() {
        let n = |s| statement_count(s, Flavor::MySql);
        assert_eq!(n("select 1"), 1);
        assert_eq!(n("select 'a\\';b'"), 1);
        assert_eq!(n("select `a;b` from t"), 1);
        assert_eq!(n("select 1 # ; x\n"), 1);
        assert_eq!(n("select 1 -- ; x"), 1);
        assert_eq!(n("select 1--2; select 2"), 2); // `--` needs a following space in MySQL
        assert_eq!(n("select 1; commit; select 2"), 3);
    }

    #[test]
    fn sqlite_statement_counting() {
        let n = |s| statement_count(s, Flavor::Sqlite);
        assert_eq!(n("select [a;b] from t"), 1);
        assert_eq!(n("select 'it''s;ok'"), 1);
        assert_eq!(n("select 1;--x\nselect 2"), 2);
    }

    #[test]
    fn first_keyword_skips_comments() {
        assert_eq!(first_keyword("  -- hi\n /* x */ set session x = 1"), "SET");
        assert_eq!(first_keyword("# c\nSELECT 1"), "SELECT");
        assert_eq!(first_keyword("(select 1)"), "");
    }
}
