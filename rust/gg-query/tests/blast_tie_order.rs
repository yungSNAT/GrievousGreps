//! Orderings the differential run against `src/blast/` caught: `localeCompare`'s
//! punctuation order, first-seen order for tied modules, and `TestReach` key order.

use std::cmp::Ordering;

use gg_query::blast::types::TestReach;
use gg_query::graph::js_locale_cmp;

#[path = "blast_core_parity/helpers.rs"]
#[allow(dead_code)]
mod helpers;

use helpers::{build_store, edge, file_node, modified, run_blast, sym_node};
use serde_json::json;

#[test]
fn locale_cmp_follows_icu_ascii_order() {
    // `"test_echo_via_pager.py".localeCompare("test_echo.py")` is -1 in Node.
    assert_eq!(
        js_locale_cmp("test_echo_via_pager.py", "test_echo.py"),
        Ordering::Less
    );
    // Punctuation before digits before letters; `-` sorts before a letter.
    assert_eq!(js_locale_cmp("a-b", "ab"), Ordering::Less);
    assert_eq!(js_locale_cmp("~", "0"), Ordering::Less);
    assert_eq!(js_locale_cmp("9", "a"), Ordering::Less);
    assert_eq!(js_locale_cmp(" ", "_"), Ordering::Less);
    // Non-ASCII after every ASCII character; case still breaks ties lowercase first.
    assert_eq!(js_locale_cmp("z", "\u{e9}"), Ordering::Less);
    assert_eq!(js_locale_cmp("a", "A"), Ordering::Less);
    assert_eq!(js_locale_cmp("ab", "ab"), Ordering::Equal);
}

#[test]
fn test_reach_json_puts_inferred_after_symbols() {
    let reach = TestReach {
        path: "tests/x.rs".to_string(),
        depth: 2,
        changed: false,
        symbols: vec!["a".to_string()],
        inferred: true,
    };
    assert_eq!(
        serde_json::to_string(&reach).unwrap(),
        r#"{"path":"tests/x.rs","depth":2,"symbols":["a"],"inferred":true}"#
    );
}

#[test]
fn tied_modules_keep_first_seen_order() {
    let graph = json!({
        "meta": { "nodeCount": 0, "edgeCount": 0 },
        "nodes": [
            file_node("src/a.ts", "L1-L3"), file_node("x/one.ts", "L1-L3"),
            file_node("b/two.ts", "L1-L3"), file_node("m/three.ts", "L1-L3"),
            sym_node("foo", "foo", "function", "src/a.ts", "L1-L3", None),
            sym_node("h1", "hub", "function", "x/one.ts", "L1-L3", None),
            sym_node("h2", "hub", "function", "b/two.ts", "L1-L3", None),
            sym_node("h3", "hub", "function", "m/three.ts", "L1-L3", None),
        ],
        "edges": [
            edge("h1", "foo", "calls", "extracted"),
            edge("h2", "foo", "calls", "extracted"),
            edge("h3", "foo", "calls", "extracted"),
        ],
        "unresolvedCalls": []
    });
    let (tmp, store) = build_store(&[], &[], &graph);
    let mut seen = None;
    // A hash-ordered grouping shuffles tied modules between runs; first-seen order cannot.
    for _ in 0..24 {
        let changed = vec![modified("src/a.ts", &[(1, 1)], Vec::new())];
        let r = run_blast(&store, tmp.path(), changed, 2, false, false);
        let mut first_seen: Vec<&str> = Vec::new();
        for i in &r.impacted {
            let dir = &i.path[..=i.path.find('/').unwrap()];
            if !first_seen.contains(&dir) {
                first_seen.push(dir);
            }
        }
        let keys: Vec<String> = r.modules.iter().map(|m| m.key.clone()).collect();
        assert_eq!(keys, first_seen, "tied modules follow the walk's order");
        assert!(r.modules.iter().all(|m| m.label == "hub"));
        match &seen {
            None => seen = Some(keys),
            Some(prev) => assert_eq!(prev, &keys),
        }
    }
}
