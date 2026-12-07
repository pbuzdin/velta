use deltachat_jsonrpc::api::{CommandApi, write_qt_bindings, write_ts_bindings};
use deltachat_jsonrpc::yerpc::RpcServer;
use std::{fs, path::Path};

fn main() {
    let typescript = Path::new("typescript/generated");
    fs::create_dir_all(typescript).expect("create TypeScript generated directory");
    write_ts_bindings(typescript);
    // Velta patch (#91): keep OpenRPC next to generated bindings.
    fs::write(
        typescript.join("openrpc.json"),
        CommandApi::openrpc_specification().expect("generate OpenRPC specification"),
    )
    .expect("write OpenRPC specification");
    let qt = Path::new("qt/generated");
    fs::create_dir_all(qt).expect("create Qt generated directory");
    write_qt_bindings(qt, "deltachat");
}
