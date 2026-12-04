//! Dangerous-statement detection for write-capable connections.
//!
//! The backend refuses these unless the request carries an explicit confirmation,
//! so a UI bug (or a compromised webview) cannot skip the prompt.

/// How to read quotes and comments. Engines (and server settings such as
/// `standard_conforming_strings` or `NO_BACKSLASH_ESCAPES`) disagree, so the
/// text is read every way and flagged if any reading finds a dangerous statement:
/// a mismatch must never hide a statement from the guard.
#[derive(Clone, Copy)]
struct Lex {
    /// `#` starts a comment (MySQL); elsewhere it is an operator.
    hash_comment: bool,
    /// Backslash escapes the next character inside quotes (MySQL default, PG `E''`).
    backslash: bool,
    /// `$tag$ … $tag$` quotes (Postgres).
    dollar: bool,
}

const READINGS: [Lex; 8] = {
    let mut out = [Lex {
        hash_comment: false,
        backslash: false,
        dollar: false,
    }; 8];
    let mut i = 0;
    while i < 8 {
        out[i] = Lex {
            hash_comment: i & 1 != 0,
            backslash: i & 2 != 0,
            dollar: i & 4 != 0,
        };
        i += 1;
    }
    out
};

/// Words of a SQL statement outside strings, quoted identifiers and comments,
/// uppercased; `;`, `(` and `)` are kept as their own tokens.
fn words(sql: &str, lex: Lex) -> Vec<String> {
    let b: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        if c == '-' && next == Some('-') || c == '#' && lex.hash_comment {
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
                if b[i] == '\\' && lex.backslash {
                    i += 1;
                }
                i += 1;
            }
            i += 1;
        } else if lex.dollar
            && c == '$'
            && (next == Some('$') || next.is_some_and(char::is_alphabetic))
        {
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
        } else if matches!(c, ';' | '(' | ')') {
            out.push(c.to_string());
            i += 1;
        } else if c.is_alphabetic() || c == '_' {
            let start = i;
            while i < b.len() && (b[i].is_alphanumeric() || b[i] == '_' || b[i] == '$') {
                i += 1;
            }
            out.push(b[start..i].iter().collect::<String>().to_ascii_uppercase());
        } else {
            i += 1;
        }
    }
    out
}

/// Whether any reading of `sql` (see [`Lex`]) has a word sequence `pred` accepts.
pub(super) fn any_reading(sql: &str, pred: impl Fn(&[String]) -> bool) -> bool {
    READINGS.iter().any(|&lex| pred(&words(sql, lex)))
}

/// Why SQL text needs confirmation, if any of its statements does under any
/// reading of its quotes and comments.
pub fn sql_danger(sql: &str) -> Option<&'static str> {
    READINGS.iter().find_map(|&lex| {
        words(sql, lex)
            .split(|t| t == ";")
            .find_map(statement_danger)
    })
}

/// Whether `WHERE` appears outside any parentheses, so a subquery's WHERE in
/// `UPDATE t SET a = (SELECT … WHERE …)` does not count as scoping the update.
fn top_level_where(w: &[String]) -> bool {
    let mut depth = 0usize;
    w.iter().any(|t| {
        match t.as_str() {
            "(" => depth += 1,
            ")" => depth = depth.saturating_sub(1),
            "WHERE" => return depth == 0,
            _ => {}
        }
        false
    })
}

fn statement_danger(w: &[String]) -> Option<&'static str> {
    // Skip a leading WITH … so `WITH x AS (…) DELETE FROM t` is still caught.
    let verb_at = w.iter().position(|t| {
        matches!(
            t.as_str(),
            "DELETE" | "UPDATE" | "DROP" | "TRUNCATE" | "ALTER" | "GRANT" | "REVOKE"
        )
    });
    let first = w
        .iter()
        .map(String::as_str)
        .find(|t| *t != "(")
        .unwrap_or("");
    let (verb, rest) = match (first, verb_at) {
        ("WITH", Some(i)) => (w[i].as_str(), &w[i..]),
        _ => (first, w),
    };
    match verb {
        "DROP" => Some("drops a database object"),
        "TRUNCATE" => Some("removes every row"),
        "ALTER" => Some("changes the schema"),
        "GRANT" | "REVOKE" => Some("changes privileges"),
        "DELETE" | "UPDATE" if !top_level_where(rest) => {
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
        "REPLICAOF" | "SLAVEOF" => Some("makes this server a replica and replaces its data"),
        "SWAPDB" => Some("swaps two whole databases"),
        "DEBUG" => Some("runs a server debugging command (can crash or block it)"),
        "SCRIPT" | "FUNCTION" => Some("manages server-side scripts"),
        "CLUSTER" => Some("changes cluster state"),
        "FAILOVER" => Some("hands the primary role to a replica"),
        "MIGRATE" => Some("moves keys to another server"),
        "ACL" => Some("changes users and permissions"),
        "MODULE" => Some("loads or unloads server code"),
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
    fn quoting_mismatches_cannot_hide_a_statement() {
        // `#` is XOR in Postgres, not a comment.
        assert!(sql_danger("select 1 # 2; drop table t").is_some());
        // Postgres standard strings: the backslash does not escape the quote.
        assert!(sql_danger(r"select 'C:\'; drop table t; --'").is_some());
        // MySQL with backslash escapes: the quote is escaped.
        assert!(sql_danger(r"select 'a\'; drop table t; '").is_some());
        // `$a$` is not a quote in MySQL.
        assert!(sql_danger("select $a$; drop table t; $a$").is_some());
    }

    #[test]
    fn where_in_a_subquery_does_not_scope_the_statement() {
        assert!(sql_danger("UPDATE t SET a = (SELECT max(b) FROM u WHERE u.id = 1)").is_some());
        assert!(sql_danger("DELETE FROM t WHERE id IN (SELECT id FROM u WHERE x)").is_none());
        assert!(sql_danger("(DELETE FROM t)").is_some());
    }

    #[test]
    fn flags_destructive_redis() {
        for cmd in [
            "REPLICAOF",
            "SLAVEOF",
            "SWAPDB",
            "DEBUG",
            "SCRIPT",
            "FUNCTION",
            "ACL",
            "MODULE",
        ] {
            assert!(redis_danger(cmd).is_some(), "{cmd}");
        }
        assert!(redis_danger("FLUSHALL").is_some());
        assert!(redis_danger("FLUSHDB").is_some());
        assert!(redis_danger("GET").is_none());
    }
}
