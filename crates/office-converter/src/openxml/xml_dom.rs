//! Safe in-memory XML DOM built on `quick-xml` for lossless OOXML round-tripping.

use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use quick_xml::{Reader, Writer};
use std::io::Cursor;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XmlAttr {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XmlNode {
    Element(XmlElement),
    Text(String),
    CData(String),
    Comment(String),
    Pi(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XmlElement {
    pub name: String,
    pub attrs: Vec<XmlAttr>,
    pub children: Vec<XmlNode>,
}

#[derive(Debug, Clone)]
pub struct XmlDoc {
    pub decl: Option<XmlDecl>,
    pub root: XmlElement,
}

#[derive(Debug, Clone)]
pub struct XmlDecl {
    pub version: String,
    pub encoding: Option<String>,
    pub standalone: Option<String>,
}

pub fn local_name(qname: &str) -> &str {
    qname.rsplit_once(':').map(|(_, l)| l).unwrap_or(qname)
}

impl XmlElement {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            attrs: Vec::new(),
            children: Vec::new(),
        }
    }

    pub fn local(&self) -> &str {
        local_name(&self.name)
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|a| a.name == name)
            .map(|a| a.value.as_str())
    }

    pub fn attr_local(&self, local: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|a| local_name(&a.name) == local)
            .map(|a| a.value.as_str())
    }

    pub fn set_attr(&mut self, name: impl Into<String>, value: impl Into<String>) {
        let name = name.into();
        let value = value.into();
        if let Some(existing) = self.attrs.iter_mut().find(|a| a.name == name) {
            existing.value = value;
        } else {
            self.attrs.push(XmlAttr { name, value });
        }
    }

    pub fn remove_attr(&mut self, name: &str) {
        self.attrs.retain(|a| a.name != name);
    }

    pub fn text_content(&self) -> String {
        let mut out = String::new();
        for child in &self.children {
            match child {
                XmlNode::Text(t) | XmlNode::CData(t) => out.push_str(t),
                XmlNode::Element(e) => out.push_str(&e.text_content()),
                XmlNode::Comment(_) | XmlNode::Pi(_) => {}
            }
        }
        out
    }

    pub fn set_text(&mut self, text: impl Into<String>) {
        self.children.clear();
        let s = text.into();
        if !s.is_empty() {
            self.children.push(XmlNode::Text(s));
        }
    }

    pub fn set_text_with_space(&mut self, text: impl Into<String>) {
        let s = text.into();
        let needs_preserve = !s.is_empty()
            && (s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace));
        if needs_preserve {
            self.set_attr("xml:space", "preserve");
        } else {
            self.remove_attr("xml:space");
        }
        self.set_text(s);
    }

    pub fn child_el(&self, local: &str) -> Option<&XmlElement> {
        self.children.iter().find_map(|c| match c {
            XmlNode::Element(e) if e.local() == local => Some(e),
            _ => None,
        })
    }

    pub fn child_el_mut(&mut self, local: &str) -> Option<&mut XmlElement> {
        self.children.iter_mut().find_map(|c| match c {
            XmlNode::Element(e) if e.local() == local => Some(e),
            _ => None,
        })
    }

    pub fn children_els<'a>(&'a self, local: &'a str) -> impl Iterator<Item = &'a XmlElement> + 'a {
        self.children.iter().filter_map(move |c| match c {
            XmlNode::Element(e) if e.local() == local => Some(e),
            _ => None,
        })
    }

    pub fn children_els_mut<'a>(
        &'a mut self,
        local: &'a str,
    ) -> impl Iterator<Item = &'a mut XmlElement> + 'a {
        self.children.iter_mut().filter_map(move |c| match c {
            XmlNode::Element(e) if e.local() == local => Some(e),
            _ => None,
        })
    }

    pub fn ensure_child_mut(&mut self, qname: &str, local: &str) -> &mut XmlElement {
        let pos = self
            .children
            .iter()
            .position(|c| matches!(c, XmlNode::Element(e) if e.local() == local));
        let idx = match pos {
            Some(i) => i,
            None => {
                self.children.push(XmlNode::Element(XmlElement::new(qname)));
                self.children.len() - 1
            }
        };
        match &mut self.children[idx] {
            XmlNode::Element(e) => e,
            _ => unreachable!(),
        }
    }

    pub fn insert_before_any(&mut self, el: XmlElement, before_locals: &[&str]) {
        let pos = self
            .children
            .iter()
            .position(|c| matches!(c, XmlNode::Element(e) if before_locals.contains(&e.local())));
        match pos {
            Some(idx) => self.children.insert(idx, XmlNode::Element(el)),
            None => self.children.push(XmlNode::Element(el)),
        }
    }

    pub fn push_el(&mut self, el: XmlElement) {
        self.children.push(XmlNode::Element(el));
    }

    pub fn collect_descendants<'a>(&'a self, local: &str, out: &mut Vec<&'a XmlElement>) {
        for child in &self.children {
            if let XmlNode::Element(el) = child {
                if el.local() == local {
                    out.push(el);
                }
                el.collect_descendants(local, out);
            }
        }
    }

    pub fn collect_descendants_mut<'a>(
        &'a mut self,
        local: &str,
        out: &mut Vec<&'a mut XmlElement>,
    ) {
        for child in &mut self.children {
            if let XmlNode::Element(el) = child {
                if el.local() == local {
                    out.push(el);
                } else {
                    el.collect_descendants_mut(local, out);
                }
            }
        }
    }

    pub fn collect_all_descendants_mut<'a>(
        &'a mut self,
        local: &str,
        out: &mut Vec<&'a mut XmlElement>,
    ) {
        for child in &mut self.children {
            if let XmlNode::Element(el) = child {
                if el.local() == local {
                    // Caller cannot hold overlapping borrows, so only collect top-level match
                    out.push(el);
                } else {
                    el.collect_all_descendants_mut(local, out);
                }
            }
        }
    }

    pub fn collect_text_by_tag(&self, local: &str) -> String {
        let mut out = String::new();
        self.append_text_by_tag(local, &mut out);
        out
    }

    fn append_text_by_tag(&self, local: &str, out: &mut String) {
        for child in &self.children {
            if let XmlNode::Element(el) = child {
                if el.local() == local {
                    out.push_str(&el.text_content());
                } else {
                    el.append_text_by_tag(local, out);
                }
            }
        }
    }

    pub fn with_attr(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.set_attr(name, value);
        self
    }

    pub fn with_child(mut self, child: XmlElement) -> Self {
        self.children.push(XmlNode::Element(child));
        self
    }

    pub fn with_text(mut self, text: impl Into<String>) -> Self {
        self.set_text(text);
        self
    }
}

impl XmlDoc {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let text = std::str::from_utf8(bytes).map_err(|e| format!("invalid UTF-8 XML: {e}"))?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut reader = Reader::from_str(text);
        reader.config_mut().trim_text(false);
        reader.config_mut().check_end_names = true;

        let mut decl: Option<XmlDecl> = None;
        let mut stack: Vec<XmlElement> = Vec::new();
        let mut root: Option<XmlElement> = None;

        loop {
            match reader.read_event() {
                Ok(Event::Decl(d)) => {
                    let version = d
                        .version()
                        .ok()
                        .map(|v| v.into_owned())
                        .unwrap_or_else(|| "1.0".to_owned());
                    let encoding = d.encoding().and_then(|r| r.ok()).map(|v| v.into_owned());
                    let standalone = d.standalone().and_then(|r| r.ok()).map(|v| v.into_owned());
                    decl = Some(XmlDecl {
                        version,
                        encoding,
                        standalone,
                    });
                }
                Ok(Event::Start(e)) => {
                    let el = build_element(&e)?;
                    stack.push(el);
                }
                Ok(Event::Empty(e)) => {
                    let el = build_element(&e)?;
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(XmlNode::Element(el));
                    } else if root.is_none() {
                        root = Some(el);
                    } else {
                        return Err("multiple root elements in XML".to_owned());
                    }
                }
                Ok(Event::End(e)) => {
                    let end_qname = e.name();
                    let end_name = end_qname.as_ref();
                    let el = stack
                        .pop()
                        .ok_or_else(|| format!("unexpected closing tag </{end_name}>"))?;
                    if el.name != end_name {
                        return Err(format!(
                            "mismatched XML closing tag: expected </{}>, got </{end_name}>",
                            el.name
                        ));
                    }
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(XmlNode::Element(el));
                    } else if root.is_none() {
                        root = Some(el);
                    } else {
                        return Err("multiple root elements in XML".to_owned());
                    }
                }
                Ok(Event::Text(t)) => {
                    let unescaped = quick_xml::escape::unescape(t.as_ref())
                        .map_err(|e| format!("XML entity unescape error: {e}"))?;
                    if let Some(parent) = stack.last_mut() {
                        if let Some(XmlNode::Text(prev)) = parent.children.last_mut() {
                            prev.push_str(&unescaped);
                        } else {
                            parent.children.push(XmlNode::Text(unescaped.into_owned()));
                        }
                    }
                }
                Ok(Event::GeneralRef(r)) => {
                    let entity_src = format!("&{};", r.as_ref());
                    let resolved = quick_xml::escape::unescape(&entity_src)
                        .map_err(|e| format!("XML entity error: {e}"))?;
                    if let Some(parent) = stack.last_mut() {
                        if let Some(XmlNode::Text(prev)) = parent.children.last_mut() {
                            prev.push_str(&resolved);
                        } else {
                            parent.children.push(XmlNode::Text(resolved.into_owned()));
                        }
                    }
                }
                Ok(Event::CData(c)) => {
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(XmlNode::CData(c.as_ref().to_owned()));
                    }
                }
                Ok(Event::Comment(c)) => {
                    if let Some(parent) = stack.last_mut() {
                        parent
                            .children
                            .push(XmlNode::Comment(c.as_ref().to_owned()));
                    }
                }
                Ok(Event::PI(pi)) => {
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(XmlNode::Pi(pi.as_ref().to_owned()));
                    }
                }
                Ok(Event::DocType(_)) => {}
                Ok(Event::Eof) => break,
                Err(e) => return Err(format!("XML parse error: {e}")),
            }
        }
        if !stack.is_empty() {
            return Err("unclosed XML element".to_owned());
        }
        let root = root.ok_or_else(|| "empty XML document".to_owned())?;
        Ok(Self { decl, root })
    }

    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        let mut writer = Writer::new(Cursor::new(Vec::new()));
        let decl = self.decl.as_ref();
        let bd = BytesDecl::new(
            decl.map(|d| d.version.as_str()).unwrap_or("1.0"),
            Some(decl.and_then(|d| d.encoding.as_deref()).unwrap_or("UTF-8")),
            decl.and_then(|d| d.standalone.as_deref()),
        );
        writer
            .write_event(Event::Decl(bd))
            .map_err(|e| e.to_string())?;
        write_element(&mut writer, &self.root)?;
        Ok(writer.into_inner().into_inner())
    }
}

fn build_element(start: &BytesStart<'_>) -> Result<XmlElement, String> {
    let name = start.name().as_ref().to_owned();
    let mut attrs = Vec::new();
    for attr_res in start.attributes() {
        let attr = attr_res.map_err(|e| format!("XML attribute error: {e}"))?;
        let key = attr.key.as_ref().to_owned();
        let val = attr
            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
            .map_err(|e| format!("XML attribute value error: {e}"))?
            .into_owned();
        attrs.push(XmlAttr {
            name: key,
            value: val,
        });
    }
    Ok(XmlElement {
        name,
        attrs,
        children: Vec::new(),
    })
}

fn write_element(writer: &mut Writer<Cursor<Vec<u8>>>, el: &XmlElement) -> Result<(), String> {
    let mut start = BytesStart::new(&el.name);
    for attr in &el.attrs {
        start.push_attribute((attr.name.as_str(), attr.value.as_str()));
    }
    if el.children.is_empty() {
        writer
            .write_event(Event::Empty(start))
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    writer
        .write_event(Event::Start(start))
        .map_err(|e| e.to_string())?;
    for child in &el.children {
        match child {
            XmlNode::Element(c) => write_element(writer, c)?,
            XmlNode::Text(t) => writer
                .write_event(Event::Text(BytesText::new(t)))
                .map_err(|e| e.to_string())?,
            XmlNode::CData(c) => writer
                .write_event(Event::CData(quick_xml::events::BytesCData::new(c)))
                .map_err(|e| e.to_string())?,
            XmlNode::Comment(c) => writer
                .write_event(Event::Comment(BytesText::new(c)))
                .map_err(|e| e.to_string())?,
            XmlNode::Pi(p) => writer
                .write_event(Event::PI(quick_xml::events::BytesPI::new(p)))
                .map_err(|e| e.to_string())?,
        }
    }
    writer
        .write_event(Event::End(BytesEnd::new(&el.name)))
        .map_err(|e| e.to_string())?;
    Ok(())
}
