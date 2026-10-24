//! PostgreSQL table browsing: filtered, sorted, paginated rows and structure.
//!
//! Safety rules:
//! - Column names come from the catalog; filters/sorts naming anything else are rejected,
//!   and every identifier is quoted.
//! - Filter values are always bound parameters (`$n`), never spliced into SQL.
//! - Everything runs inside `BEGIN READ ONLY … ROLLBACK`, whatever the profile allows.

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use tokio_postgres::Client;
use tokio_postgres::types::ToSql;

use super::pg::{pg_err, quote_ident};
use super::{MAX_ROWS, clip};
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
    pub limit: u32,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Serialize, Clone)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
}

enum Param {
    One(String),
    Many(Vec<String>),
}

impl Param {
    fn as_sql(&self) -> &(dyn ToSql + Sync) {
        match self {
            Param::One(s) => s,
            Param::Many(v) => v,
        }
    }
}

fn qualified(schema: &str, table: &str) -> String {
    format!("{}.{}", quote_ident(schema), quote_ident(table))
}

pub async fn columns(c: &Client, schema: &str, table: &str) -> AppResult<Vec<Column>> {
    let rows = c
        .query(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod)
             FROM pg_attribute a
             WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&qualified(schema, table)],
        )
        .await
        .map_err(pg_err)?;
    if rows.is_empty() {
        return Err(AppError::Invalid("table not found or has no columns"));
    }
    Ok(rows
        .iter()
        .map(|r| Column {
            name: r.get(0),
            ty: r.get(1),
        })
        .collect())
}

/// Build `WHERE …` and `ORDER BY …` with bound parameters, validating every column.
fn build_clauses(q: &RowsQuery, cols: &[Column]) -> AppResult<(String, String, Vec<Param>)> {
    let find = |name: &str| {
        cols.iter()
            .find(|c| c.name == name)
            .ok_or(AppError::Invalid("unknown column"))
    };
    let mut params: Vec<Param> = Vec::new();
    let mut push = |p: Param| {
        params.push(p);
        format!("${}", params.len())
    };

    let mut conds = Vec::new();
    for f in &q.filters {
        let col = find(&f.column)?;
        let id = quote_ident(&col.name);
        let ty = &col.ty;
        let value = || {
            f.value
                .clone()
                .ok_or(AppError::Invalid("filter needs a value"))
        };
        let cond = match f.op {
            FilterOp::IsNull => format!("{id} IS NULL"),
            FilterOp::NotNull => format!("{id} IS NOT NULL"),
            FilterOp::Contains => format!(
                "strpos(lower({id}::text), lower({})) > 0",
                push(Param::One(value()?))
            ),
            FilterOp::NotContains => {
                format!(
                    "strpos(lower({id}::text), lower({})) = 0",
                    push(Param::One(value()?))
                )
            }
            FilterOp::StartsWith => {
                format!(
                    "starts_with(lower({id}::text), lower({}))",
                    push(Param::One(value()?))
                )
            }
            FilterOp::EndsWith => {
                let p = push(Param::One(value()?));
                format!("right(lower({id}::text), length({p})) = lower({p})")
            }
            FilterOp::In | FilterOp::NotIn => {
                if f.values.is_empty() {
                    return Err(AppError::Invalid("IN filter needs at least one value"));
                }
                let p = push(Param::Many(f.values.clone()));
                let neg = if f.op == FilterOp::NotIn { "NOT " } else { "" };
                format!("{neg}({id} = ANY({p}::text[]::{ty}[]))")
            }
            FilterOp::Between => {
                let [lo, hi] = f.values.as_slice() else {
                    return Err(AppError::Invalid("BETWEEN needs two values"));
                };
                let a = push(Param::One(lo.clone()));
                let b = push(Param::One(hi.clone()));
                format!("{id} BETWEEN {a}::text::{ty} AND {b}::text::{ty}")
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
                format!("{id} {sym} {}::text::{ty}", push(Param::One(value()?)))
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
        // One prepared statement can't smuggle a second one; writes fail in READ ONLY.
        where_parts.push(format!("({raw})"));
    }
    let where_sql = if where_parts.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", where_parts.join(" AND "))
    };

    let mut order = Vec::new();
    for s in &q.sort {
        let col = find(&s.column)?;
        let dir = if s.desc {
            "DESC NULLS LAST"
        } else {
            "ASC NULLS FIRST"
        };
        order.push(format!("{} {dir}", quote_ident(&col.name)));
    }
    let order_sql = if order.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order.join(", "))
    };
    Ok((where_sql, order_sql, params))
}

async fn in_read_only<T>(
    c: &Client,
    work: impl std::future::Future<Output = AppResult<T>>,
) -> AppResult<T> {
    c.batch_execute("BEGIN READ ONLY").await.map_err(pg_err)?;
    let res = work.await;
    let _ = c.batch_execute("ROLLBACK").await;
    res
}

pub async fn rows(c: &Client, q: &RowsQuery) -> AppResult<Json> {
    let limit = (q.limit as usize).clamp(1, MAX_ROWS);
    let started = Instant::now();
    in_read_only(c, async {
        let cols = columns(c, &q.schema, &q.table).await?;
        let (where_sql, order_sql, params) = build_clauses(q, &cols)?;
        let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(Param::as_sql).collect();
        let select = cols
            .iter()
            .map(|c| format!("{}::text", quote_ident(&c.name)))
            .collect::<Vec<_>>()
            .join(", ");
        let table = qualified(&q.schema, &q.table);
        let sql = format!(
            "SELECT {select} FROM {table}{where_sql}{order_sql} LIMIT {limit} OFFSET {}",
            q.offset
        );
        let data = c.query(&sql, &refs).await.map_err(pg_err)?;
        let rows: Vec<Vec<Option<String>>> = data
            .iter()
            .map(|r| {
                (0..cols.len())
                    .map(|i| r.get::<_, Option<String>>(i).map(clip))
                    .collect()
            })
            .collect();
        let elapsed = started.elapsed().as_millis() as u64;
        let (total, estimated) = count(c, &table, &where_sql, &refs).await;
        Ok(json!({
            "columns": cols,
            "rows": rows,
            "total": total,
            "estimated": estimated,
            "elapsedMs": elapsed,
        }))
    })
    .await
}

/// Row count: planner estimate when unfiltered, otherwise an exact count capped at 3s.
async fn count(
    c: &Client,
    table: &str,
    where_sql: &str,
    params: &[&(dyn ToSql + Sync)],
) -> (Option<i64>, bool) {
    if where_sql.is_empty()
        && let Ok(row) = c
            .query_one(
                "SELECT reltuples::bigint FROM pg_class WHERE oid = $1::text::regclass",
                &[&table],
            )
            .await
    {
        let n: i64 = row.get(0);
        if n >= 0 {
            return (Some(n), true);
        }
    }
    if c.batch_execute("SAVEPOINT vaaradhi_count; SET LOCAL statement_timeout = 3000")
        .await
        .is_err()
    {
        return (None, false);
    }
    let sql = format!("SELECT count(*) FROM {table}{where_sql}");
    match c.query_one(&sql, params).await {
        Ok(row) => (Some(row.get(0)), false),
        Err(_) => {
            let _ = c
                .batch_execute("ROLLBACK TO SAVEPOINT vaaradhi_count")
                .await;
            (None, false)
        }
    }
}

pub async fn structure(c: &Client, schema: &str, table: &str) -> AppResult<Json> {
    in_read_only(c, async {
        let rel = qualified(schema, table);
        let p: &[&(dyn ToSql + Sync)] = &[&rel];
        let cols = c
            .query(
                "SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                        pg_get_expr(d.adbin, d.adrelid),
                        COALESCE(a.attnum = ANY(pk.conkey), false),
                        col_description(a.attrelid, a.attnum)
                 FROM pg_attribute a
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 LEFT JOIN pg_constraint pk ON pk.conrelid = a.attrelid AND pk.contype = 'p'
                 WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY a.attnum",
                p,
            )
            .await
            .map_err(pg_err)?;
        let indexes = c
            .query(
                "SELECT i.relname, pg_get_indexdef(i.oid), ix.indisunique, ix.indisprimary
                 FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
                 WHERE ix.indrelid = $1::text::regclass ORDER BY i.relname",
                p,
            )
            .await
            .map_err(pg_err)?;
        let constraints = c
            .query(
                "SELECT conname, contype::text, pg_get_constraintdef(oid)
                 FROM pg_constraint WHERE conrelid = $1::text::regclass ORDER BY contype, conname",
                p,
            )
            .await
            .map_err(pg_err)?;
        let referenced_by = c
            .query(
                "SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid)
                 FROM pg_constraint WHERE confrelid = $1::text::regclass AND contype = 'f'
                 ORDER BY 1, 2",
                p,
            )
            .await
            .map_err(pg_err)?;
        let info = c
            .query_one(
                "SELECT c.relkind::text, c.reltuples::bigint,
                        pg_total_relation_size(c.oid), obj_description(c.oid, 'pg_class'),
                        CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END
                 FROM pg_class c WHERE c.oid = $1::text::regclass",
                p,
            )
            .await
            .map_err(pg_err)?;
        Ok(json!({
            "columns": cols.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "type": r.get::<_, String>(1),
                "nullable": r.get::<_, bool>(2),
                "default": r.get::<_, Option<String>>(3),
                "primaryKey": r.get::<_, bool>(4),
                "comment": r.get::<_, Option<String>>(5),
            })).collect::<Vec<_>>(),
            "indexes": indexes.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "definition": r.get::<_, String>(1),
                "unique": r.get::<_, bool>(2),
                "primary": r.get::<_, bool>(3),
            })).collect::<Vec<_>>(),
            "constraints": constraints.iter().map(|r| json!({
                "name": r.get::<_, String>(0),
                "kind": match r.get::<_, String>(1).as_str() {
                    "p" => "primary key", "f" => "foreign key", "u" => "unique",
                    "c" => "check", "x" => "exclusion", _ => "other",
                },
                "definition": r.get::<_, String>(2),
            })).collect::<Vec<_>>(),
            "referencedBy": referenced_by.iter().map(|r| json!({
                "table": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "definition": r.get::<_, String>(2),
            })).collect::<Vec<_>>(),
            "kind": info.get::<_, String>(0),
            "estimatedRows": info.get::<_, i64>(1),
            "sizeBytes": info.get::<_, i64>(2),
            "comment": info.get::<_, Option<String>>(3),
            "viewDefinition": info.get::<_, Option<String>>(4),
        }))
    })
    .await
}

/// Tables and columns for editor autocomplete, in one round trip (capped).
pub async fn completions(c: &Client) -> AppResult<Json> {
    let rows = c
        .query(
            "SELECT n.nspname, c.relname, a.attname
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             WHERE c.relkind IN ('r','p','v','m','f')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
             ORDER BY n.nspname, c.relname, a.attnum
             LIMIT 50000",
            &[],
        )
        .await
        .map_err(pg_err)?;
    let mut tables: Vec<Json> = Vec::new();
    let mut last: Option<(String, String)> = None;
    for r in &rows {
        let (schema, table, column): (String, String, String) = (r.get(0), r.get(1), r.get(2));
        if last.as_ref() != Some(&(schema.clone(), table.clone())) {
            tables.push(json!({ "schema": schema, "name": table, "columns": [] }));
            last = Some((schema, table));
        }
        if let Some(cols) = tables.last_mut().and_then(|t| t["columns"].as_array_mut()) {
            cols.push(json!(column));
        }
    }
    Ok(Json::Array(tables))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cols() -> Vec<Column> {
        ["id", "name", "weird\"col"]
            .iter()
            .map(|n| Column {
                name: (*n).into(),
                ty: if *n == "id" {
                    "integer".into()
                } else {
                    "text".into()
                },
            })
            .collect()
    }

    fn q(filters: Vec<Filter>, sort: Vec<Sort>) -> RowsQuery {
        RowsQuery {
            schema: "s".into(),
            table: "t".into(),
            filters,
            any: false,
            raw: None,
            sort,
            limit: 10,
            offset: 0,
        }
    }

    fn f(column: &str, op: FilterOp, value: Option<&str>) -> Filter {
        Filter {
            column: column.into(),
            op,
            value: value.map(Into::into),
            values: vec![],
        }
    }

    #[test]
    fn values_are_bound_never_spliced() {
        let evil = "x'; DROP TABLE t; --";
        let (w, _, params) = build_clauses(
            &q(vec![f("name", FilterOp::Eq, Some(evil))], vec![]),
            &cols(),
        )
        .unwrap();
        assert_eq!(w, " WHERE (\"name\" = $1::text::text)");
        assert!(!w.contains("DROP"));
        assert!(matches!(&params[0], Param::One(v) if v == evil));
    }

    #[test]
    fn unknown_columns_are_rejected() {
        let bad = q(vec![f("id\" OR 1=1 --", FilterOp::IsNull, None)], vec![]);
        assert!(build_clauses(&bad, &cols()).is_err());
        let bad_sort = q(
            vec![],
            vec![Sort {
                column: "nope".into(),
                desc: false,
            }],
        );
        assert!(build_clauses(&bad_sort, &cols()).is_err());
    }

    #[test]
    fn identifiers_are_quoted() {
        let (w, o, _) = build_clauses(
            &q(
                vec![f("weird\"col", FilterOp::NotNull, None)],
                vec![Sort {
                    column: "weird\"col".into(),
                    desc: true,
                }],
            ),
            &cols(),
        )
        .unwrap();
        assert_eq!(w, " WHERE (\"weird\"\"col\" IS NOT NULL)");
        assert_eq!(o, " ORDER BY \"weird\"\"col\" DESC NULLS LAST");
    }

    #[test]
    fn combines_with_or_and_raw() {
        let mut query = q(
            vec![
                f("id", FilterOp::Gt, Some("5")),
                f("name", FilterOp::Contains, Some("a")),
            ],
            vec![],
        );
        query.any = true;
        query.raw = Some("id < 100".into());
        let (w, _, p) = build_clauses(&query, &cols()).unwrap();
        assert_eq!(
            w,
            " WHERE (\"id\" > $1::text::integer OR strpos(lower(\"name\"::text), lower($2)) > 0) AND (id < 100)"
        );
        assert_eq!(p.len(), 2);
    }

    #[test]
    fn requires_values() {
        assert!(build_clauses(&q(vec![f("id", FilterOp::Eq, None)], vec![]), &cols()).is_err());
        let between = Filter {
            column: "id".into(),
            op: FilterOp::Between,
            value: None,
            values: vec!["1".into()],
        };
        assert!(build_clauses(&q(vec![between], vec![]), &cols()).is_err());
    }
}
