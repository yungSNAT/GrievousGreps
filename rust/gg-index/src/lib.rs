#![forbid(unsafe_code)]
//! Native Rust indexing engine for GrievousGreps, ported stage by stage from `src/graph`.
//! Each stage matches the TypeScript output byte for byte before it is wired in.

pub mod deploy;
pub mod deploy_glob;
pub mod extract_cache;
pub mod fingerprint;
pub mod json;
pub mod program;
pub mod safe_write;
pub mod source_files;
mod source_safety;
pub mod sources;
pub mod wiring;
