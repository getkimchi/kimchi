export function collectFixedErrorMessages(sourceText: string, fileName: string): string[]
export function collectFixedErrorMessagesFromTree(rootDir: string): Promise<string[]>
export function collectConsoleLogTexts(sourceText: string, fileName: string): string[][]
export function collectConsoleLogTextsFromTree(rootDir: string): Promise<string[][]>
/** The repository-relative paths, with forward slashes, of every shipped source file under `rootDir`, unique and sorted. Each starts with the name of `rootDir`'s last folder, for example "src/reporting/report.ts". */
export function collectSourceFilePaths(rootDir: string): Promise<string[]>
