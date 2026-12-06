//! Chooses the donor worktree automatically: the indexed worktree whose index leaves clangd the fewest
//! TUs to reindex in the target.
//!
//! The count comes from the reindex prediction, run on the index the target would hold with each
//! candidate as donor. It therefore covers both a donor index that lacks shards and one whose shards
//! are stale for the target's files. When no candidate can be scored, the donor is the candidate whose
//! `HEAD` differs from the target's in the fewest files instead.

use std::cmp::Ordering;
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use rayon::iter::Either;
use rayon::prelude::*;

use super::index_relocation::{INDEX_RELATIVE_DIR, list_shards};
use super::reindex_prediction::{count_reindexed_tus, without_nested_main_files};
use super::target_prediction::TargetIndex;
use crate::git::GitRepo;
use crate::git::porcelain::WorktreeEntry;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DonorCandidate {
    /// Canonical worktree root.
    pub root: PathBuf,
    /// The root as `git worktree list` prints it, which may go through a symlink.
    pub listed_root: PathBuf,
    pub head: String,
    /// Files that differ between the candidate's and the target's `HEAD`.
    pub changed_files: usize,
    /// Listed first by `git worktree list`.
    pub is_main_worktree: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ScoredDonor {
    candidate: DonorCandidate,
    /// TUs clangd is predicted to reindex in the target with the candidate as donor.
    reindexed_tus: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DonorChoice {
    pub donor: DonorCandidate,
    /// Indexed worktrees the donor was chosen among, itself included.
    pub candidate_count: usize,
    pub basis: DonorChoiceBasis,
}

/// What made the donor win over the other indexed worktrees.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DonorChoiceBasis {
    /// The donor is the only indexed worktree.
    OnlyCandidate,
    /// The donor leaves clangd the fewest TUs to reindex.
    LeastReindexing,
    /// No candidate could be scored, and the donor's `HEAD` differs from the target's in the fewest files.
    FewestChangedFiles,
}

/// A candidate with the index the target would hold with it as donor.
struct CandidatePreview {
    candidate: DonorCandidate,
    target_index: TargetIndex,
}

/// A candidate whose target index could not be loaded, so it has no score.
struct ScoringFailure {
    root: PathBuf,
    error: anyhow::Error,
}

/// The candidates that could be scored, in their order, and those that could not.
struct CandidateScores {
    scored_donors: Vec<ScoredDonor>,
    failures: Vec<ScoringFailure>,
}

/// The worktree of `target_root`'s repository that holds a clangd index and leaves clangd the fewest TUs
/// to reindex in the target; `load_target_index` gives the index the target would hold with a candidate
/// as donor. A single indexed worktree is the donor without a prediction, and when no candidate can be
/// scored the donor is the one whose `HEAD` differs from `target_head` in the fewest files.
pub fn find_donor(
    target_root: &Path,
    target_head: &str,
    load_target_index: impl Fn(&DonorCandidate) -> Result<TargetIndex> + Sync,
) -> Result<DonorChoice> {
    let candidates = list_candidates(target_root, target_head)?;
    let Some(choice) = choose_donor(candidates, load_target_index) else {
        bail!(
            "no other worktree of {} has a clangd index in {INDEX_RELATIVE_DIR} and a HEAD that git can compare with the target's; pass --from DONOR_ROOT",
            target_root.display()
        );
    };
    Ok(choice)
}

/// The candidate with the fewest reindexed TUs, or with the fewest changed files when no candidate can be
/// scored; `None` without candidates.
fn choose_donor(
    mut candidates: Vec<DonorCandidate>,
    load_target_index: impl Fn(&DonorCandidate) -> Result<TargetIndex> + Sync,
) -> Option<DonorChoice> {
    let candidate_count = candidates.len();
    if candidate_count <= 1 {
        let donor = candidates.pop()?;
        log::info!("donor {}: the only indexed worktree", donor.root.display());
        return Some(DonorChoice { donor, candidate_count, basis: DonorChoiceBasis::OnlyCandidate });
    }
    let scores = score_candidates(&candidates, load_target_index);
    if let Some(scored_donor) = choose_least_reindexing(scores.scored_donors) {
        warn_skipped_candidates(&scores.failures);
        let root = scored_donor.candidate.root.display();
        log::info!(
            "donor {root}: {} TUs for clangd to index, the fewest of {candidate_count} indexed worktrees",
            scored_donor.reindexed_tus
        );
        return Some(DonorChoice { donor: scored_donor.candidate, candidate_count, basis: DonorChoiceBasis::LeastReindexing });
    }
    log::warn!(
        "cannot predict what clangd reindexes with any of the {candidate_count} indexed worktrees as donor ({}); choosing the one \
         whose HEAD differs from the target's in the fewest files",
        describe_failures(&scores.failures)
    );
    // Every one of the two or more candidates failed to score, so the list is not empty.
    let donor = choose_fewest_changed_files(candidates)?;
    log::info!("donor {}: {} files differ, the fewest of {candidate_count} indexed worktrees", donor.root.display(), donor.changed_files);
    Some(DonorChoice { donor, candidate_count, basis: DonorChoiceBasis::FewestChangedFiles })
}

/// Fewest reindexed TUs wins; ties go to the main worktree, then to the smallest path.
fn choose_least_reindexing(scored_donors: Vec<ScoredDonor>) -> Option<ScoredDonor> {
    scored_donors
        .into_iter()
        .min_by(|left, right| left.reindexed_tus.cmp(&right.reindexed_tus).then_with(|| break_tie(&left.candidate, &right.candidate)))
}

/// Fewest changed files wins; ties go to the main worktree, then to the smallest path.
fn choose_fewest_changed_files(candidates: Vec<DonorCandidate>) -> Option<DonorCandidate> {
    candidates.into_iter().min_by(|left, right| left.changed_files.cmp(&right.changed_files).then_with(|| break_tie(left, right)))
}

/// The main worktree first, then the smallest path.
fn break_tie(left: &DonorCandidate, right: &DonorCandidate) -> Ordering {
    right.is_main_worktree.cmp(&left.is_main_worktree).then_with(|| left.root.cmp(&right.root))
}

fn warn_skipped_candidates(failures: &[ScoringFailure]) {
    for ScoringFailure { root, error } in failures {
        log::warn!("skipping donor candidate {}: {error:#}", root.display());
    }
}

fn describe_failures(failures: &[ScoringFailure]) -> String {
    let descriptions: Vec<String> =
        failures.iter().map(|ScoringFailure { root, error }| format!("{}: {error:#}", root.display())).collect();
    descriptions.join("; ")
}

/// Scores every candidate against the same main files: those any candidate would give the target. A
/// candidate whose own compilation database or index lists only some of the target's TUs is thereby
/// charged for the others, instead of looking complete.
///
/// A candidate whose target index cannot be loaded is a failure instead. The candidates are scored in
/// parallel and returned in their order.
fn score_candidates(
    candidates: &[DonorCandidate],
    load_target_index: impl Fn(&DonorCandidate) -> Result<TargetIndex> + Sync,
) -> CandidateScores {
    let (previews, failures): (Vec<CandidatePreview>, Vec<ScoringFailure>) =
        candidates.par_iter().partition_map(|candidate| preview_candidate(candidate, &load_target_index));
    let known_main_files: BTreeSet<&Path> =
        previews.iter().flat_map(|preview| preview.target_index.main_files.iter().map(PathBuf::as_path)).collect();
    let scored_donors: Vec<ScoredDonor> = previews.par_iter().map(|preview| score_candidate(preview, &known_main_files)).collect();
    for ScoredDonor { candidate, reindexed_tus } in &scored_donors {
        let root = candidate.root.display();
        log::debug!("donor candidate {root}: {reindexed_tus} TUs for clangd to index, {} changed files", candidate.changed_files);
    }
    CandidateScores { scored_donors, failures }
}

fn preview_candidate(
    candidate: &DonorCandidate,
    load_target_index: &impl Fn(&DonorCandidate) -> Result<TargetIndex>,
) -> Either<CandidatePreview, ScoringFailure> {
    match load_target_index(candidate) {
        Ok(target_index) => Either::Left(CandidatePreview { candidate: candidate.clone(), target_index }),
        Err(error) => Either::Right(ScoringFailure { root: candidate.root.clone(), error }),
    }
}

fn score_candidate(preview: &CandidatePreview, known_main_files: &BTreeSet<&Path>) -> ScoredDonor {
    ScoredDonor {
        candidate: preview.candidate.clone(),
        reindexed_tus: count_candidate_reindexed_tus(&preview.target_index, known_main_files),
    }
}

/// The main files that own a stale file plus those without a shard, when clangd loads the main files
/// of `target_index` and then the rest of `known_main_files` in path order.
///
/// The index's own main files come first and in their own order, so the count equals the relocation's
/// prediction when no other candidate knows more main files.
fn count_candidate_reindexed_tus(target_index: &TargetIndex, known_main_files: &BTreeSet<&Path>) -> usize {
    let own_main_files: HashSet<&Path> = target_index.main_files.iter().map(PathBuf::as_path).collect();
    let other_main_files: Vec<PathBuf> =
        known_main_files.iter().filter(|file| !own_main_files.contains(*file)).map(|file| file.to_path_buf()).collect();
    let mut loaded_main_files = target_index.main_files.clone();
    loaded_main_files.extend(without_nested_main_files(other_main_files, &target_index.nested_dirs));
    count_reindexed_tus(&target_index.graph, &loaded_main_files)
}

/// The other live, indexed checkouts of `target_root`'s repository, in `git worktree list` order.
fn list_candidates(target_root: &Path, target_head: &str) -> Result<Vec<DonorCandidate>> {
    let git = GitRepo::new(target_root);
    let mut candidates = Vec::new();
    for (position, entry) in git.worktrees()?.iter().enumerate() {
        let is_main_worktree = position == 0;
        if let Some(candidate) = inspect_worktree(&git, entry, target_root, target_head, is_main_worktree) {
            candidates.push(candidate);
        }
    }
    Ok(candidates)
}

/// `None` (with the reason logged) unless the worktree is another live, indexed checkout.
fn inspect_worktree(
    git: &GitRepo,
    entry: &WorktreeEntry,
    target_root: &Path,
    target_head: &str,
    is_main_worktree: bool,
) -> Option<DonorCandidate> {
    if entry.is_bare || entry.is_prunable {
        return None;
    }
    let head = entry.head.as_ref()?;
    let root = fs::canonicalize(&entry.path).ok()?;
    let is_target = root == target_root;
    if is_target || !has_shards(&root) {
        return None;
    }
    let changed_files = match git.changed_files_between(head, target_head) {
        Ok(files) => files.len(),
        Err(error) => {
            log::warn!("skipping donor candidate {}: {error:#}", root.display());
            return None;
        }
    };
    Some(DonorCandidate { root, listed_root: entry.path.clone(), head: head.clone(), changed_files, is_main_worktree })
}

fn has_shards(worktree_root: &Path) -> bool {
    let index_dir = worktree_root.join(INDEX_RELATIVE_DIR);
    index_dir.is_dir() && list_shards(&index_dir).is_ok_and(|shards| !shards.is_empty())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use anyhow::Context;

    use super::*;
    use crate::format::digest::digest;
    use crate::format::shard::SUPPORTED_VERSIONS;
    use crate::relocate::reindex_prediction::{IncludeGraph, SourceNode};

    const TUS: [&str; 5] = ["tu0.cpp", "tu1.cpp", "tu2.cpp", "tu3.cpp", "tu4.cpp"];

    /// A target directory holding [`TUS`], each with its name as contents.
    struct TargetTree {
        temp: tempfile::TempDir,
    }

    impl TargetTree {
        fn new() -> TargetTree {
            let temp = tempfile::tempdir().unwrap();
            for tu in TUS {
                fs::write(temp.path().join(tu), tu).unwrap();
            }
            TargetTree { temp }
        }

        fn paths(&self, relative_paths: &[&str]) -> Vec<PathBuf> {
            relative_paths.iter().map(|relative_path| self.temp.path().join(relative_path)).collect()
        }

        /// An index with a shard of each of `fresh_tus` whose digest matches the file and of each of
        /// `stale_tus` whose digest does not, loaded through `main_files`.
        fn index(&self, fresh_tus: &[&str], stale_tus: &[&str], main_files: &[&str]) -> TargetIndex {
            let fresh_nodes = fresh_tus.iter().map(|tu| (self.temp.path().join(tu), tu_node(tu.as_bytes())));
            let stale_nodes = stale_tus.iter().map(|tu| (self.temp.path().join(tu), tu_node(b"contents at the donor's HEAD")));
            let graph = IncludeGraph { nodes: fresh_nodes.chain(stale_nodes).collect() };
            TargetIndex { graph, main_files: self.paths(main_files), has_cdb_main_files: true, nested_dirs: Vec::new() }
        }
    }

    fn tu_node(indexed_contents: &[u8]) -> SourceNode {
        SourceNode {
            is_tu: true,
            digest: digest(indexed_contents),
            includes: Vec::new(),
            format_version: SUPPORTED_VERSIONS[0],
            clangd_major: None,
        }
    }

    fn candidate(root: &str, changed_files: usize, is_main_worktree: bool) -> DonorCandidate {
        DonorCandidate {
            root: PathBuf::from(root),
            listed_root: PathBuf::from(root),
            head: "aaaa".to_string(),
            changed_files,
            is_main_worktree,
        }
    }

    fn scored_donor(root: &str, reindexed_tus: usize, is_main_worktree: bool) -> ScoredDonor {
        ScoredDonor { candidate: candidate(root, 0, is_main_worktree), reindexed_tus }
    }

    fn chosen_root(scored_donors: Vec<ScoredDonor>) -> Option<PathBuf> {
        choose_least_reindexing(scored_donors).map(|donor| donor.candidate.root)
    }

    /// The `(root, reindexed TUs)` of `candidates` scored with the target index that `indexes` holds for
    /// each root; a root without one fails to load.
    fn scores(candidates: Vec<DonorCandidate>, indexes: &HashMap<&str, TargetIndex>) -> Vec<(PathBuf, usize)> {
        let load_target_index =
            |candidate: &DonorCandidate| indexes.get(candidate.root.to_str().unwrap()).cloned().context("cannot read the index");
        let scored_donors = score_candidates(&candidates, load_target_index).scored_donors;
        scored_donors.into_iter().map(|donor| (donor.candidate.root, donor.reindexed_tus)).collect()
    }

    #[test]
    fn scores_partial_donor_at_target_head_above_complete_donor_with_changed_files() {
        let tree = TargetTree::new();
        let complete_index = tree.index(&TUS[..4], &TUS[4..], &TUS);
        let partial_index = tree.index(&TUS[..1], &[], &TUS);
        let candidates = vec![candidate("/x/main", 3, true), candidate("/x/partial", 0, false)];

        let scored_donors = score_candidates(&candidates, |candidate| {
            Ok(if candidate.is_main_worktree { complete_index.clone() } else { partial_index.clone() })
        })
        .scored_donors;
        let reindexed_tus: Vec<usize> = scored_donors.iter().map(|donor| donor.reindexed_tus).collect();

        assert_eq!(reindexed_tus, [1, 4]);
        assert_eq!(choose_least_reindexing(scored_donors).map(|donor| donor.candidate.root), Some(PathBuf::from("/x/main")));
    }

    #[test]
    fn charges_candidate_for_main_files_that_only_another_candidate_lists() {
        let tree = TargetTree::new();
        let indexes =
            HashMap::from([("/x/main", tree.index(&TUS[..4], &TUS[4..], &TUS)), ("/x/partial", tree.index(&TUS[..1], &[], &TUS[..1]))]);
        let candidates = vec![candidate("/x/main", 3, true), candidate("/x/partial", 0, false)];

        let scores = scores(candidates, &indexes);

        assert_eq!(scores, [(PathBuf::from("/x/main"), 1), (PathBuf::from("/x/partial"), 4)]);
    }

    #[test]
    fn never_charges_candidate_for_main_files_of_its_nested_project() {
        let tree = TargetTree::new();
        fs::create_dir(tree.temp.path().join("build")).unwrap();
        fs::write(tree.temp.path().join("build/gen.cpp"), "generated").unwrap();
        let nested_index = TargetIndex { nested_dirs: tree.paths(&["build"]), ..tree.index(&TUS, &[], &TUS) };
        let flat_index = tree.index(&TUS, &[], &["tu0.cpp", "build/gen.cpp"]);
        let indexes = HashMap::from([("/x/nested", nested_index), ("/x/flat", flat_index)]);
        let candidates = vec![candidate("/x/nested", 0, false), candidate("/x/flat", 0, false)];

        let scores = scores(candidates, &indexes);

        assert_eq!(scores, [(PathBuf::from("/x/nested"), 0), (PathBuf::from("/x/flat"), 1)]);
    }

    #[test]
    fn skips_candidate_whose_target_index_fails_to_load() {
        let tree = TargetTree::new();
        let indexes = HashMap::from([("/x/b", tree.index(&TUS, &[], &TUS))]);
        let candidates = vec![candidate("/x/a", 0, false), candidate("/x/b", 2, false)];

        let scores = scores(candidates, &indexes);

        assert_eq!(scores, [(PathBuf::from("/x/b"), 0)]);
    }

    #[test]
    fn chooses_fewest_reindexed_tus() {
        let scored_donors = vec![scored_donor("/x/main", 9, true), scored_donor("/x/b", 2, false), scored_donor("/x/a", 5, false)];

        assert_eq!(chosen_root(scored_donors), Some(PathBuf::from("/x/b")));
    }

    #[test]
    fn prefers_main_worktree_on_tie() {
        let scored_donors = vec![scored_donor("/x/a", 3, false), scored_donor("/x/main", 3, true)];

        assert_eq!(chosen_root(scored_donors), Some(PathBuf::from("/x/main")));
    }

    #[test]
    fn prefers_smaller_path_on_tie_between_linked_worktrees() {
        let scored_donors = vec![scored_donor("/x/main", 7, true), scored_donor("/x/c", 1, false), scored_donor("/x/b", 1, false)];

        assert_eq!(chosen_root(scored_donors), Some(PathBuf::from("/x/b")));
    }

    #[test]
    fn chooses_nothing_without_candidates() {
        assert_eq!(chosen_root(Vec::new()), None);
    }

    fn fail_to_load(_candidate: &DonorCandidate) -> Result<TargetIndex> {
        anyhow::bail!("cannot read the target's index")
    }

    #[test]
    fn falls_back_to_fewest_changed_files_when_no_candidate_can_be_scored() {
        let candidates = vec![candidate("/x/main", 3, true), candidate("/x/b", 1, false), candidate("/x/a", 2, false)];

        let choice = choose_donor(candidates, fail_to_load);

        let expected_choice =
            DonorChoice { donor: candidate("/x/b", 1, false), candidate_count: 3, basis: DonorChoiceBasis::FewestChangedFiles };
        assert_eq!(choice, Some(expected_choice));
    }

    #[test]
    fn fallback_prefers_main_worktree_then_smaller_path_on_tie() {
        let with_main = vec![candidate("/x/a", 1, false), candidate("/x/main", 1, true)];
        let without_main = vec![candidate("/x/c", 1, false), candidate("/x/b", 1, false)];

        let main_choice = choose_donor(with_main, fail_to_load);
        let linked_choice = choose_donor(without_main, fail_to_load);

        assert_eq!(main_choice.map(|choice| choice.donor.root), Some(PathBuf::from("/x/main")));
        assert_eq!(linked_choice.map(|choice| choice.donor.root), Some(PathBuf::from("/x/b")));
    }

    #[test]
    fn chooses_among_scored_candidates_when_others_cannot_be_scored() {
        let tree = TargetTree::new();
        let indexes = HashMap::from([("/x/b", tree.index(&TUS, &[], &TUS))]);
        let candidates = vec![candidate("/x/a", 0, false), candidate("/x/b", 2, false)];

        let choice =
            choose_donor(candidates, |candidate| indexes.get(candidate.root.to_str().unwrap()).cloned().context("cannot read the index"));

        let expected_choice =
            DonorChoice { donor: candidate("/x/b", 2, false), candidate_count: 2, basis: DonorChoiceBasis::LeastReindexing };
        assert_eq!(choice, Some(expected_choice));
    }

    #[test]
    fn finds_no_donor_without_candidates() {
        assert_eq!(choose_donor(Vec::new(), fail_to_load), None);
    }
}
