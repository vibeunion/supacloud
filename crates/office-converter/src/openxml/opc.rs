//! Bounded OPC (ZIP) package reader/writer, Content_Types, and `.rels` graph utilities.

use crate::openxml::xml_dom::{XmlDoc, XmlElement, XmlNode};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Cursor, Read, Write};
use std::path::Path;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const MAX_ZIP_ENTRIES: usize = 10_000;
pub const MAX_SINGLE_PART_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Relationship {
    pub id: String,
    pub rel_type: String,
    pub target: String,
    pub external: bool,
}

#[derive(Debug, Clone)]
pub struct OpcPackage {
    pub parts: BTreeMap<String, Vec<u8>>,
}

pub fn normalize_part_name(raw: &str) -> Result<String, String> {
    if raw.contains('\0') || raw.contains('\\') {
        return Err(format!("unsafe archive entry path '{raw}'"));
    }
    let trimmed = raw.trim_start_matches('/');
    let mut segs: Vec<&str> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("path traversal in archive entry '{raw}'"));
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return Err(format!("empty archive entry path '{raw}'"));
    }
    Ok(segs.join("/"))
}

pub fn rels_path_for(part: &str) -> String {
    if part.is_empty() || part == "/" {
        return "_rels/.rels".to_owned();
    }
    let clean = part.trim_start_matches('/');
    match clean.rsplit_once('/') {
        Some((dir, file)) => format!("{dir}/_rels/{file}.rels"),
        None => format!("_rels/{clean}.rels"),
    }
}

pub fn resolve_rel_target(owner_part: &str, target: &str) -> Option<String> {
    let t = target.trim();
    if t.is_empty() {
        return None;
    }
    let mut segs: Vec<&str> = Vec::new();
    if !t.starts_with('/') {
        if let Some((dir, _)) = owner_part.trim_start_matches('/').rsplit_once('/') {
            for s in dir.split('/') {
                if !s.is_empty() {
                    segs.push(s);
                }
            }
        }
    }
    for s in t.trim_start_matches('/').split('/') {
        match s {
            "" | "." => {}
            ".." => {
                segs.pop()?;
            }
            other => segs.push(other),
        }
    }
    if segs.is_empty() {
        None
    } else {
        Some(segs.join("/"))
    }
}

impl OpcPackage {
    pub fn empty() -> Self {
        Self {
            parts: BTreeMap::new(),
        }
    }

    pub fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| format!("failed to open archive: {e}"))?;
        let mut archive =
            ZipArchive::new(file).map_err(|e| format!("invalid OOXML ZIP archive: {e}"))?;
        if archive.len() > MAX_ZIP_ENTRIES {
            return Err(format!(
                "archive exceeds maximum entry limit ({MAX_ZIP_ENTRIES})"
            ));
        }
        let mut parts = BTreeMap::new();
        let mut total_bytes = 0u64;
        for i in 0..archive.len() {
            let entry = archive
                .by_index(i)
                .map_err(|e| format!("corrupt ZIP entry {i}: {e}"))?;
            let raw_name = entry
                .name()
                .map_err(|e| format!("invalid ZIP entry name at index {i}: {e}"))?
                .into_owned();
            if raw_name.starts_with('/') || raw_name.contains('\0') || raw_name.contains('\\') {
                return Err(format!("unsafe ZIP entry path '{raw_name}'"));
            }
            if entry.is_dir() || raw_name.ends_with('/') {
                continue;
            }
            let part_name = normalize_part_name(&raw_name)?;
            let mut buf = Vec::new();
            let limit = MAX_SINGLE_PART_BYTES.saturating_add(1);
            entry
                .take(limit)
                .read_to_end(&mut buf)
                .map_err(|e| format!("failed reading ZIP entry '{part_name}': {e}"))?;
            if buf.len() as u64 > MAX_SINGLE_PART_BYTES {
                return Err(format!(
                    "ZIP entry '{part_name}' exceeds uncompressed size limit"
                ));
            }
            total_bytes = total_bytes.saturating_add(buf.len() as u64);
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err("archive exceeds total uncompressed size limit".to_owned());
            }
            parts.insert(part_name, buf);
        }
        Ok(Self { parts })
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let file = File::create(path).map_err(|e| format!("failed to create output file: {e}"))?;
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, bytes) in &self.parts {
            writer
                .start_file(name, opts)
                .map_err(|e| format!("failed creating ZIP entry '{name}': {e}"))?;
            writer
                .write_all(bytes)
                .map_err(|e| format!("failed writing ZIP entry '{name}': {e}"))?;
        }
        writer
            .finish()
            .map_err(|e| format!("failed finalizing ZIP archive: {e}"))?;
        Ok(())
    }

    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, bytes) in &self.parts {
                writer.start_file(name, opts).map_err(|e| e.to_string())?;
                writer.write_all(bytes).map_err(|e| e.to_string())?;
            }
            writer.finish().map_err(|e| e.to_string())?;
        }
        Ok(cursor.into_inner())
    }

    pub fn read_xml(&self, part: &str) -> Result<Option<XmlDoc>, String> {
        let key = part.trim_start_matches('/');
        let Some(bytes) = self.parts.get(key) else {
            return Ok(None);
        };
        XmlDoc::parse(bytes).map(Some)
    }

    pub fn write_xml(&mut self, part: &str, doc: &XmlDoc) -> Result<(), String> {
        let key = normalize_part_name(part)?;
        let bytes = doc.to_bytes()?;
        self.parts.insert(key, bytes);
        Ok(())
    }

    pub fn relationships(&self, owner_part: &str) -> Result<Vec<Relationship>, String> {
        let rels_part = rels_path_for(owner_part);
        let Some(doc) = self.read_xml(&rels_part)? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for el in doc.root.children_els("Relationship") {
            let id = el.attr("Id").unwrap_or("").to_owned();
            let rel_type = el.attr("Type").unwrap_or("").to_owned();
            let target = el.attr("Target").unwrap_or("").to_owned();
            let external = el
                .attr("TargetMode")
                .is_some_and(|m| m.eq_ignore_ascii_case("External"));
            out.push(Relationship {
                id,
                rel_type,
                target,
                external,
            });
        }
        Ok(out)
    }

    pub fn write_relationships(
        &mut self,
        owner_part: &str,
        rels: &[Relationship],
    ) -> Result<(), String> {
        let rels_part = rels_path_for(owner_part);
        if rels.is_empty() && !owner_part.is_empty() {
            self.parts.remove(&rels_part);
            return Ok(());
        }
        let mut root = XmlElement::new("Relationships").with_attr(
            "xmlns",
            "http://schemas.openxmlformats.org/package/2006/relationships",
        );
        for rel in rels {
            let mut el = XmlElement::new("Relationship")
                .with_attr("Id", &rel.id)
                .with_attr("Type", &rel.rel_type)
                .with_attr("Target", &rel.target);
            if rel.external {
                el.set_attr("TargetMode", "External");
            }
            root.push_el(el);
        }
        self.write_xml(&rels_part, &XmlDoc { decl: None, root })
    }

    pub fn add_relationship(
        &mut self,
        owner_part: &str,
        rel_type: &str,
        target: &str,
    ) -> Result<String, String> {
        let mut rels = self.relationships(owner_part)?;
        let existing_ids: BTreeSet<String> = rels.iter().map(|r| r.id.clone()).collect();
        let mut n = 1usize;
        let id = loop {
            let candidate = format!("rId{n}");
            if !existing_ids.contains(&candidate) {
                break candidate;
            }
            n += 1;
        };
        rels.push(Relationship {
            id: id.clone(),
            rel_type: rel_type.to_owned(),
            target: target.to_owned(),
            external: false,
        });
        self.write_relationships(owner_part, &rels)?;
        Ok(id)
    }

    pub fn remove_relationships_matching<F>(
        &mut self,
        owner_part: &str,
        mut pred: F,
    ) -> Result<Vec<Relationship>, String>
    where
        F: FnMut(&Relationship) -> bool,
    {
        let rels = self.relationships(owner_part)?;
        let mut kept = Vec::new();
        let mut removed = Vec::new();
        for r in rels {
            if pred(&r) {
                removed.push(r);
            } else {
                kept.push(r);
            }
        }
        if !removed.is_empty() {
            self.write_relationships(owner_part, &kept)?;
        }
        Ok(removed)
    }

    pub fn main_document_part(&self) -> Result<Option<String>, String> {
        let rels = self.relationships("")?;
        for rel in rels {
            if !rel.external
                && (rel.rel_type == crate::openxml::REL_OFFICE_DOC
                    || rel.rel_type == crate::openxml::REL_OFFICE_DOC_STRICT)
            {
                if let Some(resolved) = resolve_rel_target("", &rel.target) {
                    return Ok(Some(resolved));
                }
            }
        }
        Ok(None)
    }

    pub fn ensure_default_content_type(
        &mut self,
        ext: &str,
        content_type: &str,
    ) -> Result<(), String> {
        let mut doc = self
            .read_xml("[Content_Types].xml")?
            .ok_or_else(|| "missing [Content_Types].xml".to_owned())?;
        let exists = doc.root.children_els("Default").any(|el| {
            el.attr("Extension")
                .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        });
        if !exists {
            doc.root.insert_before_any(
                XmlElement::new("Default")
                    .with_attr("Extension", ext)
                    .with_attr("ContentType", content_type),
                &["Override"],
            );
            self.write_xml("[Content_Types].xml", &doc)?;
        }
        Ok(())
    }

    pub fn set_override_content_type(
        &mut self,
        part: &str,
        content_type: &str,
    ) -> Result<(), String> {
        let part_slash = format!("/{}", part.trim_start_matches('/'));
        let mut doc = self
            .read_xml("[Content_Types].xml")?
            .ok_or_else(|| "missing [Content_Types].xml".to_owned())?;
        if let Some(existing) = doc
            .root
            .children
            .iter_mut()
            .filter_map(|c| match c {
                XmlNode::Element(e) if e.local() == "Override" => Some(e),
                _ => None,
            })
            .find(|el| {
                el.attr("PartName")
                    .is_some_and(|p| p.eq_ignore_ascii_case(&part_slash))
            })
        {
            existing.set_attr("ContentType", content_type);
        } else {
            doc.root.push_el(
                XmlElement::new("Override")
                    .with_attr("PartName", part_slash)
                    .with_attr("ContentType", content_type),
            );
        }
        self.write_xml("[Content_Types].xml", &doc)
    }

    pub fn remove_override_content_type(&mut self, part: &str) -> Result<(), String> {
        let part_slash = format!("/{}", part.trim_start_matches('/'));
        let Some(mut doc) = self.read_xml("[Content_Types].xml")? else {
            return Ok(());
        };
        let before = doc.root.children.len();
        doc.root.children.retain(|c| {
            !matches!(
                c,
                XmlNode::Element(e)
                    if e.local() == "Override"
                        && e.attr("PartName")
                            .is_some_and(|p| p.eq_ignore_ascii_case(&part_slash))
            )
        });
        if doc.root.children.len() != before {
            self.write_xml("[Content_Types].xml", &doc)?;
        }
        Ok(())
    }

    pub fn delete_part_and_rels(&mut self, part: &str) -> Result<(), String> {
        let key = part.trim_start_matches('/').to_owned();
        self.parts.remove(&key);
        self.parts.remove(&rels_path_for(&key));
        self.remove_override_content_type(&key)?;
        Ok(())
    }

    pub fn collect_external_links(&self) -> Vec<String> {
        let mut links = BTreeSet::new();
        for (name, bytes) in &self.parts {
            if !name.ends_with(".rels") {
                continue;
            }
            if let Ok(doc) = XmlDoc::parse(bytes) {
                for el in doc.root.children_els("Relationship") {
                    if el
                        .attr("TargetMode")
                        .is_some_and(|m| m.eq_ignore_ascii_case("External"))
                    {
                        if let Some(target) = el.attr("Target") {
                            let t = target.trim();
                            if !t.is_empty() {
                                links.insert(t.to_owned());
                            }
                        }
                    }
                }
            }
        }
        links.into_iter().collect()
    }

    pub fn has_vba_project(&self) -> bool {
        if self.parts.keys().any(|k| {
            let low = k.to_ascii_lowercase();
            low.ends_with("vbaproject.bin")
        }) {
            return true;
        }
        for (name, bytes) in &self.parts {
            if !name.ends_with(".rels") {
                continue;
            }
            if let Ok(doc) = XmlDoc::parse(bytes) {
                if doc.root.children_els("Relationship").any(|el| {
                    el.attr("Type")
                        .is_some_and(|t| t == crate::openxml::REL_VBA_PROJECT)
                }) {
                    return true;
                }
            }
        }
        false
    }
}

pub fn relative_target_between(owner_part: &str, target_part: &str) -> String {
    let owner_dir = owner_part
        .trim_start_matches('/')
        .rsplit_once('/')
        .map(|(d, _)| d)
        .unwrap_or("");
    let o_parts: Vec<&str> = owner_dir.split('/').filter(|s| !s.is_empty()).collect();
    let t_parts: Vec<&str> = target_part
        .trim_start_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let mut common = 0usize;
    while common < o_parts.len() && common < t_parts.len() && o_parts[common] == t_parts[common] {
        common += 1;
    }
    let mut out = vec![".."; o_parts.len() - common];
    out.extend_from_slice(&t_parts[common..]);
    out.join("/")
}
