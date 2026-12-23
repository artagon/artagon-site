// LAYOUT-13: share clamp recognition with the non-change scratch negative control.
export interface ClampFinding {
  file: string;
  line: number;
  match: string;
}

export function findInvalidClamps(body: string, rel: string): ClampFinding[] {
  let stripped = body.replace(/\/\*[\s\S]*?\*\//g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
  if (rel.endsWith(".astro") || rel.endsWith(".tsx") || rel.endsWith(".jsx")) {
    // F-46: preserve URL schemes like `https://` while stripping line comments.
    stripped = stripped.replace(/(^|[^:])(\/\/[^\n]*)/g, (_m, prefix: string, comment: string) =>
      `${prefix}${comment.replace(/./g, " ")}`,
    );
  }
  const findings: ClampFinding[] = [];
  const re = /clamp\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const args = m[1]!.split(",");
    for (const arg of args) {
      const trimmed = arg.trim();
      if (/^\s*calc\(/i.test(trimmed)) continue;
      // F-46: ignore hyphens inside CSS custom property names (`var(--fs-min)`).
      const normalized = trimmed.replace(/--[a-z0-9-]+/gi, "PROP");
      if (
        /([a-z0-9)%])\s*\+\s*([a-z0-9.(])/i.test(normalized) ||
        /([0-9)%])\s*-\s*([0-9.(a-z])/i.test(normalized) ||
        /\s-\s/.test(normalized)
      ) {
        const before = stripped.slice(0, m.index);
        const line = before.split("\n").length;
        findings.push({ file: rel, line, match: m[0] });
        break;
      }
    }
  }
  return findings;
}
