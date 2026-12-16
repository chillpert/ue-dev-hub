//! Zipping and unzipping, built into the hub so nothing has to be installed for it.
//!
//! Zipping compresses files on several threads at once. Big files that don't get smaller, like
//! a build's .pak and .ucas files that Unreal compressed already, are stored as they are instead
//! of being compressed again, so they cost no more than copying them. Unzipping also runs on
//! several threads.

use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Duration;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, PreparedZipFile, ZipArchive, ZipWriter};

/// Files up to this size are compressed whole in memory, on the worker threads.
const SMALL: u64 = 32 << 20;
/// How much of a big file is tried first, to see whether compressing it is worth it.
const SAMPLE: usize = 4 << 20;
/// Compressing has to save at least this share of the size, or the file is stored as it is.
const WORTH_IT: f64 = 0.97;

fn threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
}

struct Entry {
    /// The name in the zip, with forward slashes.
    name: String,
    path: PathBuf,
    size: u64,
    dir: bool,
    options: SimpleFileOptions,
}

/// The zip's options for a file or folder: its time and, on Linux, its permissions, so games
/// stay executable.
fn options_for(meta: &std::fs::Metadata) -> SimpleFileOptions {
    let mut o = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(meta.len() >= zip::ZIP64_BYTES_THR);
    if let Ok(t) = meta.modified() {
        use chrono::{Datelike, Timelike};
        let t: chrono::DateTime<chrono::Local> = t.into();
        if let Ok(d) = zip::DateTime::from_date_and_time(
            t.year().clamp(1980, 2107) as u16,
            t.month() as u8,
            t.day() as u8,
            t.hour() as u8,
            t.minute() as u8,
            t.second() as u8,
        ) {
            o = o.last_modified_time(d);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        o = o.unix_permissions(meta.permissions().mode());
    }
    o
}

/// Everything in `items` (paths inside `dir`), folders first. Links to folders are skipped, so a
/// loop can't make the zip endless.
fn walk(dir: &Path, items: &[&str]) -> Result<Vec<Entry>, String> {
    let mut out = vec![];
    let mut todo: Vec<(PathBuf, String)> = items
        .iter()
        .map(|i| (dir.join(i), i.replace('\\', "/")))
        .collect();
    while let Some((path, name)) = todo.pop() {
        let link = std::fs::symlink_metadata(&path)
            .map_err(|e| format!("Couldn't read {}: {e}", path.display()))?;
        let meta = if link.file_type().is_symlink() {
            match std::fs::metadata(&path) {
                Ok(m) if m.is_file() => m,
                _ => continue,
            }
        } else {
            link
        };
        if meta.is_dir() {
            out.push(Entry {
                name: format!("{name}/"),
                path: path.clone(),
                size: 0,
                dir: true,
                options: options_for(&meta),
            });
            let children = std::fs::read_dir(&path)
                .map_err(|e| format!("Couldn't read {}: {e}", path.display()))?;
            for c in children {
                let c = c.map_err(|e| format!("Couldn't read {}: {e}", path.display()))?;
                let child = c.file_name().to_string_lossy().to_string();
                todo.push((c.path(), format!("{name}/{child}")));
            }
        } else {
            out.push(Entry {
                name,
                path,
                size: meta.len(),
                dir: false,
                options: options_for(&meta),
            });
        }
    }
    out.sort_by_key(|e| !e.dir);
    Ok(out)
}

/// A file made ready on a worker thread.
enum Ready {
    /// Compressed (or stored) in memory, to be appended as is.
    Done(PreparedZipFile, u64),
    /// Too big for memory: the writer reads it itself, with this method.
    Stream(usize, CompressionMethod),
    Failed(String),
}

fn prepare(i: usize, e: &Entry) -> Ready {
    let fail = |err: &dyn std::fmt::Display| {
        Ready::Failed(format!("Couldn't zip {}: {err}", e.path.display()))
    };
    if e.size <= SMALL {
        let data = match std::fs::read(&e.path) {
            Ok(d) => d,
            Err(err) => return fail(&err),
        };
        let packed = match PreparedZipFile::from_data(&e.name, e.options, &data) {
            Ok(p) => p,
            Err(err) => return fail(&err),
        };
        if (packed.compressed_size() as f64) < data.len() as f64 * WORTH_IT {
            return Ready::Done(packed, e.size);
        }
        let stored = e.options.compression_method(CompressionMethod::Stored);
        return match PreparedZipFile::from_data(&e.name, stored, &data) {
            Ok(p) => Ready::Done(p, e.size),
            Err(err) => fail(&err),
        };
    }
    // A big file: try its start, and store it when that doesn't get smaller.
    let mut sample = vec![0u8; SAMPLE];
    let n = match File::open(&e.path).and_then(|mut f| read_full(&mut f, &mut sample)) {
        Ok(n) => n,
        Err(err) => return fail(&err),
    };
    sample.truncate(n);
    let method = match PreparedZipFile::from_data(&e.name, e.options, &sample) {
        Ok(p) if (p.compressed_size() as f64) < n as f64 * WORTH_IT => CompressionMethod::Deflated,
        Ok(_) => CompressionMethod::Stored,
        Err(err) => return fail(&err),
    };
    Ready::Stream(i, method)
}

/// Reads until `buf` is full or the file ends.
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

/// Zips `items` (paths inside `dir`, files or folders) into `archive`. `progress` gets 0 to 100;
/// `cancelled` stops it with jobs::CANCELLED.
pub fn zip(
    dir: &Path,
    items: &[&str],
    archive: &Path,
    progress: &dyn Fn(f32),
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let entries = walk(dir, items)?;
    let total = entries.iter().map(|e| e.size).sum::<u64>().max(1);
    let file =
        File::create(archive).map_err(|e| format!("Couldn't create {}: {e}", archive.display()))?;
    let mut w = ZipWriter::new(BufWriter::with_capacity(1 << 20, file));
    let zip_err = |e: &dyn std::fmt::Display| format!("Couldn't write {}: {e}", archive.display());

    for d in entries.iter().filter(|e| e.dir) {
        w.add_directory(d.name.trim_end_matches('/'), d.options)
            .map_err(|e| zip_err(&e))?;
    }
    let files: Vec<&Entry> = entries.iter().filter(|e| !e.dir).collect();
    let next = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let n_threads = threads();
    let (tx, rx) = mpsc::sync_channel::<Ready>(n_threads);

    std::thread::scope(|s| {
        for _ in 0..n_threads {
            let tx = tx.clone();
            let (next, stop, files) = (&next, &stop, &files);
            s.spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(e) = files.get(i) else { break };
                    if tx.send(prepare(i, e)).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let mut done = 0u64;
        let result = (|| -> Result<(), String> {
            for r in rx.iter() {
                if cancelled() {
                    return Err(crate::jobs::CANCELLED.into());
                }
                match r {
                    Ready::Done(p, size) => {
                        w.add_prepared_file(p).map_err(|e| zip_err(&e))?;
                        done += size;
                    }
                    Ready::Stream(i, method) => {
                        let e = files[i];
                        w.start_file(e.name.as_str(), e.options.compression_method(method))
                            .map_err(|err| zip_err(&err))?;
                        let mut f = File::open(&e.path)
                            .map_err(|err| format!("Couldn't zip {}: {err}", e.path.display()))?;
                        let mut buf = vec![0u8; 4 << 20];
                        loop {
                            if cancelled() {
                                return Err(crate::jobs::CANCELLED.into());
                            }
                            let n = f.read(&mut buf).map_err(|err| {
                                format!("Couldn't zip {}: {err}", e.path.display())
                            })?;
                            if n == 0 {
                                break;
                            }
                            w.write_all(&buf[..n]).map_err(|err| zip_err(&err))?;
                            done += n as u64;
                            progress(done as f32 * 100.0 / total as f32);
                        }
                    }
                    Ready::Failed(e) => return Err(e),
                }
                progress(done as f32 * 100.0 / total as f32);
            }
            Ok(())
        })();
        // Workers waiting to hand over a file stop once nobody takes it.
        stop.store(true, Ordering::Relaxed);
        drop(rx);
        result
    })?;
    let mut out = w.finish().map_err(|e| zip_err(&e))?;
    out.flush().map_err(|e| zip_err(&e))?;
    Ok(())
}

/// Unpacks `zip` into `dest`. Names that would land outside `dest` are refused. `progress` gets
/// 0 to 100; `cancelled` stops it with jobs::CANCELLED.
pub fn unzip(
    zip: &Path,
    dest: &Path,
    progress: &dyn Fn(f32),
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let damaged = |e: &dyn std::fmt::Display| {
        format!(
            "Couldn't unpack {}: {e}. The zip may be damaged; get it again.",
            zip.display()
        )
    };
    let open = || -> Result<ZipArchive<std::io::BufReader<File>>, String> {
        let f = File::open(zip).map_err(|e| format!("Couldn't open {}: {e}", zip.display()))?;
        ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| damaged(&e))
    };
    let mut first = open()?;
    let count = first.len();
    let mut total = 0u64;
    for i in 0..count {
        let f = first.by_index_raw(i).map_err(|e| damaged(&e))?;
        if f.enclosed_name().is_none() {
            return Err(format!(
                "{} has a file named '{}', which would land outside the folder. It isn't unpacked.",
                zip.display(),
                String::from_utf8_lossy(f.name_raw())
            ));
        }
        total += f.size();
    }
    let total = total.max(1);
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;

    let done = AtomicU64::new(0);
    let finished = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let n_threads = threads().min(count.max(1));
    let error: std::sync::Mutex<Option<String>> = Default::default();

    std::thread::scope(|s| {
        for t in 0..n_threads {
            let (done, finished, stop, error) = (&done, &finished, &stop, &error);
            let open = &open;
            s.spawn(move || {
                let result = (|| -> Result<(), String> {
                    let mut a = open()?;
                    let mut buf = vec![0u8; 1 << 20];
                    for i in (t..count).step_by(n_threads) {
                        if stop.load(Ordering::Relaxed) {
                            return Ok(());
                        }
                        let mut f = a.by_index(i).map_err(|e| damaged(&e))?;
                        let Some(rel) = f.enclosed_name() else {
                            continue;
                        };
                        let path = dest.join(rel);
                        if f.is_dir() {
                            std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
                            continue;
                        }
                        if let Some(parent) = path.parent() {
                            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                        }
                        let mut out = BufWriter::with_capacity(
                            1 << 20,
                            File::create(&path)
                                .map_err(|e| format!("Couldn't write {}: {e}", path.display()))?,
                        );
                        loop {
                            if stop.load(Ordering::Relaxed) {
                                return Ok(());
                            }
                            let n = f.read(&mut buf).map_err(|e| damaged(&e))?;
                            if n == 0 {
                                break;
                            }
                            out.write_all(&buf[..n])
                                .map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
                            done.fetch_add(n as u64, Ordering::Relaxed);
                        }
                        out.flush()
                            .map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
                        #[cfg(unix)]
                        if let Some(mode) = f.unix_mode() {
                            use std::os::unix::fs::PermissionsExt;
                            let _ = std::fs::set_permissions(
                                &path,
                                std::fs::Permissions::from_mode(mode & 0o7777),
                            );
                        }
                    }
                    Ok(())
                })();
                if let Err(e) = result {
                    error.lock().unwrap().get_or_insert(e);
                    stop.store(true, Ordering::Relaxed);
                }
                finished.fetch_add(1, Ordering::Relaxed);
            });
        }
        // This thread reports progress and watches for Cancel while the workers unpack.
        while finished.load(Ordering::Relaxed) < n_threads {
            if cancelled() && !stop.swap(true, Ordering::Relaxed) {
                error
                    .lock()
                    .unwrap()
                    .get_or_insert(crate::jobs::CANCELLED.into());
            }
            progress(done.load(Ordering::Relaxed) as f32 * 100.0 / total as f32);
            std::thread::sleep(Duration::from_millis(150));
        }
    });
    if let Some(e) = error.into_inner().unwrap() {
        return Err(e);
    }
    progress(100.0);
    Ok(())
}

/// `unzip` without progress or cancelling.
pub fn unzip_quiet(zip: &Path, dest: &Path) -> Result<(), String> {
    unzip(zip, dest, &|_| {}, &|| false)
}

/// `zip` without progress or cancelling.
pub fn zip_quiet(dir: &Path, items: &[&str], archive: &Path) -> Result<(), String> {
    zip(dir, items, archive, &|_| {}, &|| false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zips_and_unzips_folders_small_and_big_files() {
        let tmp = crate::tempdir::TempDir::new("archive-test").unwrap();
        let root = tmp.path();
        let src = root.join("src/Game");
        std::fs::create_dir_all(src.join("Content/Paks")).unwrap();
        std::fs::create_dir_all(src.join("Empty")).unwrap();
        std::fs::write(
            src.join("Game.exe"),
            b"hello hello hello hello".repeat(1000),
        )
        .unwrap();
        // Bigger than SMALL and not compressible: stored, streamed by the writer.
        let mut noise = vec![0u8; (SMALL + 1234) as usize];
        let mut x: u32 = 12345;
        for b in noise.iter_mut() {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = x as u8;
        }
        std::fs::write(src.join("Content/Paks/pakchunk0.pak"), &noise).unwrap();
        // Bigger than SMALL and compressible: deflated, streamed by the writer.
        std::fs::write(
            src.join("Content/big.txt"),
            vec![b'a'; (SMALL + 10) as usize],
        )
        .unwrap();

        let archive = root.join("out.zip");
        let last = std::cell::Cell::new(0f32);
        zip(
            &root.join("src"),
            &["Game"],
            &archive,
            &|p| last.set(p),
            &|| false,
        )
        .unwrap();
        assert!((last.get() - 100.0).abs() < 0.01);
        assert!(std::fs::metadata(&archive).unwrap().len() < noise.len() as u64 + SMALL / 2);

        let out = root.join("out");
        unzip_quiet(&archive, &out).unwrap();
        assert_eq!(
            std::fs::read(out.join("Game/Content/Paks/pakchunk0.pak")).unwrap(),
            noise
        );
        assert_eq!(
            std::fs::read(out.join("Game/Game.exe")).unwrap(),
            b"hello hello hello hello".repeat(1000)
        );
        assert_eq!(
            std::fs::metadata(out.join("Game/Content/big.txt"))
                .unwrap()
                .len(),
            SMALL + 10
        );
        assert!(out.join("Game/Empty").is_dir());
    }

    #[test]
    fn cancelling_stops_zipping() {
        let tmp = crate::tempdir::TempDir::new("archive-cancel").unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a/x"), b"x").unwrap();
        let r = zip(root, &["a"], &root.join("a.zip"), &|_| {}, &|| true);
        assert_eq!(r.unwrap_err(), crate::jobs::CANCELLED);
    }
}
