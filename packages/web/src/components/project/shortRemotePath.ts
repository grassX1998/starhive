export function shortRemotePath(path: string, home: string | undefined): string {
  if (home !== undefined && (path === home || path.startsWith(`${home}/`))) {
    return path === home ? '~' : `~${path.slice(home.length)}`
  }
  return path
}
