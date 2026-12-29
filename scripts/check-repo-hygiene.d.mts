export declare const MAX_TRACKED_BLOB_BYTES: number;

export interface RepoHygieneResult {
	totalFiles: number;
	caseCollisions: Array<[string, string]>;
	crlfFiles: string[];
	oversizedFiles: Array<{ file: string; bytes: number }>;
}

export declare function checkRepoHygiene(rootDir: string): RepoHygieneResult;
