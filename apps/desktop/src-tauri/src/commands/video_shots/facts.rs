use serde_json::{Map, Value};

const SHOT_SIZES: &[&str] = &["大远景", "远景", "全景", "中景", "近景", "特写", "大特写"];
const CAMERA_MOTIONS: &[&str] = &[
    "固定", "推", "拉", "摇", "移", "跟", "升降", "环绕", "手持", "变焦",
];
const QUALITY_ISSUES: &[&str] = &[
    "抖动", "模糊", "过暗", "过曝", "黑场", "水印", "遮挡", "低清",
];

fn trimmed(value: &Value) -> Option<&str> {
    // Match JavaScript trim() in the Worker at the two differing code points.
    value
        .as_str()
        .map(|s| {
            s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
        })
        .filter(|s| !s.is_empty())
}

fn integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.fract() == 0.0)
}

pub(super) fn normalize_facts(value: &Value) -> Option<Value> {
    let input = value.as_object()?;
    let mut facts = Map::new();

    for (key, allowed) in [("shot_size", SHOT_SIZES), ("camera_motion", CAMERA_MOTIONS)] {
        if let Some(text) = input
            .get(key)
            .and_then(trimmed)
            .filter(|s| allowed.contains(s))
        {
            facts.insert(key.into(), text.into());
        }
    }
    for (key, max_chars) in [("scene", 40), ("lighting", 20)] {
        if let Some(text) = input.get(key).and_then(trimmed) {
            facts.insert(
                key.into(),
                text.chars().take(max_chars).collect::<String>().into(),
            );
        }
    }
    for (key, max_items, max_chars) in [
        ("subjects", 6, 20),
        ("actions", 6, 20),
        ("mood", 4, 12),
        ("colors", 4, 12),
        ("season_holiday", 4, 12),
        ("on_screen_text", 6, 40),
    ] {
        let Some(items) = input.get(key).and_then(Value::as_array) else {
            continue;
        };
        let texts: Vec<_> = items
            .iter()
            .filter_map(trimmed)
            .take(max_items)
            .map(|text| text.chars().take(max_chars).collect::<String>().into())
            .collect();
        if !texts.is_empty() {
            facts.insert(key.into(), Value::Array(texts));
        }
    }
    if let Some(visible) = input.get("product_visible").and_then(Value::as_bool) {
        facts.insert("product_visible".into(), visible.into());
    }
    if let Some(count) = input
        .get("people_count")
        .and_then(integer)
        .filter(|&n| n >= 0.0)
    {
        facts.insert("people_count".into(), (count.min(20.0) as u8).into());
    }
    if let Some(items) = input.get("quality_issues").and_then(Value::as_array) {
        let mut issues = Vec::new();
        for issue in items.iter().filter_map(trimmed) {
            if QUALITY_ISSUES.contains(&issue) && !issues.contains(&issue) {
                issues.push(issue);
            }
        }
        if !issues.is_empty() {
            facts.insert("quality_issues".into(), issues.into());
        }
    }
    if let Some(score) = input
        .get("usability")
        .and_then(integer)
        .filter(|n| (1.0..=5.0).contains(n))
    {
        facts.insert("usability".into(), (score as u8).into());
    }
    (!facts.is_empty()).then_some(Value::Object(facts))
}

pub(super) fn parse_facts(raw: &str) -> Option<Value> {
    normalize_facts(&serde_json::from_str(raw).ok()?)
}
