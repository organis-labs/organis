use organis_discovery::{Error, Root};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead, Read},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};

fn error(id: &Value, code: i32, message: &str) {
    println!(
        "{}",
        json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
    );
}

fn main() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let root = args
        .next()
        .filter(|_| args.next().is_none())
        .and_then(|path| Root::allow(Path::new(&path)).ok())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected one accessible absolute directory",
            )
        })?;
    let root = Arc::new(root);
    let active = Arc::new(Mutex::new(None::<(Value, Arc<AtomicBool>)>));
    let mut worker = None;
    let mut stdin = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        if stdin.by_ref().take(65537).read_until(b'\n', &mut line)? == 0 {
            break;
        }
        if line.len() > 65536 {
            while !line.ends_with(b"\n") {
                line.clear();
                if stdin.by_ref().take(65537).read_until(b'\n', &mut line)? == 0 {
                    break;
                }
            }
            error(&Value::Null, -32600, "Request too large");
            continue;
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&line) else {
            error(&Value::Null, -32700, "Parse error");
            continue;
        };
        let id = &msg["id"];
        if msg["jsonrpc"] != "2.0"
            || !msg["method"].is_string()
            || !(id.is_null() || id.is_string() || id.is_i64())
        {
            error(&Value::Null, -32600, "Invalid Request");
            continue;
        }
        let params = &msg["params"];
        if msg.get("id").is_none() {
            if msg["method"] == "$/cancelRequest" {
                if let Some((current, flag)) = &*active.lock().unwrap() {
                    if params.get("id") == Some(current) {
                        flag.store(true, Ordering::Relaxed)
                    }
                }
            }
            continue;
        }
        if msg["method"] != "discoverProjects" {
            error(id, -32601, "Method not found");
            continue;
        }
        let Some(input) = params["input"].as_str() else {
            error(id, -32602, "INVALID_ARGUMENT");
            continue;
        };
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut slot = active.lock().unwrap();
            if slot.is_some() {
                error(id, -32000, "Busy");
                continue;
            }
            *slot = Some((id.clone(), flag.clone()));
        }
        let (id, input, root, active) =
            (id.clone(), input.to_owned(), root.clone(), active.clone());
        worker = Some(thread::spawn(move || {
            let result = root.discover(Path::new(&input), &flag);
            let mut slot = active.lock().unwrap();
            *slot = None;
            match result {
                _ if flag.load(Ordering::Relaxed) => error(&id, -32800, "Request cancelled"),
                Err(Error::Cancelled) => error(&id, -32800, "Request cancelled"),
                Err(Error::InvalidArgument) => error(&id, -32602, "INVALID_ARGUMENT"),
                Ok(data) => println!("{}", json!({"jsonrpc":"2.0","id":id,"result":data})),
            }
        }));
    }
    if let Some(worker) = worker {
        worker.join().unwrap()
    }
    Ok(())
}
