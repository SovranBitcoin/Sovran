import * as FileSystem from 'expo-file-system/legacy';

/** An unreadable directory must fail preflight or report an incomplete deletion. */
export async function sqliteFiles(): Promise<string[]> {
  const directory = `${FileSystem.documentDirectory}SQLite/`;
  if (!(await FileSystem.getInfoAsync(directory)).exists) return [];
  return FileSystem.readDirectoryAsync(directory);
}

export function numberedJournalSuffixes(files: string[], dbName: string): string[] {
  return files.flatMap((file) => {
    const match = /^(coco(?:-\d+)?\.db)(\.pre-v2-(?:wal|shm)\.unfinished\.[1-9]\d*)$/.exec(file);
    return match?.[1] === dbName ? [match[2]] : [];
  });
}
