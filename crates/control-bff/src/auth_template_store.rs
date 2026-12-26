use serde_json::{json, Value};

pub(crate) const EMAIL_TEMPLATE_SUBJECT_KEYS: &[(&str, &str)] = &[
    ("confirmation", "MAILER_SUBJECTS_CONFIRMATION"),
    ("invite", "MAILER_SUBJECTS_INVITE"),
    ("magic_link", "MAILER_SUBJECTS_MAGIC_LINK"),
    ("recovery", "MAILER_SUBJECTS_RECOVERY"),
    ("email_change", "MAILER_SUBJECTS_EMAIL_CHANGE"),
    ("reauthentication", "MAILER_SUBJECTS_REAUTHENTICATION"),
];

pub(crate) fn default_structured_email_templates() -> Value {
    json!({
        "confirmation": {
            "subject": "Confirm Your Email",
            "content": "<h2>Confirm your signup</h2><p>Follow this link to confirm your email: <a href=\"{{ .ConfirmationURL }}\">Confirm</a></p>"
        },
        "invite": {
            "subject": "You have been invited",
            "content": "<h2>You have been invited</h2><p>Follow this link to accept: <a href=\"{{ .ConfirmationURL }}\">Accept invite</a></p>"
        },
        "magic_link": {
            "subject": "Your Magic Link",
            "content": "<h2>Magic Link</h2><p>Follow this link to sign in: <a href=\"{{ .ConfirmationURL }}\">Log in</a></p>"
        },
        "recovery": {
            "subject": "Reset Your Password",
            "content": "<h2>Reset Password</h2><p>Follow this link to reset your password: <a href=\"{{ .ConfirmationURL }}\">Reset Password</a></p>"
        },
        "email_change": {
            "subject": "Confirm Email Change",
            "content": "<h2>Confirm Email Change</h2><p>Follow this link to confirm your new email: <a href=\"{{ .ConfirmationURL }}\">Confirm</a></p>"
        },
        "reauthentication": {
            "subject": "Confirm Reauthentication",
            "content": "<h2>Confirm Reauthentication</h2><p>Enter the code: {{ .Token }}</p>"
        }
    })
}

pub(crate) fn normalize_stored_templates(
    stored: Option<&Value>,
) -> (Value, serde_json::Map<String, Value>) {
    let mut templates = default_structured_email_templates();
    let mut extra = serde_json::Map::new();
    if let Some(Value::Object(map)) = stored {
        let structured_source = map
            .get("templates")
            .and_then(Value::as_object)
            .unwrap_or(map);
        if let Value::Object(tpl_obj) = &mut templates {
            for (tpl_id, mailer_key) in EMAIL_TEMPLATE_SUBJECT_KEYS {
                if let Some(Value::Object(src_entry)) = structured_source.get(*tpl_id) {
                    if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                        if let Some(subj) = src_entry.get("subject").and_then(Value::as_str) {
                            dst_entry.insert("subject".to_owned(), Value::String(subj.to_owned()));
                        }
                        if let Some(content) = src_entry.get("content").and_then(Value::as_str) {
                            dst_entry
                                .insert("content".to_owned(), Value::String(content.to_owned()));
                        }
                    }
                }
                if let Some(subj) = map.get(*mailer_key).and_then(Value::as_str) {
                    if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                        dst_entry.insert("subject".to_owned(), Value::String(subj.to_owned()));
                    }
                }
            }
        }
        for (k, v) in map {
            let is_structured_key = k == "templates"
                || EMAIL_TEMPLATE_SUBJECT_KEYS
                    .iter()
                    .any(|(tpl_id, mailer_key)| k == tpl_id || k == mailer_key);
            if !is_structured_key {
                extra.insert(k.clone(), v.clone());
            }
        }
    }
    (templates, extra)
}

pub(crate) fn build_templates_envelope(
    templates: &Value,
    extra: &serde_json::Map<String, Value>,
) -> serde_json::Map<String, Value> {
    let mut out = extra.clone();
    out.insert("templates".to_owned(), templates.clone());
    if let Some(tpl_obj) = templates.as_object() {
        for (tpl_id, mailer_key) in EMAIL_TEMPLATE_SUBJECT_KEYS {
            if let Some(subj) = tpl_obj
                .get(*tpl_id)
                .and_then(Value::as_object)
                .and_then(|e| e.get("subject"))
                .and_then(Value::as_str)
            {
                out.insert((*mailer_key).to_owned(), Value::String(subj.to_owned()));
            }
        }
    }
    out
}
