//! Building blocks for the `overview` op: display-ready sections that one UI
//! renders for every engine. Each section fails on its own, so a user without
//! rights to one view still sees the rest.

use serde_json::{Value as Json, json};

use crate::error::AppResult;

pub fn section(title: &str, body: AppResult<Json>) -> Json {
    match body {
        Ok(Json::Object(mut m)) => {
            m.insert("title".into(), title.into());
            Json::Object(m)
        }
        Ok(_) => json!({ "title": title }),
        Err(e) => json!({ "title": title, "error": e.to_string() }),
    }
}

/// Mark a table section's rows as stoppable with `killOperation`, using the id in
/// `id_column`. `terminate` when the engine can also close the whole connection.
pub fn killable(mut t: Json, id_column: usize, terminate: bool) -> Json {
    t["kill"] = json!({ "idColumn": id_column, "terminate": terminate });
    t
}

pub fn table(columns: &[&str], rows: Vec<Vec<Option<String>>>, note: Option<&str>) -> Json {
    json!({ "columns": columns, "rows": rows, "note": note })
}

/// Split the last `n` columns off each row as numbers, for charts. Queries
/// return them as text after the display columns.
pub fn split_numbers(rows: &mut [Vec<Option<String>>], n: usize) -> Vec<Vec<f64>> {
    rows.iter_mut()
        .map(|r| {
            r.split_off(r.len() - n)
                .into_iter()
                .map(|v| v.and_then(|v| v.parse().ok()).unwrap_or(0.0))
                .collect()
        })
        .collect()
}

/// A meter for a ratio: how full, and how worried to be.
pub fn meter(fraction: f64, warn: bool, danger: bool) -> Json {
    let level = if danger {
        "danger"
    } else if warn {
        "warn"
    } else {
        "ok"
    };
    json!({ "fraction": fraction.clamp(0.0, 1.0), "level": level })
}

/// Human-readable byte count, e.g. "1.5 MB".
pub fn fmt_bytes(n: f64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let (mut v, mut i) = (n, 0);
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{v:.0} {}", UNITS[i])
    } else {
        format!("{v:.1} {}", UNITS[i])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;

    #[test]
    fn sections_carry_their_title_and_fail_alone() {
        assert_eq!(section("A", Ok(json!({ "facts": [] })))["title"], "A");
        let e = section("B", Err(AppError::Invalid("denied")));
        assert_eq!(
            (e["title"].as_str(), e["error"].as_str()),
            (Some("B"), Some("denied"))
        );
    }

    #[test]
    fn meters_clamp_and_grade() {
        assert_eq!(
            meter(1.4, true, true),
            json!({ "fraction": 1.0, "level": "danger" })
        );
        assert_eq!(meter(0.5, true, false)["level"], "warn");
        assert_eq!(meter(0.5, false, false)["level"], "ok");
    }

    #[test]
    fn numbers_split_off_the_end_of_each_row() {
        let mut rows = vec![vec![Some("a".into()), Some("12".into()), None]];
        assert_eq!(split_numbers(&mut rows, 2), vec![vec![12.0, 0.0]]);
        assert_eq!(rows, vec![vec![Some("a".to_owned())]]);
    }

    #[test]
    fn bytes_format_like_the_ui() {
        assert_eq!(fmt_bytes(512.0), "512 B");
        assert_eq!(fmt_bytes(1536.0), "1.5 KB");
        assert_eq!(fmt_bytes(3.0 * 1024.0 * 1024.0 * 1024.0), "3.0 GB");
    }
}
