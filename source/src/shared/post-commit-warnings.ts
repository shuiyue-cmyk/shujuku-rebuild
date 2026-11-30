
export interface TableUpdatePostCommitWarning_ACU {
    code: 'worldbook_sync_failed';
    message: string;
}

export function formatPostCommitWarnings_ACU(warnings?: readonly TableUpdatePostCommitWarning_ACU[] | null): string {
    return [...new Set((warnings || []).map(warning => warning.message))].join('\n');
}
