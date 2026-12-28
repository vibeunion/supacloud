//! Pure-Rust OOXML sanitizer: macro stripping + ContentType downgrade, comments, revisions,
//! hidden sheets/rows/columns, external links, and metadata scrubbing.

use crate::openxml::opc::{resolve_rel_target, OpcPackage};
use crate::openxml::xml_dom::{XmlElement, XmlNode};
use crate::openxml::{
    clean_format_ext, file_ext_lower, SanitizeOutput, SanitizeSpec, CT_DOCX_MAIN, CT_PPTX_MAIN,
    CT_XLSX_MAIN, REL_ATTACHED_TEMPLATE, REL_COMMENTS, REL_COMMENTS_EXTENDED,
    REL_COMMENTS_EXTENSIBLE, REL_COMMENTS_IDS, REL_COMMENT_AUTHORS, REL_CORE_PROPS,
    REL_CUSTOM_PROPS, REL_ENDNOTES, REL_EXTENDED_PROPS, REL_EXTERNAL_LINK, REL_FOOTER,
    REL_FOOTNOTES, REL_HEADER, REL_NOTES_SLIDE, REL_REVISION_HEADERS, REL_REVISION_LOG,
    REL_SETTINGS, REL_SLIDE, REL_THREADED_COMMENT, REL_THUMBNAIL, REL_USERNAMES, REL_VBA_DATA,
    REL_VBA_PROJECT, REL_VML_DRAWING, REL_WORKSHEET,
};
use std::collections::BTreeSet;
use std::path::Path;

const WORD_DELETE_REVISION_TAGS: &[&str] = &[
    "del",
    "moveFrom",
    "moveFromRangeStart",
    "moveFromRangeEnd",
    "moveToRangeStart",
    "moveToRangeEnd",
    "rPrChange",
    "pPrChange",
    "sectPrChange",
    "tblPrChange",
    "tblGridChange",
    "trPrChange",
    "tcPrChange",
    "numberingChange",
];

const WORD_UNWRAP_REVISION_TAGS: &[&str] = &["ins", "moveTo"];

const WORD_COMMENT_MARKERS: &[&str] = &["commentRangeStart", "commentRangeEnd", "commentReference"];

const CORE_SCRUB_FIELDS: &[&str] = &[
    "creator",
    "lastModifiedBy",
    "title",
    "subject",
    "keywords",
    "description",
    "category",
    "contentStatus",
    "identifier",
    "version",
    "revision",
    "created",
    "modified",
    "lastPrinted",
];

const APP_SCRUB_FIELDS: &[&str] = &[
    "Company",
    "Manager",
    "Application",
    "AppVersion",
    "Template",
    "HyperlinkBase",
];

fn strip_word_comments_and_revisions(
    el: &mut XmlElement,
    remove_comments: bool,
    accept_revisions: bool,
    revisions_accepted: &mut usize,
) {
    let mut next_children = Vec::with_capacity(el.children.len());
    for child in el.children.drain(..) {
        match child {
            XmlNode::Element(mut c) => {
                let local = c.local().to_owned();
                if remove_comments && WORD_COMMENT_MARKERS.contains(&local.as_str()) {
                    continue;
                }
                if accept_revisions && WORD_DELETE_REVISION_TAGS.contains(&local.as_str()) {
                    *revisions_accepted += 1;
                    continue;
                }
                if accept_revisions && WORD_UNWRAP_REVISION_TAGS.contains(&local.as_str()) {
                    *revisions_accepted += 1;
                    strip_word_comments_and_revisions(
                        &mut c,
                        remove_comments,
                        accept_revisions,
                        revisions_accepted,
                    );
                    next_children.extend(c.children);
                    continue;
                }
                strip_word_comments_and_revisions(
                    &mut c,
                    remove_comments,
                    accept_revisions,
                    revisions_accepted,
                );
                next_children.push(XmlNode::Element(c));
            }
            other => next_children.push(other),
        }
    }
    el.children = next_children;
}

fn delete_owned_subparts(
    pkg: &mut OpcPackage,
    owner_part: &str,
    rel_types: &[&str],
) -> Result<usize, String> {
    let removed = pkg.remove_relationships_matching(owner_part, |r| {
        !r.external && rel_types.contains(&r.rel_type.as_str())
    })?;
    let mut count = 0usize;
    for r in removed {
        if let Some(target) = resolve_rel_target(owner_part, &r.target) {
            pkg.delete_part_and_rels(&target)?;
            count += 1;
        }
    }
    Ok(count)
}

fn scrub_metadata(pkg: &mut OpcPackage) -> Result<bool, String> {
    let pkg_rels = pkg.relationships("")?;
    let core_part = pkg_rels
        .iter()
        .find(|r| !r.external && r.rel_type == REL_CORE_PROPS)
        .and_then(|r| resolve_rel_target("", &r.target))
        .unwrap_or_else(|| "docProps/core.xml".to_owned());
    if let Some(mut doc) = pkg.read_xml(&core_part)? {
        for child in &mut doc.root.children {
            if let XmlNode::Element(el) = child {
                if CORE_SCRUB_FIELDS.contains(&el.local()) {
                    el.set_text("");
                }
            }
        }
        pkg.write_xml(&core_part, &doc)?;
    }

    let app_part = pkg_rels
        .iter()
        .find(|r| !r.external && r.rel_type == REL_EXTENDED_PROPS)
        .and_then(|r| resolve_rel_target("", &r.target))
        .unwrap_or_else(|| "docProps/app.xml".to_owned());
    if let Some(mut doc) = pkg.read_xml(&app_part)? {
        for child in &mut doc.root.children {
            if let XmlNode::Element(el) = child {
                if APP_SCRUB_FIELDS.contains(&el.local()) {
                    el.set_text("");
                }
            }
        }
        pkg.write_xml(&app_part, &doc)?;
    }

    let custom_removed = pkg.remove_relationships_matching("", |r| {
        !r.external && (r.rel_type == REL_CUSTOM_PROPS || r.rel_type == REL_THUMBNAIL)
    })?;
    for r in custom_removed {
        if let Some(target) = resolve_rel_target("", &r.target) {
            pkg.delete_part_and_rels(&target)?;
        }
    }
    if pkg.parts.contains_key("docProps/custom.xml") {
        pkg.delete_part_and_rels("docProps/custom.xml")?;
    }
    let thumbs: Vec<String> = pkg
        .parts
        .keys()
        .filter(|k| k.to_ascii_lowercase().contains("thumbnail"))
        .cloned()
        .collect();
    for t in thumbs {
        pkg.delete_part_and_rels(&t)?;
    }
    Ok(true)
}

fn strip_macros(
    pkg: &mut OpcPackage,
    main_part: &str,
    clean_main_ct: &str,
    remove_macros: bool,
) -> Result<(bool, bool), String> {
    let found = pkg.has_vba_project();
    if !remove_macros {
        return Ok((found, false));
    }
    let mut removed_any = false;
    let vba_rels = pkg.remove_relationships_matching(main_part, |r| {
        !r.external && r.rel_type == REL_VBA_PROJECT
    })?;
    for r in vba_rels {
        if let Some(vba_part) = resolve_rel_target(main_part, &r.target) {
            let _ = delete_owned_subparts(pkg, &vba_part, &[REL_VBA_DATA])?;
            pkg.delete_part_and_rels(&vba_part)?;
            removed_any = true;
        }
    }
    let stray_vba: Vec<String> = pkg
        .parts
        .keys()
        .filter(|k| {
            let low = k.to_ascii_lowercase();
            low.ends_with("vbaproject.bin") || low.ends_with("vbadata.xml")
        })
        .cloned()
        .collect();
    for p in stray_vba {
        pkg.delete_part_and_rels(&p)?;
        removed_any = true;
    }
    // Always downgrade main part ContentType from macroEnabled to clean standard OOXML.
    pkg.set_override_content_type(main_part, clean_main_ct)?;
    Ok((found, removed_any))
}

fn sanitize_docx(
    pkg: &mut OpcPackage,
    main_part: &str,
    spec: &SanitizeSpec,
    out: &mut SanitizeOutput,
) -> Result<(), String> {
    let mut parts_to_walk = vec![main_part.to_owned()];
    for rel in pkg.relationships(main_part)? {
        if rel.external {
            continue;
        }
        if matches!(
            rel.rel_type.as_str(),
            REL_HEADER | REL_FOOTER | REL_FOOTNOTES | REL_ENDNOTES
        ) {
            if let Some(t) = resolve_rel_target(main_part, &rel.target) {
                parts_to_walk.push(t);
            }
        }
    }

    if spec.remove_comments {
        let comment_rels = pkg.remove_relationships_matching(main_part, |r| {
            !r.external
                && matches!(
                    r.rel_type.as_str(),
                    REL_COMMENTS
                        | REL_COMMENTS_EXTENDED
                        | REL_COMMENTS_IDS
                        | REL_COMMENTS_EXTENSIBLE
                )
        })?;
        for r in comment_rels {
            if let Some(target) = resolve_rel_target(main_part, &r.target) {
                if r.rel_type == REL_COMMENTS {
                    let count = pkg
                        .read_xml(&target)?
                        .map(|d| d.root.children_els("comment").count())
                        .unwrap_or(0);
                    out.comments_removed += count.max(1);
                }
                pkg.delete_part_and_rels(&target)?;
            }
        }
    }

    for part in parts_to_walk {
        if let Some(mut doc) = pkg.read_xml(&part)? {
            strip_word_comments_and_revisions(
                &mut doc.root,
                spec.remove_comments,
                spec.accept_revisions,
                &mut out.revisions_accepted,
            );
            pkg.write_xml(&part, &doc)?;
        }
    }

    if let Some(settings_rel) = pkg
        .relationships(main_part)?
        .into_iter()
        .find(|r| !r.external && r.rel_type == REL_SETTINGS)
    {
        if let Some(settings_part) = resolve_rel_target(main_part, &settings_rel.target) {
            if let Some(mut sdoc) = pkg.read_xml(&settings_part)? {
                let mut dirty = false;
                if spec.accept_revisions {
                    let before = sdoc.root.children.len();
                    sdoc.root.children.retain(
                        |c| !matches!(c, XmlNode::Element(e) if e.local() == "trackRevisions"),
                    );
                    if sdoc.root.children.len() != before {
                        out.revisions_accepted += before - sdoc.root.children.len();
                        dirty = true;
                    }
                }
                if spec.remove_external_links {
                    let before = sdoc.root.children.len();
                    sdoc.root.children.retain(
                        |c| !matches!(c, XmlNode::Element(e) if e.local() == "attachedTemplate"),
                    );
                    if sdoc.root.children.len() != before {
                        out.external_links_removed += before - sdoc.root.children.len();
                        dirty = true;
                    }
                    let _ = pkg.remove_relationships_matching(&settings_part, |r| {
                        r.external && r.rel_type == REL_ATTACHED_TEMPLATE
                    })?;
                }
                if dirty {
                    pkg.write_xml(&settings_part, &sdoc)?;
                }
            }
        }
    }
    Ok(())
}

fn sanitize_xlsx(
    pkg: &mut OpcPackage,
    wb_part: &str,
    spec: &SanitizeSpec,
    out: &mut SanitizeOutput,
) -> Result<(), String> {
    if spec.accept_revisions {
        let rev_rels = pkg.remove_relationships_matching(wb_part, |r| {
            !r.external && matches!(r.rel_type.as_str(), REL_REVISION_HEADERS | REL_USERNAMES)
        })?;
        for r in rev_rels {
            if let Some(target) = resolve_rel_target(wb_part, &r.target) {
                let _ = delete_owned_subparts(pkg, &target, &[REL_REVISION_LOG])?;
                pkg.delete_part_and_rels(&target)?;
                out.revisions_accepted += 1;
            }
        }
    }

    let mut wb_doc = pkg
        .read_xml(wb_part)?
        .ok_or_else(|| format!("missing workbook XML '{wb_part}'"))?;
    let mut wb_dirty = false;

    if spec.remove_external_links {
        let ext_rels = pkg.remove_relationships_matching(wb_part, |r| {
            !r.external && r.rel_type == REL_EXTERNAL_LINK
        })?;
        for r in ext_rels {
            if let Some(target) = resolve_rel_target(wb_part, &r.target) {
                pkg.delete_part_and_rels(&target)?;
                out.external_links_removed += 1;
            }
        }
        let before = wb_doc.root.children.len();
        wb_doc
            .root
            .children
            .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "externalReferences"));
        if wb_doc.root.children.len() != before {
            wb_dirty = true;
        }
    }

    let wb_rels = pkg.relationships(wb_part)?;
    let mut all_sheets: Vec<(usize, String, String, String, bool)> = Vec::new();
    if let Some(sheets_el) = wb_doc.root.child_el("sheets") {
        for (idx, sh) in sheets_el.children_els("sheet").enumerate() {
            let name = sh.attr("name").unwrap_or("").to_owned();
            let rid = sh.attr_local("id").unwrap_or("").to_owned();
            let state = sh.attr("state").unwrap_or("visible");
            let hidden = matches!(state, "hidden" | "veryHidden");
            if hidden {
                out.hidden_sheets_found.push(name.clone());
            }
            let part = wb_rels
                .iter()
                .find(|r| r.id == rid && !r.external && r.rel_type == REL_WORKSHEET)
                .and_then(|r| resolve_rel_target(wb_part, &r.target))
                .unwrap_or_default();
            all_sheets.push((idx, name, rid, part, hidden));
        }
    }

    let hidden_count = all_sheets.iter().filter(|s| s.4).count();
    let mut removed_rids = BTreeSet::new();
    let mut removed_ids = BTreeSet::new();
    let mut removed_names = Vec::new();
    if spec.remove_hidden_sheets && hidden_count > 0 && hidden_count < all_sheets.len() {
        for (idx, name, rid, part, hidden) in &all_sheets {
            if !hidden {
                continue;
            }
            removed_rids.insert(rid.clone());
            removed_ids.insert(*idx);
            removed_names.push(name.clone());
            out.hidden_sheets_removed.push(name.clone());
            if !part.is_empty() {
                pkg.delete_part_and_rels(part)?;
            }
        }
        if let Some(sheets_el) = wb_doc.root.child_el_mut("sheets") {
            sheets_el.children.retain(|c| {
                !matches!(c, XmlNode::Element(e) if e.local() == "sheet" && e.attr_local("id").is_some_and(|id| removed_rids.contains(id)))
            });
        }
        pkg.remove_relationships_matching(wb_part, |r| removed_rids.contains(&r.id))?;
        if let Some(dns) = wb_doc.root.child_el_mut("definedNames") {
            dns.children.retain(|c| {
                let XmlNode::Element(dn) = c else {
                    return true;
                };
                if let Some(lid) = dn
                    .attr("localSheetId")
                    .and_then(|s| s.parse::<usize>().ok())
                {
                    if removed_ids.contains(&lid) {
                        return false;
                    }
                }
                let txt = dn.text_content();
                !removed_names.iter().any(|n| {
                    txt.contains(&format!("{n}!"))
                        || txt.contains(&format!("'{}'!", n.replace('\'', "''")))
                })
            });
        }
        wb_dirty = true;
    }

    if wb_dirty {
        pkg.write_xml(wb_part, &wb_doc)?;
    }

    for (_, _, rid, part, _) in all_sheets {
        if removed_rids.contains(&rid) || part.is_empty() {
            continue;
        }
        let mut had_comments = false;
        if spec.remove_comments {
            let crels = pkg.remove_relationships_matching(&part, |r| {
                !r.external && matches!(r.rel_type.as_str(), REL_COMMENTS | REL_THREADED_COMMENT)
            })?;
            for r in crels {
                had_comments = true;
                if let Some(target) = resolve_rel_target(&part, &r.target) {
                    let count = pkg
                        .read_xml(&target)?
                        .map(|d| {
                            let mut nodes = Vec::new();
                            d.root.collect_descendants("comment", &mut nodes);
                            let mut tnodes = Vec::new();
                            d.root.collect_descendants("threadedComment", &mut tnodes);
                            nodes.len() + tnodes.len()
                        })
                        .unwrap_or(0);
                    out.comments_removed += count.max(1);
                    pkg.delete_part_and_rels(&target)?;
                }
            }
        }

        if let Some(mut ws_doc) = pkg.read_xml(&part)? {
            let mut ws_dirty = false;
            if had_comments {
                let before = ws_doc.root.children.len();
                ws_doc
                    .root
                    .children
                    .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "legacyDrawing"));
                if ws_doc.root.children.len() != before {
                    ws_dirty = true;
                }
                let _ = delete_owned_subparts(pkg, &part, &[REL_VML_DRAWING])?;
            }
            if spec.remove_hidden_rows_and_columns {
                if let Some(sd) = ws_doc.root.child_el_mut("sheetData") {
                    let before = sd.children.len();
                    sd.children.retain(|c| {
                        !matches!(c, XmlNode::Element(e) if e.local() == "row" && matches!(e.attr("hidden"), Some("1") | Some("true")))
                    });
                    let diff = before - sd.children.len();
                    if diff > 0 {
                        out.hidden_rows_removed += diff;
                        ws_dirty = true;
                    }
                }
                if let Some(cols) = ws_doc.root.child_el_mut("cols") {
                    let before = cols.children.len();
                    cols.children.retain(|c| {
                        !matches!(c, XmlNode::Element(e) if e.local() == "col" && matches!(e.attr("hidden"), Some("1") | Some("true")))
                    });
                    let diff = before - cols.children.len();
                    if diff > 0 {
                        out.hidden_columns_removed += diff;
                        ws_dirty = true;
                    }
                    if cols.children.is_empty() {
                        ws_doc
                            .root
                            .children
                            .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "cols"));
                    }
                }
            }
            if ws_dirty {
                pkg.write_xml(&part, &ws_doc)?;
            }
        }
    }
    Ok(())
}

fn sanitize_pptx(
    pkg: &mut OpcPackage,
    pres_part: &str,
    spec: &SanitizeSpec,
    out: &mut SanitizeOutput,
) -> Result<(), String> {
    if !spec.remove_comments {
        return Ok(());
    }
    for rel in pkg.relationships(pres_part)? {
        if rel.external || rel.rel_type != REL_SLIDE {
            continue;
        }
        let Some(slide_part) = resolve_rel_target(pres_part, &rel.target) else {
            continue;
        };
        let crels = pkg.remove_relationships_matching(&slide_part, |r| {
            !r.external && r.rel_type == REL_COMMENTS
        })?;
        for r in crels {
            if let Some(target) = resolve_rel_target(&slide_part, &r.target) {
                let count = pkg
                    .read_xml(&target)?
                    .map(|d| {
                        let mut nodes = Vec::new();
                        d.root.collect_descendants("cm", &mut nodes);
                        nodes.len()
                    })
                    .unwrap_or(0);
                out.comments_removed += count.max(1);
                pkg.delete_part_and_rels(&target)?;
            }
        }
        for srel in pkg.relationships(&slide_part)? {
            if !srel.external && srel.rel_type == REL_NOTES_SLIDE {
                // Leave notes intact; comments on notes are rare
            }
        }
    }
    let _ = delete_owned_subparts(pkg, pres_part, &[REL_COMMENT_AUTHORS])?;
    Ok(())
}

pub fn sanitize_document(
    input: &Path,
    output: &Path,
    spec: &SanitizeSpec,
) -> Result<SanitizeOutput, String> {
    if !input.is_file() {
        return Err("input file does not exist".to_owned());
    }
    let in_ext = file_ext_lower(input);
    let out_ext = file_ext_lower(output);
    let (clean_ext, format) = clean_format_ext(&in_ext).ok_or_else(|| {
        "only .docx/.docm, .xlsx/.xlsm and .pptx/.pptm inputs are supported".to_owned()
    })?;
    if spec.remove_macros {
        if out_ext != clean_ext {
            return Err(format!(
                "output extension must be {clean_ext} when removeMacros is true"
            ));
        }
    } else if out_ext != in_ext && out_ext != clean_ext {
        return Err(format!("output extension must be {in_ext} or {clean_ext}"));
    }

    let mut pkg = OpcPackage::open(input)?;
    let main_part = pkg
        .main_document_part()?
        .ok_or_else(|| "missing main document part".to_owned())?;

    let external_links_found = pkg.collect_external_links();
    let (macros_found, macros_removed) = strip_macros(
        &mut pkg,
        &main_part,
        match format {
            "docx" => CT_DOCX_MAIN,
            "xlsx" => CT_XLSX_MAIN,
            "pptx" => CT_PPTX_MAIN,
            _ => CT_DOCX_MAIN,
        },
        spec.remove_macros,
    )?;

    let mut out = SanitizeOutput {
        format: format.to_owned(),
        comments_removed: 0,
        revisions_accepted: 0,
        hidden_sheets_found: Vec::new(),
        hidden_sheets_removed: Vec::new(),
        hidden_rows_removed: 0,
        hidden_columns_removed: 0,
        metadata_scrubbed: false,
        macros_found,
        macros_removed,
        external_links_found,
        external_links_removed: 0,
    };

    match format {
        "docx" => sanitize_docx(&mut pkg, &main_part, spec, &mut out)?,
        "xlsx" => sanitize_xlsx(&mut pkg, &main_part, spec, &mut out)?,
        "pptx" => sanitize_pptx(&mut pkg, &main_part, spec, &mut out)?,
        _ => {}
    }

    if spec.scrub_metadata {
        out.metadata_scrubbed = scrub_metadata(&mut pkg)?;
    }

    pkg.save(output)?;
    Ok(out)
}
