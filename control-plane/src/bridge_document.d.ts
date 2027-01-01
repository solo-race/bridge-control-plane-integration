// Narrow projection of the validated Bridge document consumed by ServerConfig.
export function read_bridge_document(path: string): {
  repos: Array<{ repo_id: string; root: string; pi_project_id?: string }>;
  delegation_runner: { repos: string[]; state_id?: string; control_plane?: { executable: string } };
};
