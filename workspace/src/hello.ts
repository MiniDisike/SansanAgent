/** Placeholder for later occupancy writes. Two specialists should be able to
 * occupy separate functions in this file without last-write-wins clobber. */

export function greet(name: string): string {
  const trimmed /* pipeline work */ = name.trim();
  return `hello, ${trimmed}`;
}

export function farewell(name: string): string {
  const trimmed = name.trim();
  return `goodbye, ${trimmed}`;
}
