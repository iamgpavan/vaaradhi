//! Dangerous-statement detection for write-capable connections.
//!
//! The backend refuses these unless the request carries an explicit confirmation,
//! so a UI bug (or a compromised webview) cannot skip the prompt.

/// Words of a SQL statement outside strings, quoted identifiers and comments, uppercased.
fn words(sql: &str) -> Vec<String> {
    let b: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        if c == '-' && next == Some('-') || c == '#' {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i < b.len() && !(b[i] == '*' && b.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 2;
        } else if c == '\'' || c == '"' || c == '`' {
            i += 1;
            while i < b.len() && b[i] != c {
                if b[i] == '\\' {
                    i += 1;
                }
                i += 1;
            }
            i += 1;
        } else if c == '$' && (next == Some('$') || next.is_some_and(char::is_alphabetic)) {
            // Postgres dollar quote: skip to the matching tag.
            let mut j = i + 1;
            while j < b.len() && (b[j].is_alphanumeric() || b[j] == '_') {
                j += 1;
            }
            if b.get(j) == Some(&'$') {
                let tag: Vec<char> = b[i..=j].to_vec();
                i = j + 1;
                while i < b.len() && b[i..].iter().take(tag.len()).ne(tag.iter()) {
                    i += 1;
                }
                i += tag.len();
            } else {
                i += 1;
            }
        } else if c == ';' {
            out.push(";".into());
            i += 1;
        } else if c.is_alphabetic() || c == '_' {
            let start = i;
            while i < b.len() && (b[i].is_alphanumeric() || b[i] == '_') {
                i += 1;
            }
            out.push(b[start..i].iter().collect::<String>().to_ascii_uppercase());
        } else {
            i += 1;
        }
    }
    out
}

/// Why SQL text needs confirmation, if any of its statements does.
pub fn sql_danger(sql: &str) -> Option<&'static str> {
    words(sql).split(|t| t == ";").find_map(statement_danger)
}

fn statement_danger(w: &[String]) -> Option<&'static str> {
    // Skip a leading WITH … so `WITH x AS (…) DELETE FROM t` is still caught.
    let verb_at = w.iter().position(|t| {
        matches!(
            t.as_str(),
            "DELETE" | "UPDATE" | "DROP" | "TRUNCATE" | "ALTER" | "GRANT" | "REVOKE"
        )
    });
    let first = w.first().map(String::as_str).unwrap_or("");
    let verb = match (first, verb_at) {
        ("WITH", Some(i)) => w[i].as_str(),
        _ => first,
    };
    match verb {
        "DROP" => Some("drops a database object"),
        "TRUNCATE" => Some("removes every row"),
        "ALTER" => Some("changes the schema"),
        "GRANT" | "REVOKE" => Some("changes privileges"),
        "DELETE" | "UPDATE" if !w.iter().any(|t| t == "WHERE") => {
            Some("affects every row (no WHERE clause)")
        }
        _ => None,
    }
}

/// Why a Redis command needs confirmation, if it does.
pub fn redis_danger(name_upper: &str) -> Option<&'static str> {
    match name_upper {
        "FLUSHALL" => Some("deletes every key in every database"),
        "FLUSHDB" => Some("deletes every key in this database"),
        "SHUTDOWN" => Some("stops the server"),
        "CONFIG" => Some("changes server configuration"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_destructive_sql() {
        for sql in [
            "DROP TABLE users",
            "  truncate orders",
            "alter table t add column x int",
            "DELETE FROM users",
            "update users set active = false",
            "WITH old AS (SELECT 1) DELETE FROM users",
            "grant all on t to bob",
        ] {
            assert!(sql_danger(sql).is_some(), "{sql}");
        }
    }

    #[test]
    fn allows_scoped_writes_and_reads() {
        for sql in [
            "DELETE FROM users WHERE id = 1",
            "update users set a = 1 where id = 2",
            "select * from users",
            "insert into t values (1)",
            "select 'DROP TABLE x'",
            "select 1 -- DROP TABLE x",
            "select $$ DELETE FROM t $$",
            "select \"drop\" from t",
        ] {
            assert!(sql_danger(sql).is_none(), "{sql}");
        }
    }

    #[test]
    fn checks_every_statement() {
        assert!(sql_danger("select 1; DROP TABLE users").is_some());
        assert!(sql_danger("DELETE FROM a WHERE id = 1; DELETE FROM b").is_some());
        assert!(sql_danger("select ';'; select 2").is_none());
    }

    #[test]
    fn where_inside_a_string_does_not_count() {
        assert!(sql_danger("DELETE FROM t -- where id = 1").is_some());
        assert!(sql_danger("UPDATE t SET note = 'where'").is_some());
    }

    #[test]
    fn flags_destructive_redis() {
        assert!(redis_danger("FLUSHALL").is_some());
        assert!(redis_danger("FLUSHDB").is_some());
        assert!(redis_danger("GET").is_none());
    }
}
