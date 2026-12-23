use super::provider::*;
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TencentSmsWebhookVerifyError;

impl std::fmt::Display for TencentSmsWebhookVerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Invalid SMS hook signature")
    }
}

impl std::error::Error for TencentSmsWebhookVerifyError {}

pub(super) fn decode_signing_keys(
    configured_secrets: &str,
) -> Result<Vec<Vec<u8>>, TencentSmsWebhookVerifyError> {
    let secrets: Vec<&str> = configured_secrets
        .split('|')
        .filter(|s| !s.is_empty())
        .collect();
    if secrets.is_empty() {
        return Err(TencentSmsWebhookVerifyError);
    }
    let mut keys = Vec::with_capacity(secrets.len());
    for secret in secrets {
        let Some(encoded) = secret.strip_prefix("v1,whsec_") else {
            return Err(TencentSmsWebhookVerifyError);
        };
        if encoded.len() < 32
            || encoded.len() > 88
            || encoded.len() % 4 != 0
            || !encoded
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
        {
            return Err(TencentSmsWebhookVerifyError);
        }
        let key = BASE64_STANDARD
            .decode(encoded)
            .map_err(|_| TencentSmsWebhookVerifyError)?;
        if key.len() < 24 || key.len() > 64 || BASE64_STANDARD.encode(&key) != encoded {
            return Err(TencentSmsWebhookVerifyError);
        }
        keys.push(key);
    }
    Ok(keys)
}

pub fn verify_standard_webhook(
    headers: &HeaderMap,
    raw_body: &[u8],
    configured_secrets: &str,
    now: i64,
) -> Result<(), TencentSmsWebhookVerifyError> {
    let header_str =
        |name: &str| -> Option<&str> { headers.get(name).and_then(|v| v.to_str().ok()) };
    let webhook_id = header_str("webhook-id").unwrap_or("");
    let timestamp_raw = header_str("webhook-timestamp").unwrap_or("");
    let signature = header_str("webhook-signature").unwrap_or("");
    if !WEBHOOK_ID_PATTERN.is_match(webhook_id) || timestamp_raw.is_empty() || signature.is_empty()
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    if !timestamp_raw
        .bytes()
        .enumerate()
        .all(|(i, b)| b.is_ascii_digit() || (i == 0 && (b == b'+' || b == b'-')))
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    let timestamp: i64 = timestamp_raw
        .parse()
        .map_err(|_| TencentSmsWebhookVerifyError)?;
    if now - timestamp > MAX_TIMESTAMP_SKEW_SECONDS || timestamp > now + MAX_TIMESTAMP_SKEW_SECONDS
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    let candidates: Vec<&[u8]> = signature
        .split(' ')
        .flat_map(|versioned| {
            let parts: Vec<&str> = versioned.split(',').collect();
            if parts.len() >= 2 && parts[0] == "v1" {
                vec![parts[1].as_bytes()]
            } else {
                Vec::new()
            }
        })
        .collect();
    if candidates.is_empty() {
        return Err(TencentSmsWebhookVerifyError);
    }
    let mut content = format!("{webhook_id}.{timestamp}.").into_bytes();
    content.extend_from_slice(raw_body);
    let keys = decode_signing_keys(configured_secrets)?;
    let mut matched = false;
    for key in &keys {
        let expected = BASE64_STANDARD.encode(hmac_sha256_bytes(key, &content));
        for candidate in &candidates {
            if candidate.len() == expected.len() && bool::from(candidate.ct_eq(expected.as_bytes()))
            {
                matched = true;
            }
        }
    }
    if matched {
        Ok(())
    } else {
        Err(TencentSmsWebhookVerifyError)
    }
}
