/**
 * Which tools only observe. Few cells annotate their tools, so the rest are listed here; anything
 * unlisted counts as mutating (confirmation in the console, denied to read-only tokens).
 */
const READ_ONLY_TOOLS: Record<string, string> = {
  __runtime__: 'hela.pipe hela.catalog.list hela.catalog.search hela.agent.plan hela.update.check',
  'hela-mitosis': 'list_mcp_servers analyze_tools generate_route_suggestions get_tool_chain_analysis search_instructions '
    + 'load_instruction get_current_time convert_time get_prompt search_prompts get_resource_set search_resource_sets '
    + 'validate_tool_chain analyze_tool_chain_performance workflow_status list_skills search_skills get_skill',
  'hela-genome': 'query_data read_graph read_graph_stream search_nodes open_node get_file_context get_timeline list_missions '
    + 'get_session_context inspect_untrusted_text search_priors',
  'hela-membrane': 'read_file get_file_info list_directory find_files search_in_files compare_files get_directory_size '
    + 'verify_dataset_integrity',
  'hela-nucleus': 'terminal_session_list',
  'hela-ribosome': 'session_read session_info session_list agent_list agent_info',
  'hela-enzyme': 'content_sentiment_analysis keyword_extraction citation_formatter content_deduplication archive_org_search '
    + 'google_search multi_site_search academic_search fact_checker search_trends wikipedia_search wikipedia_get '
    + 'wikipedia_random wikipedia_page_languages wikipedia_get_pages_in_category',
  'hela-cytosol': 'browser_list_tabs browser_list_sessions browser_intercept_list',
  'hela-phenotype': 'list_options validate_combo get_reference brand_list list_themes detect_genre evaluate_style '
    + 'get_cross_cutting_rules list_installed_skills list_ellis_ui_designs get_ellis_ui_template',
  'hela-plastid': 'get_agent_instructions get_api_docs get_modeling_patterns get_blender_helpers',
};

const READ_ONLY = new Map(Object.entries(READ_ONLY_TOOLS).map(([cell, names]) => [cell, new Set(names.split(' '))]));

export function isReadOnlyTool(
  cell: string,
  realName: string,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): boolean {
  if (annotations?.destructiveHint === true) return false;
  if (annotations?.readOnlyHint === true) return true;
  return READ_ONLY.get(cell)?.has(realName) ?? false;
}
