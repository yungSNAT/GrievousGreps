//! Builds a graph of each pinned repository with the given tool, asks it for the callers of each
//! symbol and scores the answers against benchmark/truth. It only builds and queries: never run
//! the tool's own test suite from here.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs::{File, TryLockError};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{fs, path};

use serde_json::Value;

use crate::process::{self, Output, command};
use crate::score::{
    Entry, Repo, Summaries, Summary, SymbolScore, detail_table, overall_line, recall_table,
    score_symbol, summarise,
};

pub const MINUTE: Duration = Duration::from_secs(60);

pub struct Options {
    /// The benchmark folder: repos.json and truth/.
    pub bench: PathBuf,
    pub node: OsString,
    pub tool: PathBuf,
    pub baseline: Option<PathBuf>,
    pub repos: Vec<Repo>,
    pub work: PathBuf,
    pub verbose: bool,
    /// Score a repository from the answers an earlier run in `work` kept for the same build
    /// (`--resume`). Off by default: a rebuilt working tree prints the same version line.
    pub resume: bool,
}

/// An absolute path as given; any other made absolute against the working folder, with `.` and
/// `..` resolved by name, as Node's `path.resolve` does. run.mjs did the same, and printed it.
pub fn absolute(path: &Path) -> io::Result<PathBuf> {
    if path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    Ok(normal(&path::absolute(path)?))
}

/// `work` and the names below it, with `.` and `..` resolved by name, as Node's `path.join` gave
/// the paths run.mjs passed to the tool.
pub fn under(work: &Path, names: &[&str]) -> PathBuf {
    normal(
        &names
            .iter()
            .fold(work.to_path_buf(), |path, name| path.join(name)),
    )
}

/// `path` with `.` and `..` resolved by name, as Node's `path.normalize` does: a relative path keeps
/// the `..` it cannot resolve.
pub(crate) fn normal(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir
                if matches!(out.components().next_back(), Some(Component::Normal(_))) =>
            {
                out.pop();
            }
            Component::ParentDir if out.has_root() => {}
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// The pinned repositories, or the named ones in repos.json's order.
pub fn select_repos(bench: &Path, wanted: Option<&str>) -> Result<Vec<Repo>, String> {
    let all: Vec<Repo> = read_json(&bench.join("repos.json"))?;
    let Some(wanted) = wanted else { return Ok(all) };
    let wanted: Vec<&str> = wanted.split(',').collect();
    let unknown: Vec<&str> = wanted
        .iter()
        .copied()
        .filter(|name| !all.iter().any(|repo| repo.name == *name))
        .collect();
    if !unknown.is_empty() {
        return Err(format!("unknown repositories: {}", unknown.join(", ")));
    }
    Ok(all
        .into_iter()
        .filter(|repo| wanted.contains(&repo.name.as_str()))
        .collect())
}

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let text =
        fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

/// The truth for one repository, symbols in file order.
pub fn read_truth(bench: &Path, repo: &str) -> Result<Vec<(String, Entry)>, String> {
    let path = bench.join("truth").join(format!("{repo}.json"));
    let symbols: serde_json::Map<String, Value> = read_json(&path)?;
    symbols
        .into_iter()
        .map(|(name, entry)| {
            serde_json::from_value(entry)
                .map(|entry| (name, entry))
                .map_err(|e| format!("{}: {e}", path.display()))
        })
        .collect()
}

fn git(args: &[&str], cwd: &Path) -> Result<String, String> {
    let failed = |why: String| format!("git {} failed: {why}", args.join(" "));
    let out = command("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| failed(e.to_string()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(failed(if stderr.is_empty() {
            out.status.to_string()
        } else {
            stderr.into_owned()
        }));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

pub fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            Err(format!("cannot remove {}: {e}", path.display()))
        }
        _ => Ok(()),
    }
}

/// One shallow fetch of the pinned commit. Line endings stay as committed, so the truth's line
/// numbers and the checkout agree on every platform.
pub fn fetch_repo(repo: &Repo, work: &Path) -> Result<PathBuf, String> {
    let url = format!("https://github.com/{}", repo.repository);
    fetch(&repo.name, &url, &repo.sha, work)
}

/// [`fetch_repo`] for any repository URL: `<work>/repos/<name>` at `sha`, fetched once.
pub fn fetch(name: &str, url: &str, sha: &str, work: &Path) -> Result<PathBuf, String> {
    let dir = under(work, &["repos", name]);
    if !dir.join(".git").exists() {
        remove(&dir)?;
        fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        git(&["init", "--quiet"], &dir)?;
        git(&["config", "core.autocrlf", "false"], &dir)?;
        git(&["config", "core.longpaths", "true"], &dir)?;
        git(&["fetch", "--quiet", "--depth", "1", url, sha], &dir)?;
        git(&["checkout", "--quiet", "--detach", "FETCH_HEAD"], &dir)?;
    }
    let head = git(&["rev-parse", "HEAD"], &dir)?;
    if head != sha {
        return Err(format!(
            "{name} is at {head}, expected {sha}. Delete {} and rerun.",
            dir.display()
        ));
    }
    Ok(dir)
}

/// Copies a folder, keeping each symbolic link as the link it is, with its target as written.
pub fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            link(&fs::read_link(&source)?, &source, &target)?;
        } else if kind.is_dir() {
            copy_tree(&source, &target)?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn link(points_to: &Path, _source: &Path, target: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(points_to, target)
}

/// Windows needs to know whether the link names a folder; one whose target is missing is a file link.
#[cfg(windows)]
fn link(points_to: &Path, source: &Path, target: &Path) -> io::Result<()> {
    if fs::metadata(source).is_ok_and(|meta| meta.is_dir()) {
        std::os::windows::fs::symlink_dir(points_to, target)
    } else {
        std::os::windows::fs::symlink_file(points_to, target)
    }
}

/// Runs `node <tool> <args>` with the scratch environment.
pub fn run_tool(
    node: &OsStr,
    tool: &Path,
    args: &[&OsStr],
    env: &[(&str, PathBuf)],
    cwd: &Path,
    timeout: Duration,
) -> Result<Output, String> {
    let what = args
        .iter()
        .map(|arg| arg.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    let mut child = command(node);
    child
        .arg(tool)
        .args(args)
        .envs(env.iter().map(|(key, value)| (key, value.as_os_str())))
        .envs(FIXED_ENV)
        .current_dir(cwd);
    process::output(&mut child, timeout).map_err(|e| format!("{what}: {e}"))
}

/// What the scratch environment sets regardless of where it lives.
const FIXED_ENV: [(&str, &str); 5] = [
    ("DO_NOT_TRACK", "1"),
    ("TRAIL_CLOUD", "0"),
    ("GRAFT_NO_GITIGNORE", "1"),
    ("GRAFT_NO_IGNORE", "1"),
    ("GRAFT_NO_TRAIL_SWITCH", "1"),
];

/// The answer's JSON, from the first `{` to the end of the output.
pub fn parse_result(stdout: &str) -> Option<Value> {
    serde_json::from_str(&stdout[stdout.find('{')?..]).ok()
}

/// The scratch home keeps the run away from your graphs, agent settings and hooks whatever the
/// tool does, and the dotenv path keeps it away from any .env file.
pub fn scratch_env(work: &Path, label: &str) -> Result<Vec<(&'static str, PathBuf)>, String> {
    let home = under(work, &["home", label]);
    let trail = home.join(".trail");
    fs::create_dir_all(&trail).map_err(|e| format!("cannot create {}: {e}", trail.display()))?;
    Ok(vec![
        ("TRAIL_HOME", trail),
        ("HOME", home.clone()),
        ("USERPROFILE", home.clone()),
        ("CLAUDE_CONFIG_DIR", home.join(".claude")),
        ("CODEX_HOME", home.join(".codex")),
        ("DOTENV_CONFIG_PATH", under(work, &["no-such.env"])),
    ])
}

fn exit_text(status: ExitStatus) -> String {
    status
        .code()
        .map_or_else(|| "null".to_owned(), |code| code.to_string())
}

/// One build of one repository: its copy, its scratch environment and its label in messages.
struct Build<'a> {
    opts: &'a Options,
    repo: &'a Repo,
    tool: &'a Path,
    label: &'a str,
    copy: PathBuf,
    env: Vec<(&'static str, PathBuf)>,
}

impl<'a> Build<'a> {
    /// Copies the checkout and builds the copy's graph with the tool.
    fn start(
        opts: &'a Options,
        repo: &'a Repo,
        source: &Path,
        tool: &'a Path,
        label: &'a str,
    ) -> Result<Self, String> {
        let copy = under(&opts.work, &["run", label, &repo.name]);
        remove(&copy)?;
        copy_tree(source, &copy).map_err(|e| {
            format!(
                "cannot copy {} to {}: {e}",
                source.display(),
                copy.display()
            )
        })?;
        let build = Build {
            opts,
            repo,
            tool,
            label,
            env: scratch_env(&opts.work, label)?,
            copy,
        };
        let args = [
            OsStr::new("build"),
            build.copy.as_os_str(),
            OsStr::new("--no-gitignore"),
            OsStr::new("--no-ignore"),
        ];
        let built = build.call(&args, 45 * MINUTE)?;
        if !built.status.success() {
            return Err(format!(
                "{label} could not build {}:\n{}\n{}",
                repo.name, built.stdout, built.stderr
            ));
        }
        Ok(build)
    }

    fn call(&self, args: &[&OsStr], timeout: Duration) -> Result<Output, String> {
        run_tool(
            &self.opts.node,
            self.tool,
            args,
            &self.env,
            &self.opts.work,
            timeout,
        )
    }

    /// One symbol's answer, scored, and its JSON, if it held any.
    fn ask(&self, symbol: &str, entry: &Entry) -> Result<(SymbolScore, Option<Value>), String> {
        let (label, name) = (self.label, &self.repo.name);
        let args = [
            OsStr::new("callers"),
            OsStr::new(symbol),
            self.copy.as_os_str(),
            OsStr::new("--json"),
        ];
        let answer = self.call(&args, 10 * MINUTE)?;
        let result = parse_result(&answer.stdout);
        if result.is_none() {
            eprintln!(
                "benchmark: {label} {name} {symbol}: no JSON in the output (exit {})",
                exit_text(answer.status)
            );
        }
        let none = Value::Object(serde_json::Map::new());
        let score = score_symbol(entry, result.as_ref().unwrap_or(&none), self.repo.rules)
            .map_err(|e| format!("{label} {name} {symbol}: {e}"))?;
        if self.opts.verbose {
            let misses: Vec<String> = score
                .missed
                .iter()
                .take(10)
                .map(|row| format!("{}:{}", row.file, row.chain))
                .collect();
            eprintln!(
                "{label} {name} {symbol}: {}/{} {} {}",
                score.found,
                score.required,
                score.undercount,
                misses.join(" ")
            );
        }
        Ok((score, result))
    }
}

/// The answers an earlier run in this work folder kept for the repository, when the same known
/// tool version answered under the same Node at the same commit and every truth symbol has one,
/// so a stopped run resumes where it stopped. Any other kept file is asked again, as is a version
/// ending `-dirty`: a working tree rebuilt with other changes prints the same line.
fn kept(
    file: &Path,
    stamp: &str,
    truth: &[(String, Entry)],
) -> Option<serde_json::Map<String, Value>> {
    let version = stamp.lines().next().unwrap_or_default();
    if version == "unknown"
        || version.ends_with("-dirty")
        || fs::read_to_string(file.with_extension("stamp")).ok()? != stamp
    {
        return None;
    }
    let answers: serde_json::Map<String, Value> = read_json(file).ok()?;
    truth
        .iter()
        .all(|(symbol, _)| answers.contains_key(symbol))
        .then_some(answers)
}

/// Keeps the answers for `gg-bench score` and, when it has a stamp, a resumed run. The stamp is
/// removed first and written last, so a file a stop cut short, or one another build is rewriting,
/// is never reused.
fn keep(
    file: &Path,
    stamp: Option<&str>,
    answers: serde_json::Map<String, Value>,
) -> Result<(), String> {
    let stamp_file = file.with_extension("stamp");
    match fs::remove_file(&stamp_file) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => fs::write(file, format!("{:#}\n", Value::Object(answers))),
    }
    .and_then(|()| stamp.map_or(Ok(()), |stamp| fs::write(&stamp_file, stamp)))
    .map_err(|e| format!("cannot write {}: {e}", file.display()))
}

/// One build under `label`, scored: 'ambitious but rubbish' is the result this table exists to catch.
fn score_repo(
    opts: &Options,
    repo: &Repo,
    source: &Path,
    (tool, version): (&Path, &str),
    node: &str,
    label: &str,
) -> Result<Summary, String> {
    let truth = read_truth(&opts.bench, &repo.name)?;
    let dir = under(&opts.work, &["answers", label]);
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let file = dir.join(format!("{}.json", repo.name));
    let stamp = format!("{version}\n{node}\n{}\n", repo.sha);
    let (mut scores, mut unreadable) = (Vec::new(), 0);
    if let Some(answers) = opts.resume.then(|| kept(&file, &stamp, &truth)).flatten() {
        eprintln!(
            "benchmark: {label} {}: scoring the answers kept in {}",
            repo.name,
            file.display()
        );
        let none = Value::Object(serde_json::Map::new());
        for (symbol, entry) in &truth {
            let answer = Some(&answers[symbol]).filter(|a| !a.is_null());
            unreadable += usize::from(answer.is_none());
            scores.push(
                score_symbol(entry, answer.unwrap_or(&none), repo.rules)
                    .map_err(|e| format!("{label} {} {symbol}: {e}", repo.name))?,
            );
        }
    } else {
        let started = Build::start(opts, repo, source, tool, label)?;
        let mut answers = serde_json::Map::new();
        for (symbol, entry) in &truth {
            let (score, answer) = started.ask(symbol, entry)?;
            unreadable += usize::from(answer.is_none());
            scores.push(score);
            answers.insert(symbol.clone(), answer.unwrap_or(Value::Null));
        }
        // No stamp for a set with an unreadable answer (a killed child, a broken tool), so a
        // resumed run asks again.
        keep(&file, (unreadable == 0).then_some(stamp.as_str()), answers)?;
    }
    // A broken tool must not pass as a recall of 0.00.
    if unreadable == scores.len() {
        return Err(format!(
            "{label} returned no readable answer for any symbol in {}.",
            repo.name
        ));
    }
    // The copy Build::start made, or one a run stopped before removing.
    remove(&under(&opts.work, &["run", label, &repo.name]))?;
    Ok(summarise(&scores))
}

/// The last line `--version` prints, or 'unknown'. It runs in the caller's own environment.
pub fn tool_version(node: &OsStr, tool: &Path, work: &Path) -> String {
    let out = command(node)
        .arg(tool)
        .arg("--version")
        .current_dir(work)
        .stdin(Stdio::piped())
        .output();
    let stdout = out
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default();
    match stdout.trim().split('\n').next_back() {
        Some(line) if !line.is_empty() => line.to_owned(),
        _ => "unknown".to_owned(),
    }
}

pub fn node_version(node: &OsStr) -> Result<String, String> {
    let out = command(node)
        .arg("--version")
        .stdin(Stdio::piped())
        .output()
        .map_err(|e| format!("cannot run {}: {e}", node.to_string_lossy()))?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// Today's date in UTC, as YYYY-MM-DD.
pub fn utc_date(now: SystemTime) -> String {
    let days = now
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() / 86_400);
    let (year, month, day) = civil_from_days(days.try_into().unwrap_or(i64::MAX));
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's days-to-civil conversion for the proleptic Gregorian calendar.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

/// `<work>/run.lock`, held until dropped. Closing the file alone does not release a `flock` whilst
/// a child forked by another thread, and not yet exec'd, holds a copy of the descriptor, so drop
/// unlocks it explicitly.
struct Lock(File);

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

/// Holds `<work>/run.lock` until the returned guard is dropped, so 2 runs never share the copies
/// and kept answers in one work folder. The system releases it if the process dies.
fn lock(work: &Path) -> Result<Lock, String> {
    let path = work.join("run.lock");
    let file = File::create(&path).map_err(|e| format!("cannot create {}: {e}", path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Lock(file)),
        Err(TryLockError::WouldBlock) => Err(format!(
            "another gg-bench run holds {}; wait for it to finish or pass another --work.",
            path.display()
        )),
        Err(TryLockError::Error(e)) => Err(format!("cannot lock {}: {e}", path.display())),
    }
}

/// Fetches and scores every repository, then returns the report the README carries.
pub fn run(opts: &Options) -> Result<String, String> {
    let _lock = lock(&opts.work)?;
    let node = node_version(&opts.node)?;
    let version = |tool: &Path| tool_version(&opts.node, tool, &opts.work);
    let patched_version = version(&opts.tool);
    let baseline = opts.baseline.as_deref().map(|tool| (tool, version(tool)));
    let mut upstream = baseline.as_ref().map(|_| Summaries::new());
    let mut patched = HashMap::new();
    for repo in &opts.repos {
        let source = fetch_repo(repo, &opts.work)?;
        if let (Some((tool, version)), Some(upstream)) = (&baseline, upstream.as_mut()) {
            upstream.insert(
                repo.name.clone(),
                score_repo(opts, repo, &source, (tool, version), &node, "upstream")?,
            );
        }
        patched.insert(
            repo.name.clone(),
            score_repo(
                opts,
                repo,
                &source,
                (&opts.tool, &patched_version),
                &node,
                "patched",
            )?,
        );
    }
    Ok(report(
        opts,
        &node,
        baseline
            .as_ref()
            .map(|(tool, version)| (*tool, version.as_str())),
        upstream.as_ref(),
        (&patched_version, &patched),
    ))
}

fn report(
    opts: &Options,
    node: &str,
    baseline: Option<(&Path, &str)>,
    upstream: Option<&Summaries>,
    (version, patched): (&str, &Summaries),
) -> String {
    let in_order = |summaries: &'_ Summaries| {
        opts.repos
            .iter()
            .map(|repo| summaries[&repo.name].clone())
            .collect::<Vec<_>>()
    };
    let mut out = format!("Node {node}, {} UTC\n", utc_date(SystemTime::now()));
    if let Some((tool, version)) = baseline {
        out += &format!("Upstream: {} ({version})\n", tool.display());
    }
    out += &format!("Patched: {} ({version})\n\n", opts.tool.display());
    let (upstream_list, patched_list) = (upstream.map(in_order), in_order(patched));
    out += &overall_line(upstream_list.as_deref(), &patched_list);
    out += &format!("\n\n{}\n\n", recall_table(&opts.repos, upstream, patched));
    if let Some(upstream) = upstream {
        out += &format!("{}\n\n", detail_table(&opts.repos, "Upstream", upstream));
    }
    out += &detail_table(&opts.repos, "Patched", patched);
    out.push('\n');
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_dropped_lock_is_free_whilst_a_copy_of_its_descriptor_is_open() {
        let work = tempfile::tempdir().unwrap();
        let held = super::lock(work.path()).unwrap();
        let _copy = held.0.try_clone().unwrap();
        drop(held);
        super::lock(work.path()).unwrap();
    }
}
