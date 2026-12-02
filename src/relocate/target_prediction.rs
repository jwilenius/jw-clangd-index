//! Predicts what clangd reindexes in the target of a relocation: gathers the index the target holds and
//! the main files clangd loads there, then walks them with [`predict_reindex`].

use std::collections::HashSet;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use anyhow::Result;

use super::cdb_relocation::{CDB_RELATIVE_PATHS, CdbOutcome, find_cdb};
use super::index_relocation::{INDEX_RELATIVE_DIR, list_shards};
use super::path_map::PathMap;
use super::reindex_prediction::{
    IncludeGraph, ReindexPrediction, graph_string_map_probing, graph_tus, load_cdb_main_files, load_external_nodes, load_include_graph,
    load_nested_project_nodes, predict_reindex, without_nested_main_files,
};
use super::shard_relocation::shard_file_name;

pub struct TargetPredictionRequest<'a> {
    pub donor_root: &'a Path,
    pub target_root: &'a Path,
    /// Maps the donor's paths to the target's.
    pub path_map: &'a PathMap,
    /// What the relocation did, or in a dry run would do, with the compilation database.
    pub cdb: &'a CdbOutcome,
    /// The files deleted in the target, whose shards the relocation skips.
    pub deleted_files: &'a HashSet<PathBuf>,
    /// True when the relocation wrote nothing, so the target does not hold the index and database yet.
    pub is_dry_run: bool,
    /// True when the relocation replaces the shards the target holds already, instead of keeping them.
    pub is_overwrite: bool,
    /// clangd's index of the files outside every project; `None` when unknown, so such files count as
    /// having no shard.
    pub user_index_dir: Option<&'a Path>,
}

#[derive(Clone, Debug)]
pub struct TargetPrediction {
    pub reindex: ReindexPrediction,
    /// False when no usable compilation database lists the main files, so the prediction walks the TUs
    /// of the index and holds only once the target has a database.
    pub has_cdb_main_files: bool,
}

/// What clangd loads in the target: the index the target holds, or would hold after a dry run, and the
/// main files whose include graphs it walks.
#[derive(Clone, Debug)]
pub struct TargetIndex {
    pub graph: IncludeGraph,
    /// In the order clangd loads them, without those under `nested_dirs`.
    pub main_files: Vec<PathBuf>,
    /// False when no usable compilation database lists the main files, so they are the TUs of `graph`.
    pub has_cdb_main_files: bool,
    /// The directories under the target root that clangd treats as projects of their own.
    pub nested_dirs: Vec<PathBuf>,
}

/// A compilation database listing the target's main files, and the mapping its paths still need
/// (`None` when they are the target's already).
struct MainFileSource<'a> {
    cdb_path: PathBuf,
    path_map: Option<&'a PathMap>,
}

/// The main files clangd loads, and whether a compilation database listed them.
struct MainFiles {
    paths: Vec<PathBuf>,
    is_from_cdb: bool,
}

pub fn predict_target_reindex(request: &TargetPredictionRequest) -> Result<TargetPrediction> {
    let index = load_target_index(request)?;
    Ok(TargetPrediction { reindex: predict_reindex(&index.graph, &index.main_files), has_cdb_main_files: index.has_cdb_main_files })
}

pub fn load_target_index(request: &TargetPredictionRequest) -> Result<TargetIndex> {
    let nested_dirs = nested_project_dirs(request.target_root, target_cdb_path(request.cdb, request.target_root).as_deref());
    let mut graph = load_target_graph(request)?;
    for nested_dir in &nested_dirs {
        load_nested_project_nodes(&mut graph, nested_dir)?;
    }
    if let Some(user_index_dir) = request.user_index_dir {
        let external_nodes = load_external_nodes(&graph, request.target_root, user_index_dir)?;
        graph.nodes.extend(external_nodes);
    }
    let main_files = load_main_files(find_main_file_source(request), &graph);
    let governed_main_files = without_nested_main_files(main_files.paths, &nested_dirs);
    Ok(TargetIndex { graph, main_files: governed_main_files, has_cdb_main_files: main_files.is_from_cdb, nested_dirs })
}

/// The main files of `source`, or the TUs of `graph` when there is no usable compilation database.
fn load_main_files(source: Option<MainFileSource>, graph: &IncludeGraph) -> MainFiles {
    let Some(source) = source else {
        return MainFiles { paths: graph_tus(graph), is_from_cdb: false };
    };
    match load_cdb_main_files(&source.cdb_path, source.path_map, graph_string_map_probing(graph)) {
        Ok(paths) => MainFiles { paths, is_from_cdb: true },
        Err(error) => {
            log::warn!("predicting from the TUs in the index instead: {error:#}");
            MainFiles { paths: graph_tus(graph), is_from_cdb: false }
        }
    }
}

/// The directories under `target_root` that clangd treats as projects of their own: the parents other
/// than the root of [`CDB_RELATIVE_PATHS`], such as an in-tree `build/`, that hold a compilation
/// database or will hold `target_cdb_path`.
fn nested_project_dirs(target_root: &Path, target_cdb_path: Option<&Path>) -> Vec<PathBuf> {
    let cdb_paths = CDB_RELATIVE_PATHS.iter().map(|relative_path| target_root.join(relative_path));
    let nested_cdb_paths = cdb_paths.filter(|cdb_path| cdb_path.parent() != Some(target_root));
    let present_cdb_paths = nested_cdb_paths.filter(|cdb_path| cdb_path.is_file() || Some(cdb_path.as_path()) == target_cdb_path);
    present_cdb_paths.filter_map(|cdb_path| cdb_path.parent().map(Path::to_path_buf)).collect()
}

/// After a real run the target's shards form the graph. A dry run wrote none, so the graph is what a
/// real run would leave: the donor's shards with paths mapped, without those of deleted files, and
/// the shards the target holds already, which the donor's replace only when `is_overwrite`.
fn load_target_graph(request: &TargetPredictionRequest) -> Result<IncludeGraph> {
    let target_index_dir = request.target_root.join(INDEX_RELATIVE_DIR);
    let identity_map = PathMap::new(&[])?;
    if !request.is_dry_run {
        return load_include_graph(&target_index_dir, &identity_map);
    }
    let mut donor_graph = load_include_graph(&request.donor_root.join(INDEX_RELATIVE_DIR), request.path_map)?;
    donor_graph.nodes.retain(|path, _| !request.deleted_files.contains(path));
    if !target_index_dir.is_dir() {
        return Ok(donor_graph);
    }
    if !request.is_overwrite {
        drop_held_nodes(&mut donor_graph, &target_index_dir)?;
    }
    let mut graph = load_include_graph(&target_index_dir, &identity_map)?;
    graph.nodes.extend(donor_graph.nodes);
    Ok(graph)
}

/// Drops the nodes whose shard file `target_index_dir` holds: a run that keeps existing shards leaves
/// such a file alone, even one clangd cannot read.
fn drop_held_nodes(donor_graph: &mut IncludeGraph, target_index_dir: &Path) -> Result<()> {
    let held_shards = list_shards(target_index_dir)?;
    let held_names: HashSet<&OsStr> = held_shards.iter().filter_map(|shard| shard.file_name()).collect();
    donor_graph.nodes.retain(|path, _| !held_names.contains(shard_file_name(path.as_os_str().as_bytes()).as_os_str()));
    Ok(())
}

/// The compilation database clangd will read in the target; in a dry run that writes one, the donor's
/// with paths still to map. `None` when the target has none.
fn find_main_file_source<'a>(request: &TargetPredictionRequest<'a>) -> Option<MainFileSource<'a>> {
    let is_unwritten_cdb = request.is_dry_run && matches!(request.cdb, CdbOutcome::Written(_));
    if is_unwritten_cdb {
        return find_cdb(request.donor_root)
            .map(|relative_path| MainFileSource { cdb_path: request.donor_root.join(relative_path), path_map: Some(request.path_map) });
    }
    target_cdb_path(request.cdb, request.target_root).map(|cdb_path| MainFileSource { cdb_path, path_map: None })
}

/// The compilation database the target has, or will have once a dry run's database is written.
fn target_cdb_path(cdb: &CdbOutcome, target_root: &Path) -> Option<PathBuf> {
    match cdb {
        CdbOutcome::Written(cdb_path) | CdbOutcome::KeptExisting(cdb_path) => Some(cdb_path.clone()),
        CdbOutcome::NotRequested { is_target_cdb_present: true }
        | CdbOutcome::DonorCdbMissing
        | CdbOutcome::SkippedLink { .. }
        | CdbOutcome::KeptTracked(_)
        | CdbOutcome::Failed { .. } => find_cdb(target_root).map(|relative_path| target_root.join(relative_path)),
        CdbOutcome::NotRequested { is_target_cdb_present: false } => None,
    }
}
