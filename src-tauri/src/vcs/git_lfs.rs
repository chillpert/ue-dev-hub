//! Disk space taken by Git LFS: every version of the art and audio files it ever downloaded stays
//! in the repository's LFS store until it's pruned. Pruning here only deletes what the server
//! confirms it has, and keeps what Git LFS keeps by default: what any worktree has checked out,
//! recent branches and commits, stashes and anything not pushed.

use super::git::{GIT_TIMEOUT_SECS, repo_busy};
use super::{Freed, StoredFiles};
use crate::log::{Log, Progress};
use crate::proc;
use crate::project::Project;
use std::path::{Path, PathBuf};

/// Only deletes copies the server confirms it has, also ones no commit uses anymore, and keeps
/// any it can't confirm instead of stopping.
const PRUNE: &[&str] = &[
    "lfs",
    "prune",
    "--verify-remote",
    "--verify-unreachable",
    "--when-unverified=continue",
];

/// The LFS store, from `git lfs env`. None without Git LFS, or when the store doesn't exist.
fn store(p: &Project) -> Option<PathBuf> {
    let out = proc::run("git", &["lfs", "env"], Some(&p.root)).ok()?;
    if !out.ok {
        return None;
    }
    out.stdout
        .lines()
        .chain(out.stderr.lines())
        .find_map(|l| l.strip_prefix("LocalMediaDir="))
        .map(|d| PathBuf::from(d.trim()))
        .filter(|d| d.is_dir())
}

/// The size of every file under `dir`.
fn dir_size(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in entries.flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(e.path()),
                Ok(t) if t.is_file() => total += e.metadata().map_or(0, |m| m.len()),
                _ => {}
            }
        }
    }
    total
}

/// "301 KB" as Git LFS prints sizes, in powers of 1000.
fn parse_size(s: &str) -> Option<u64> {
    let (n, unit) = s.trim().split_once(' ')?;
    let n: f64 = n.parse().ok()?;
    let mul = match unit.trim() {
        "B" => 1.0,
        "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        _ => return None,
    };
    Some((n * mul) as u64)
}

/// The size in "3 files would be pruned (900 KB), done." from `git lfs prune --dry-run`; 0 when
/// nothing would be.
fn would_prune(out: &str) -> u64 {
    out.lines()
        .find(|l| l.contains("would be pruned ("))
        .and_then(|l| l.split_once('(')?.1.split_once(')').map(|(s, _)| s))
        .and_then(parse_size)
        .unwrap_or(0)
}

/// N in "4 local objects, 1 retained, 2 not on remote, done."
fn not_on_server(lines: &[String]) -> usize {
    lines
        .iter()
        .flat_map(|l| l.split(','))
        .find_map(|part| part.trim().strip_suffix(" not on remote")?.parse().ok())
        .unwrap_or(0)
}

/// "Deleting objects: 45% (3412/8950)" as progress.
fn deleting(line: &str) -> Option<Progress> {
    let rest = line.trim().strip_prefix("Deleting objects:")?.trim();
    let (pct, rest) = rest.split_once('%')?;
    let counts = rest.trim().trim_start_matches('(').split(')').next()?;
    let (done, all) = counts.split_once('/')?;
    Some(Progress {
        percent: pct.trim().parse().ok(),
        label: format!("{} of {}", done.trim(), all.trim()),
    })
}

pub fn stored_files(p: &Project) -> Result<Option<StoredFiles>, String> {
    let Some(dir) = store(p) else {
        return Ok(None);
    };
    let total = dir_size(&dir);
    if total == 0 {
        return Ok(None);
    }
    let out = proc::run_timeout(
        "git",
        &["lfs", "prune", "--dry-run"],
        Some(&p.root),
        GIT_TIMEOUT_SECS,
    )?;
    if !out.ok {
        return Err(super::git::failure(
            "Couldn't check for old versions.",
            &["lfs", "prune", "--dry-run"],
            &out,
        ));
    }
    let old = would_prune(&format!("{}\n{}", out.stdout, out.stderr)).min(total);
    Ok(Some(StoredFiles { total, old }))
}

pub fn delete_old_versions(log: &Log, p: &Project) -> Result<Freed, String> {
    let dir = store(p).ok_or("This project has no downloaded art and audio files to clean up.")?;
    if let Some(why) = repo_busy(p) {
        return Err(why);
    }
    let before = dir_size(&dir);
    log.info(format!("> git {}", PRUNE.join(" ")));
    let mut cmd = proc::command("git");
    cmd.args(PRUNE).current_dir(&p.root);
    let (ok, lines) = proc::stream(log, cmd, None, |line| match deleting(line) {
        Some(progress) => {
            log.progress(progress);
            false
        }
        None => true,
    })?;
    let bytes = before.saturating_sub(dir_size(&dir));
    if !ok {
        let said = lines
            .iter()
            .rev()
            .take(8)
            .rev()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(if bytes == 0 {
            format!(
                "Couldn't check with the server, so nothing was deleted.\n\nGit LFS said:\n{said}"
            )
        } else {
            format!(
                "Stopped after freeing {}.\n\nGit LFS said:\n{said}",
                super::size(bytes)
            )
        });
    }
    Ok(Freed {
        bytes,
        unconfirmed: not_on_server(&lines),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_sizes_as_git_lfs_prints_them() {
        assert_eq!(parse_size("300 KB"), Some(300_000));
        assert_eq!(parse_size("1.2 GB"), Some(1_200_000_000));
        assert_eq!(parse_size("17 B"), Some(17));
        assert_eq!(parse_size("lots"), None);
    }

    #[test]
    fn reads_what_a_dry_run_would_free() {
        assert_eq!(
            would_prune(
                "4 local objects, 1 retained, done.\n3 files would be pruned (900 KB), done."
            ),
            900_000
        );
        assert_eq!(would_prune("1 local object, 1 retained, done."), 0);
    }

    #[test]
    fn counts_what_the_server_couldnt_confirm() {
        let lines = vec!["3 local objects, 1 retained, 2 not on remote, done.".to_string()];
        assert_eq!(not_on_server(&lines), 2);
        assert_eq!(
            not_on_server(&[
                "4 local objects, 1 retained, 3 verified with remote, done.".to_string()
            ]),
            0
        );
    }

    #[test]
    fn reads_deleting_progress() {
        let p = deleting("Deleting objects:  45% (3412/8950)").unwrap();
        assert_eq!(p.percent, Some(45.0));
        assert_eq!(p.label, "3412 of 8950");
        assert!(deleting("Deleting objects: 100% (3/3), done.").is_some());
        assert!(deleting("prune: 4 local objects").is_none());
    }
}
