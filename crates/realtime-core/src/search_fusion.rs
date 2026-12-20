//! Weighted Reciprocal Rank Fusion (RRF) for hybrid lexical + vector search.
//!
//! Offloads CPU-bound multi-list fusion and deterministic tie-breaking from
//! `management-api/src/services/hybrid-search.service.ts` into the embeddable
//! `realtime-core` crate (`rlib` + `cdylib`).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RankedHit {
    pub doc_id: String,
    pub score: f64,
    /// Explicit 1-indexed rank from the retrieval leg. Defaults to list order.
    #[serde(default)]
    pub rank: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FusedHit {
    pub doc_id: String,
    pub rrf_score: f64,
    pub lexical_rank: Option<usize>,
    pub vector_rank: Option<usize>,
}

/// Fuses lexical (FTS/BM25) and vector (pgvector) ranked lists using weighted RRF:
/// `score(d) = w_lex / (k + rank_lex) + w_vec / (k + rank_vec)` (1-indexed ranks).
pub fn reciprocal_rank_fusion(
    lexical_hits: &[RankedHit],
    vector_hits: &[RankedHit],
    rrf_k: f64,
    lexical_weight: f64,
    vector_weight: f64,
    limit: usize,
) -> Vec<FusedHit> {
    if limit == 0 {
        return Vec::new();
    }
    let k = if rrf_k.is_finite() {
        rrf_k.max(1.0)
    } else {
        60.0
    };
    let w_lex = if lexical_weight.is_finite() && lexical_weight >= 0.0 {
        lexical_weight
    } else {
        1.0
    };
    let w_vec = if vector_weight.is_finite() && vector_weight >= 0.0 {
        vector_weight
    } else {
        1.0
    };

    let mut ordered: Vec<FusedHit> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();

    for (idx, hit) in vector_hits.iter().enumerate() {
        let rank = hit.rank.unwrap_or(idx + 1).max(1);
        let contrib = w_vec / (k + rank as f64);
        let pos = *index.entry(hit.doc_id.clone()).or_insert_with(|| {
            ordered.push(FusedHit {
                doc_id: hit.doc_id.clone(),
                rrf_score: 0.0,
                lexical_rank: None,
                vector_rank: None,
            });
            ordered.len() - 1
        });
        let entry = &mut ordered[pos];
        if entry.vector_rank.is_none() {
            entry.vector_rank = Some(rank);
            entry.rrf_score += contrib;
        }
    }

    for (idx, hit) in lexical_hits.iter().enumerate() {
        let rank = hit.rank.unwrap_or(idx + 1).max(1);
        let contrib = w_lex / (k + rank as f64);
        let pos = *index.entry(hit.doc_id.clone()).or_insert_with(|| {
            ordered.push(FusedHit {
                doc_id: hit.doc_id.clone(),
                rrf_score: 0.0,
                lexical_rank: None,
                vector_rank: None,
            });
            ordered.len() - 1
        });
        let entry = &mut ordered[pos];
        if entry.lexical_rank.is_none() {
            entry.lexical_rank = Some(rank);
            entry.rrf_score += contrib;
        }
    }

    let mut fused = ordered;
    fused.sort_by(|a, b| b.rrf_score.total_cmp(&a.rrf_score));
    fused.truncate(limit);
    fused
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rrf_promotes_docs_present_in_both_legs_and_respects_weights() {
        let lex = vec![
            RankedHit {
                doc_id: "d1".to_owned(),
                score: 12.0,
                rank: None,
            },
            RankedHit {
                doc_id: "d2".to_owned(),
                score: 10.0,
                rank: None,
            },
        ];
        let vec = vec![
            RankedHit {
                doc_id: "d2".to_owned(),
                score: 0.91,
                rank: None,
            },
            RankedHit {
                doc_id: "d3".to_owned(),
                score: 0.88,
                rank: None,
            },
        ];
        let out = reciprocal_rank_fusion(&lex, &vec, 60.0, 1.0, 1.0, 10);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].doc_id, "d2");
        assert_eq!(out[0].lexical_rank, Some(2));
        assert_eq!(out[0].vector_rank, Some(1));
        assert_eq!(out[1].doc_id, "d1");
        assert_eq!(out[2].doc_id, "d3");
    }
}
