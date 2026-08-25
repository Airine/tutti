export function remoteUrlPathHasUnsafeEncoding(pathname: string): boolean {
  for (const encodedSegment of pathname.split("/")) {
    if (!encodedSegment) {
      continue;
    }
    let segment: string;
    try {
      segment = decodeURIComponent(encodedSegment);
    } catch {
      return true;
    }
    // Do not guess how a Gateway, reverse proxy, and downstream daemon divide
    // decoding responsibility. A remaining percent octet, dot segment, or
    // encoded separator could be reinterpreted outside the assignment route by
    // a later layer.
    if (
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      /%[0-9A-Fa-f]{2}/u.test(segment) ||
      containsASCIIControlCharacter(segment)
    ) {
      return true;
    }
  }
  return false;
}

export function remoteUrlHasUnsafePath(value: string): boolean {
  const match =
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(?<pathname>\/[^?#]*)?(?:[?#]|$)/u.exec(
      value
    );
  if (!match) {
    return true;
  }
  return remoteUrlPathHasUnsafeEncoding(match.groups?.pathname ?? "/");
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}
