/** Canonical camelCase method names for the memory contract (checked against Rust/golden). */
export const MEMORY_USE_CASES = ['ingest', 'recall', 'remember', 'govern', 'transfer', 'maintain'] as const;
export const MEMORY_ADMINISTRATION_METHODS = ['status', 'query', 'review', 'manageSkills', 'manageControl', 'inspectAudit'] as const;
export const MEDIA_USE_CASES = ['open', 'overview', 'search', 'read', 'inspect'] as const;
export const MEDIA_ADMINISTRATION_METHODS = ['runtime', 'index', 'analyze', 'maintain', 'music', 'inspectDelivery'] as const;
export const RECONNAISSANCE_METHODS = ['ensure', 'snapshot', 'cancel'] as const;
