// The binary allowlist checks the multilingual packages before parsing.
use std::{collections::BTreeSet, fmt::Write, fs, path::Path};

fn digest(hash: &str) -> [u8; 32] {
    assert_eq!(hash.len(), 64);
    std::array::from_fn(|i| u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).unwrap())
}

fn main() {
    const MANIFEST: &str = "models/languages.json";
    println!("cargo::rerun-if-changed={MANIFEST}");
    let manifest: serde_json::Value = serde_json::from_slice(&fs::read(MANIFEST).unwrap()).unwrap();
    let revision = manifest["revision"].as_str().unwrap();
    assert!(revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit()));
    let mut table = "const MODELS: &[Checkpoint] = &[\n".to_string();
    let mut seen = BTreeSet::new();
    for spec in manifest["models"].as_array().unwrap() {
        let raw = digest(spec["sha256"].as_str().unwrap());
        let _compressed = digest(spec["gzipSha256"].as_str().unwrap());
        let size = spec["size"].as_u64().unwrap();
        let _gzip_size = spec["gzipSize"].as_u64().unwrap();
        let name = spec["name"].as_str().unwrap();
        assert!(
            name.ends_with(".tzf")
                && name
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || b".-".contains(&c))
        );
        let codes: Vec<_> = spec["languages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        for code in &codes {
            assert!(
                seen.insert(code.to_lowercase()),
                "Duplicate language {code}"
            );
        }
        writeln!(
            table,
            "Checkpoint {{ name: {name:?}, codes: &{codes:?}, size: {size}, digest: {raw:?} }},"
        )
        .unwrap();
    }
    table.push_str("];\n");
    fs::write(
        Path::new(&std::env::var("OUT_DIR").unwrap()).join("checkpoint.rs"),
        table,
    )
    .unwrap();
}
