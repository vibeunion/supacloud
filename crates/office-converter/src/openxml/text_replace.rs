//! Split-run non-overlapping literal text replacement across `<w:t>`, `<a:t>`, and `<t>` nodes.

use crate::openxml::xml_dom::{XmlElement, XmlNode};
use std::collections::BTreeMap;

/// Finds non-overlapping matches scanning left-to-right; ties at the same index pick the longest key.
pub fn find_matches<'a>(
    text: &str,
    sorted_keys: &[(&'a String, &'a String)],
) -> Vec<(usize, usize, &'a str)> {
    let mut matches = Vec::new();
    let mut pos = 0usize;
    while pos < text.len() {
        let mut best: Option<(usize, usize, &str)> = None;
        for (key, val) in sorted_keys {
            if key.is_empty() {
                continue;
            }
            if let Some(rel) = text[pos..].find(key.as_str()) {
                let idx = pos + rel;
                let better = match best {
                    None => true,
                    Some((bi, blen, _)) => idx < bi || (idx == bi && key.len() > blen),
                };
                if better {
                    best = Some((idx, key.len(), val.as_str()));
                }
            }
        }
        let Some((idx, len, repl)) = best else {
            break;
        };
        matches.push((idx, len, repl));
        pos = idx + len;
    }
    matches
}

pub fn sorted_replacement_entries(
    replacements: &BTreeMap<String, String>,
) -> Vec<(&String, &String)> {
    let mut entries: Vec<(&String, &String)> =
        replacements.iter().filter(|(k, _)| !k.is_empty()).collect();
    entries.sort_by(|(a, _), (b, _)| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    entries
}

/// Safe index-path based split-run replacement (zero unsafe code!).
fn collect_text_paths(
    el: &XmlElement,
    local_tag: &str,
    prefix: &mut Vec<usize>,
    out: &mut Vec<Vec<usize>>,
) {
    for (idx, child) in el.children.iter().enumerate() {
        if let XmlNode::Element(c) = child {
            prefix.push(idx);
            if c.local() == local_tag {
                out.push(prefix.clone());
            } else {
                collect_text_paths(c, local_tag, prefix, out);
            }
            prefix.pop();
        }
    }
}

fn element_at_path_mut<'a>(root: &'a mut XmlElement, path: &[usize]) -> Option<&'a mut XmlElement> {
    let mut cur = root;
    for &idx in path {
        match cur.children.get_mut(idx)? {
            XmlNode::Element(next) => cur = next,
            _ => return None,
        }
    }
    Some(cur)
}

fn element_at_path<'a>(root: &'a XmlElement, path: &[usize]) -> Option<&'a XmlElement> {
    let mut cur = root;
    for &idx in path {
        match cur.children.get(idx)? {
            XmlNode::Element(next) => cur = next,
            _ => return None,
        }
    }
    Some(cur)
}

/// Replaces literal keys across descendant `local_tag` text elements inside `container`,
/// preserving run formatting (`<w:rPr>` / `<a:rPr>`) on the first run of each match.
/// Returns `true` if at least one match was replaced.
pub fn replace_in_text_elements(
    container: &mut XmlElement,
    local_tag: &str,
    replacements: &BTreeMap<String, String>,
    preserve_space_attr: bool,
) -> bool {
    let sorted = sorted_replacement_entries(replacements);
    if sorted.is_empty() {
        return false;
    }
    let mut paths = Vec::new();
    let mut prefix = Vec::new();
    collect_text_paths(container, local_tag, &mut prefix, &mut paths);
    if paths.is_empty() {
        return false;
    }
    let mut texts: Vec<String> = paths
        .iter()
        .map(|p| {
            element_at_path(container, p)
                .map(XmlElement::text_content)
                .unwrap_or_default()
        })
        .collect();
    let full: String = texts.concat();
    let matches = find_matches(&full, &sorted);
    if matches.is_empty() {
        return false;
    }

    let mut dirty = vec![false; texts.len()];
    for (match_start, match_len, repl) in matches.into_iter().rev() {
        let match_end = match_start + match_len;
        let mut cursor = 0usize;
        let mut ranges = Vec::with_capacity(texts.len());
        for t in &texts {
            let start = cursor;
            cursor += t.len();
            ranges.push((start, cursor));
        }
        let first_idx = ranges.iter().position(|(s, e)| *e > *s && *e > match_start);
        let last_idx = ranges.iter().rposition(|(s, e)| *e > *s && *s < match_end);
        let (Some(first), Some(last)) = (first_idx, last_idx) else {
            continue;
        };
        let prefix_len = match_start.saturating_sub(ranges[first].0);
        let suffix_off = match_end.saturating_sub(ranges[last].0);
        if first == last {
            let orig = &texts[first];
            let pfx = &orig[..prefix_len.min(orig.len())];
            let sfx = &orig[suffix_off.min(orig.len())..];
            texts[first] = format!("{pfx}{repl}{sfx}");
            dirty[first] = true;
        } else {
            let pfx = texts[first][..prefix_len.min(texts[first].len())].to_owned();
            let sfx = texts[last][suffix_off.min(texts[last].len())..].to_owned();
            texts[first] = format!("{pfx}{repl}");
            dirty[first] = true;
            for idx in (first + 1)..last {
                if !texts[idx].is_empty() {
                    texts[idx].clear();
                    dirty[idx] = true;
                }
            }
            texts[last] = sfx;
            dirty[last] = true;
        }
    }

    for ((path, new_text), is_dirty) in paths.into_iter().zip(texts).zip(dirty) {
        if !is_dirty {
            continue;
        }
        if let Some(el) = element_at_path_mut(container, &path) {
            if preserve_space_attr {
                el.set_text_with_space(new_text);
            } else {
                el.set_text(new_text);
            }
        }
    }
    true
}
