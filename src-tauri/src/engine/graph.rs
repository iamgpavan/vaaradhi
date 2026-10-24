//! Schema graph for the ER diagram: every table in one schema with its
//! columns, and the foreign keys touching it. Fetched in bulk (a couple of
//! catalog queries), never one query per table.

use std::collections::HashMap;

use serde::Serialize;
use tokio_postgres::Client;

use super::pg::pg_err;
use crate::error::AppResult;

/// Tables beyond this are left out and `truncated` is set; the UI then
/// suggests focusing on one table.
pub const MAX_TABLES: usize = 1000;

#[derive(Serialize, Default)]
pub struct SchemaGraph {
    pub tables: Vec<GraphTable>,
    pub edges: Vec<GraphEdge>,
    pub truncated: bool,
}

#[derive(Serialize)]
pub struct GraphTable {
    pub schema: String,
    pub name: String,
    /// "table" or "view".
    pub kind: &'static str,
    pub columns: Vec<GraphColumn>,
}

#[derive(Serialize)]
pub struct GraphColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub pk: bool,
    pub nullable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub name: String,
    pub from_schema: String,
    pub from_table: String,
    pub from_columns: Vec<String>,
    pub to_schema: String,
    pub to_table: String,
    pub to_columns: Vec<String>,
    /// Guessed from field names and sampled values (MongoDB), not declared.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub inferred: bool,
}

impl SchemaGraph {
    /// Append a column, starting a new table when the name changes. Rows
    /// must arrive grouped by table.
    pub fn push_column(&mut self, schema: &str, table: &str, kind: &'static str, col: GraphColumn) {
        let same = self
            .tables
            .last()
            .is_some_and(|t| t.name == table && t.schema == schema);
        if !same {
            if self.tables.len() == MAX_TABLES {
                self.truncated = true;
                return;
            }
            self.tables.push(GraphTable {
                schema: schema.to_owned(),
                name: table.to_owned(),
                kind,
                columns: Vec::new(),
            });
        }
        if !self.truncated {
            self.tables.last_mut().unwrap().columns.push(col);
        }
    }

    /// Foreign keys that omit the referenced columns point at the primary key.
    pub fn fill_implicit_targets(&mut self) {
        let pks: HashMap<(&str, &str), Vec<String>> = self
            .tables
            .iter()
            .map(|t| {
                let pk = t.columns.iter().filter(|c| c.pk).map(|c| c.name.clone());
                ((t.schema.as_str(), t.name.as_str()), pk.collect())
            })
            .collect();
        for e in &mut self.edges {
            if e.to_columns.iter().all(String::is_empty) {
                e.to_columns = pks
                    .get(&(e.to_schema.as_str(), e.to_table.as_str()))
                    .cloned()
                    .unwrap_or_default();
            }
        }
    }
}

pub async fn postgres(c: &Client, schema: &str) -> AppResult<SchemaGraph> {
    let mut g = SchemaGraph::default();
    let cols = c
        .query(
            "SELECT c.relname, c.relkind IN ('v', 'm'), a.attname,
                    format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                    COALESCE(a.attnum = ANY(pk.conkey), false)
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             LEFT JOIN pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
             WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
             ORDER BY c.relname, a.attnum",
            &[&schema],
        )
        .await
        .map_err(pg_err)?;
    for r in &cols {
        let view: bool = r.get(1);
        g.push_column(
            schema,
            r.get(0),
            if view { "view" } else { "table" },
            GraphColumn {
                name: r.get(2),
                ty: r.get(3),
                nullable: r.get(4),
                pk: r.get(5),
            },
        );
    }
    // Partitions inherit their parent's foreign keys (conparentid <> 0); skip the copies.
    let fks = c
        .query(
            "SELECT con.conname, sn.nspname, sc.relname, tn.nspname, tc.relname,
                    ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i)
                          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i),
                    ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i)
                          JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i)
             FROM pg_constraint con
             JOIN pg_class sc ON sc.oid = con.conrelid JOIN pg_namespace sn ON sn.oid = sc.relnamespace
             JOIN pg_class tc ON tc.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
             WHERE con.contype = 'f' AND con.conparentid = 0 AND (sn.nspname = $1 OR tn.nspname = $1)
             ORDER BY sc.relname, con.conname",
            &[&schema],
        )
        .await
        .map_err(pg_err)?;
    g.edges = fks
        .iter()
        .map(|r| GraphEdge {
            name: r.get(0),
            from_schema: r.get(1),
            from_table: r.get(2),
            to_schema: r.get(3),
            to_table: r.get(4),
            from_columns: r.get(5),
            to_columns: r.get(6),
            inferred: false,
        })
        .collect();
    Ok(g)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, pk: bool) -> GraphColumn {
        GraphColumn {
            name: name.into(),
            ty: "int".into(),
            pk,
            nullable: false,
        }
    }

    #[test]
    fn groups_columns_by_table_and_caps_the_table_count() {
        let mut g = SchemaGraph::default();
        g.push_column("s", "a", "table", col("id", true));
        g.push_column("s", "a", "table", col("x", false));
        g.push_column("s", "b", "table", col("id", true));
        assert_eq!(g.tables.len(), 2);
        assert_eq!(g.tables[0].columns.len(), 2);

        let mut g = SchemaGraph::default();
        for i in 0..=MAX_TABLES {
            g.push_column("s", &format!("t{i}"), "table", col("id", true));
        }
        assert_eq!(g.tables.len(), MAX_TABLES);
        assert!(g.truncated);
    }

    #[test]
    fn implicit_foreign_key_targets_resolve_to_the_primary_key() {
        let mut g = SchemaGraph::default();
        g.push_column("main", "users", "table", col("id", true));
        g.edges.push(GraphEdge {
            name: "fk".into(),
            from_schema: "main".into(),
            from_table: "orders".into(),
            from_columns: vec!["user_id".into()],
            to_schema: "main".into(),
            to_table: "users".into(),
            to_columns: vec![String::new()],
            inferred: false,
        });
        g.fill_implicit_targets();
        assert_eq!(g.edges[0].to_columns, ["id"]);
    }
}
