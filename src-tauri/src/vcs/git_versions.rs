//! A branch that was rebased outside the hub: this computer and the server then have the same
//! commits as different copies, which looks like someone else's work on both sides. This matches
//! the copies, tells which side has the newer version, and moves this computer to the server's
//! when that's the newer one. It never pushes.
//!
//! A rebase keeps each commit's author, date and message, so those find a commit's other copy,
//! even when solving a conflict changed its contents. The copy made later is the newer one. When
//! some are newer here and others there, nobody can say which version counts: then this reports
//! nothing, and the callers keep blocking as if the commits were a teammate's.

use super::git::{
    backup_globs, check_updates, count, failed_rebase, fetch_large_files, git, local_changes,
    put_back, read, set_aside, update_submodules,
};
use super::{Commit, OtherVersion, SharedCommit, Side, UpdateResult};
use crate::log::Log;
use crate::project::Project;
use std::collections::{HashMap, HashSet, VecDeque};

/// With more commits than this apart, comparing them isn't worth the wait.
const MOST: usize = 1000;

/// Earlier places of a branch that are looked at, newest first.
const EARLIER: &str = "200";

const ROW: &str = "--format=%m%x1f%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%ct%x1f%cn%x1f%ce%x1f%ar%x1f%s";

struct Row {
    /// The other side has a commit with exactly these changes.
    same: bool,
    id: String,
    /// When this copy was made; a rebase makes a new one.
    made: i64,
    by: String,
    by_email: String,
    key: (String, String, String, String),
    commit: Commit,
}

fn parse_row(line: &str) -> Option<Row> {
    let f: Vec<&str> = line.splitn(11, '\u{1f}').collect();
    let [
        mark,
        id,
        hash,
        author,
        email,
        written,
        made,
        by,
        by_email,
        when,
        subject,
    ] = f[..]
    else {
        return None;
    };
    Some(Row {
        same: mark == "=",
        id: id.into(),
        made: made.parse().ok()?,
        by: by.into(),
        by_email: by_email.into(),
        key: (author.into(), email.into(), written.into(), subject.into()),
        commit: Commit {
            hash: hash.into(),
            author: author.into(),
            email: email.into(),
            when: when.into(),
            subject: subject.into(),
        },
    })
}

/// Commits (no merges) of `from` that none of `without` has, newest first.
fn commits(project: &Project, from: &str, without: &[String]) -> Option<Vec<String>> {
    let mut args = vec!["rev-list", "--no-merges", from, "--not"];
    args.extend(without.iter().map(String::as_str));
    Some(read(project, &args)?.lines().map(str::to_string).collect())
}

/// Where `name` pointed before, as far as this computer remembers.
fn earlier(project: &Project, name: &str) -> Vec<String> {
    read(project, &["log", "-g", "--format=%H", "-n", EARLIER, name])
        .map(|o| o.lines().map(str::to_string).collect())
        .unwrap_or_default()
}

/// How the server's version of `branch` (at commit `server`) and the one here relate, when one is
/// a rebased version of the other. None when they aren't, when it can't be told which is newer,
/// and when the server only has your own commits from before an update of the hub's.
pub(crate) fn other_version(project: &Project, branch: &str, server: &str) -> Option<OtherVersion> {
    let base = project.default_branch();
    if branch == base {
        return None;
    }
    // Commits on the base branch aren't the branch's own, on either side.
    let bases: Vec<String> = ["refs/remotes/origin/", "refs/heads/"]
        .iter()
        .map(|r| format!("{r}{base}"))
        .filter(|r| read(project, &["rev-parse", "--verify", "--quiet", r]).is_some())
        .collect();
    let without = |more: &[String]| [bases.as_slice(), more].concat();

    let theirs = commits(project, server, &without(&["HEAD".into()]))?;
    if theirs.is_empty() || theirs.len() > MOST {
        return None;
    }
    let not_mine: HashSet<String> = {
        let mut skip = vec!["HEAD".to_string()];
        skip.extend(backup_globs(&Log::default(), project, branch));
        commits(project, server, &without(&skip))?
            .into_iter()
            .collect()
    };
    let mine = commits(project, "HEAD", &without(&[server.to_string()]))?;
    if not_mine.is_empty() || mine.is_empty() || mine.len() > MOST {
        return None;
    }

    let range = format!("HEAD...{server}");
    let mut args = vec!["log", "--cherry-mark", "--no-merges", ROW, &range, "--not"];
    args.extend(bases.iter().map(String::as_str));
    let mut rows: HashMap<String, Row> = read(project, &args)?
        .lines()
        .filter_map(parse_row)
        .map(|r| (r.id.clone(), r))
        .collect();
    let mut take =
        |ids: &[String]| -> Option<Vec<Row>> { ids.iter().map(|id| rows.remove(id)).collect() };
    let (theirs, mine) = (take(&theirs)?, take(&mine)?);

    let mut here: HashMap<&(String, String, String, String), VecDeque<&Row>> = HashMap::new();
    for r in &mine {
        here.entry(&r.key).or_default().push_back(r);
    }
    let mut pairs: Vec<(&Row, &Row)> = vec![];
    let mut server_rest: Vec<&Row> = vec![];
    for r in &theirs {
        match here.get_mut(&r.key).and_then(VecDeque::pop_front) {
            Some(m) => pairs.push((m, r)),
            None => server_rest.push(r),
        }
    }
    let paired: HashSet<&str> = pairs.iter().map(|(m, _)| m.id.as_str()).collect();
    let here_rest: Vec<&Row> = mine
        .iter()
        .filter(|r| !paired.contains(r.id.as_str()))
        .collect();

    let newer = match (
        pairs.iter().any(|(m, t)| m.made > t.made),
        pairs.iter().any(|(m, t)| t.made > m.made),
    ) {
        (true, false) => Side::Here,
        (false, true) => Side::Server,
        _ => return None,
    };

    // Commits only the older version has are new work, or were taken out on purpose (dropped, or
    // squashed into another) by whoever made the newer one. They were taken out if they had been
    // in that version's branch before.
    let list = |rows: Vec<&Row>| rows.iter().map(|r| r.commit.clone()).collect::<Vec<_>>();
    let mut keep_after = String::new();
    let (server_only, here_only, left_out) = match newer {
        Side::Here => {
            let mut skip = vec!["HEAD".to_string()];
            skip.extend(earlier(project, &format!("refs/heads/{branch}")));
            let unseen: HashSet<String> = commits(project, server, &without(&skip))?
                .into_iter()
                .collect();
            let (new, out): (Vec<&Row>, Vec<&Row>) = server_rest
                .into_iter()
                .partition(|r| unseen.contains(&r.id) && not_mine.contains(&r.id));
            (new, vec![], out)
        }
        Side::Server => {
            let mut skip = vec![server.to_string()];
            skip.extend(earlier(project, &format!("refs/remotes/origin/{branch}")));
            let unpushed: HashSet<String> = commits(project, "HEAD", &without(&skip))?
                .into_iter()
                .collect();
            let (own, out): (Vec<&Row>, Vec<&Row>) = here_rest
                .into_iter()
                .partition(|r| unpushed.contains(&r.id));
            // Your own go on top of the new version, so they have to be the newest ones here.
            let own_ids: HashSet<&str> = own.iter().map(|r| r.id.as_str()).collect();
            let depth = (own.len() + 1).to_string();
            let line = read(
                project,
                &["rev-list", "--first-parent", "-n", &depth, "HEAD"],
            )?;
            let line: Vec<&str> = line.lines().collect();
            let (last, top) = line.split_last()?;
            if top.len() != own.len() || !top.iter().all(|id| own_ids.contains(id)) {
                return None;
            }
            keep_after = last.to_string();
            (server_rest, own, out)
        }
    };

    let maker = pairs
        .iter()
        .map(|(m, t)| if newer == Side::Here { *m } else { *t })
        .max_by_key(|r| r.made)?;
    // GitHub's own rebase button doesn't say who pressed it.
    let known = maker.by_email != "noreply@github.com";
    let me = read(project, &["config", "user.email"]).unwrap_or_default();
    Some(OtherVersion {
        newer,
        by: if known {
            maker.by.clone()
        } else {
            String::new()
        },
        by_you: known && maker.by_email.eq_ignore_ascii_case(me.trim()),
        shared: pairs
            .iter()
            .map(|(_, t)| SharedCommit {
                commit: t.commit.clone(),
                changed: !t.same,
            })
            .collect(),
        server_ids: server_only.iter().map(|r| r.id.clone()).collect(),
        server_only: list(server_only),
        here_only: list(here_only),
        left_out: list(left_out),
        keep_after,
        blocked_reason: None,
    })
}

/// Why this computer can't move to the server's version right now, apart from what blocks every
/// update: files you changed that differ between the two versions.
pub(crate) fn blocker(
    log: &Log,
    project: &Project,
    server: &str,
) -> Result<Option<String>, String> {
    let local = local_changes(log, project)?;
    if local.is_empty() {
        return Ok(None);
    }
    let differ = read(
        project,
        &[
            "-c",
            "core.quotePath=false",
            "diff",
            "--name-only",
            "--no-renames",
            "HEAD",
            server,
        ],
    )
    .ok_or("Couldn't compare your branch with the server.")?;
    let differ: HashSet<&str> = differ.lines().collect();
    let clash: Vec<&str> = local
        .iter()
        .map(String::as_str)
        .filter(|f| differ.contains(f))
        .collect();
    Ok((!clash.is_empty()).then(|| {
        format!(
            "You have uncommitted changes to {} file(s) that are different in the new version. Unreal files can't be combined automatically, so updating now could lose your work. Commit, stash or discard your changes to these files first:\n\n{}",
            clash.len(),
            clash.join("\n")
        )
    }))
}

/// Moves this computer to the server's version of the branch, which has to be the newer one and
/// still at `expected`, the commit the person was shown. Commits that were never pushed go on
/// top, and uncommitted changes are put back. Everything is backed up first, and on any failure
/// it all goes back to how it was.
pub(crate) fn take_server_version(
    log: &Log,
    project: &Project,
    expected: &str,
) -> Result<UpdateResult, String> {
    let info = check_updates(log, project)?;
    let changed = "Your branch on the server changed since you looked, so nothing was changed. Look again, then update.";
    let server = info
        .server_sha
        .clone()
        .filter(|s| s == expected)
        .ok_or(changed)?;
    let version = info
        .other_version
        .as_ref()
        .filter(|v| v.newer == Side::Server)
        .ok_or(changed)?;
    if let Some(reason) = &version.blocked_reason {
        return Err(reason.clone());
    }
    let commits = count(log, project, &format!("HEAD..{server}"))?;

    fetch_large_files(log, project, &[&server])?;
    let (backup, stash) = set_aside(log, project, &info)?;
    let stash = stash.as_deref();
    let rebase = git(
        log,
        project,
        &[
            "-c",
            "rebase.autoStash=false",
            "-c",
            "rebase.updateRefs=false",
            "rebase",
            "--no-fork-point",
            "--onto",
            &server,
            &version.keep_after,
        ],
    )?;
    if !rebase.ok {
        return Err(failed_rebase(
            log,
            project,
            &rebase,
            &backup,
            stash,
            "Your commits that aren't on the server yet conflict with the new version of the branch, so the hub couldn't put them on top of it automatically. The two have to be combined by hand.",
        ));
    }
    let warnings = update_submodules(log, project);
    put_back(log, project, &backup, stash)?;
    log.info(format!("Moved '{}' to the server's version.", info.branch));
    Ok(UpdateResult {
        backup,
        pushed: false,
        commits,
        warnings,
    })
}
