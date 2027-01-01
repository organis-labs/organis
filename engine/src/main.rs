use organis_discovery::{Error, Preview, Root};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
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

struct Session {
    root: Root,
    previous: Option<Preview>,
}

impl Session {
    fn request(
        &mut self,
        input: &Path,
        cancel: &AtomicBool,
        wait: Option<Duration>,
    ) -> Result<(Value, Option<Preview>), Error> {
        let Some(wait) = wait else {
            return self
                .root
                .discover(input, cancel)
                .map(|preview| (json!(preview), None));
        };
        let deadline = Instant::now() + wait;
        loop {
            let update = self.root.refresh(input, cancel)?;
            let changed = self.previous.as_ref() != Some(&update.preview);
            let left = deadline.saturating_duration_since(Instant::now());
            if changed || left.is_zero() {
                let result =
                    json!({"preview":update.preview,"stats":update.stats,"changed":changed});
                return Ok((result, Some(update.preview)));
            }
            thread::sleep(left.min(Duration::from_millis(200)));
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
        }
    }
}

fn main() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let input = args.next();
    let locale = args.next().unwrap_or_else(|| "en-US".into());
    let root = input
        .filter(|_| args.next().is_none())
        .zip(locale.to_str())
        .and_then(|(path, locale)| Root::allow_with_locale(Path::new(&path), locale).ok())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected one accessible absolute directory and an optional BCP 47 locale",
            )
        })?;
    let session = Arc::new(Mutex::new(Session {
        root,
        previous: None,
    }));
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
        let wait = match msg["method"].as_str() {
            Some("discoverProjects") => None,
            Some("refreshProjects") => {
                let millis = params.get("waitMs").map_or(Some(0), Value::as_u64);
                let Some(ms @ 0..=30000) = millis else {
                    error(id, -32602, "INVALID_ARGUMENT");
                    continue;
                };
                Some(Duration::from_millis(ms))
            }
            _ => {
                error(id, -32601, "Method not found");
                continue;
            }
        };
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
        let (id, input, session, active) = (
            id.clone(),
            input.to_owned(),
            session.clone(),
            active.clone(),
        );
        worker = Some(thread::spawn(move || {
            let mut session = session.lock().unwrap();
            let result = session.request(Path::new(&input), &flag, wait);
            let mut slot = active.lock().unwrap();
            *slot = None;
            match result {
                _ if flag.load(Ordering::Relaxed) => error(&id, -32800, "Request cancelled"),
                Err(Error::Cancelled) => error(&id, -32800, "Request cancelled"),
                Err(Error::InvalidArgument) => error(&id, -32602, "INVALID_ARGUMENT"),
                Ok((data, preview)) => {
                    // Commit the baseline only after winning the cancellation race.
                    if preview.is_some() {
                        session.previous = preview
                    }
                    println!(r#"{{"jsonrpc":"2.0","id":{id},"result":{data}}}"#);
                }
            }
        }));
    }
    if let Some(worker) = worker {
        worker.join().unwrap()
    }
    Ok(())
}
