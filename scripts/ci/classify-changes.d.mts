export interface ChangeLanes {
	code: boolean;
	reason: string;
}

export declare function isDocsOnlyPath(filePath: string): boolean;
export declare function classifyChanges(options: {
	eventName: string;
	changedFiles: readonly string[] | null;
}): ChangeLanes;
