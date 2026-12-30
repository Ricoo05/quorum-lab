fn main() {
    println!("cargo:rerun-if-changed=storage/engine.cpp");
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .file("storage/engine.cpp")
        .compile("quorum_storage");
    println!("cargo:rustc-link-lib=sqlite3");
}
