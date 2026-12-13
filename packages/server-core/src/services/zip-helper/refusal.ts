/**
 * Typed refusal for ZIP staging. The message always names the attachment and,
 * where one applies, the member and the limit that refused it.
 */
export type ZipRefusalCode =
  | 'empty'
  | 'unsafe_member'
  | 'link_or_special'
  | 'limit'
  | 'unreadable'
  | 'invalid'
  | 'confinement_unavailable'
  | 'disabled'
  | 'timeout'
  | 'cancelled'
  | 'helper_failed';

export interface ZipRefusal {
  code: ZipRefusalCode;
  archive: string;
  limit?: { name: string; value: number };
  detail: string;
  message: string;
}

const limitPatterns: [RegExp, string][] = [
  [/ZIP depth limit \((\d+)\)/, 'depth'],
  [/count limit \((\d+)\)/, 'members'],
  [/total byte limit \((\d+)(?: remaining)?\)/, 'totalBytes'],
  [/member byte limit \((\d+)\)/, 'memberBytes'],
  [/input byte limit \((\d+)\)/, 'inputBytes'],
  [/ratio limit \((\d+)\)/, 'ratio'],
];

function codeFor(detail: string): Pick<ZipRefusal, 'code' | 'limit'> {
  for (const [pattern, name] of limitPatterns) {
    const match = pattern.exec(detail);
    if (match) return { code: 'limit', limit: { name, value: Number(match[1]) } };
  }
  if (/contains no files/.test(detail)) return { code: 'empty' };
  if (/unsafe member path|ambiguous member path/.test(detail)) return { code: 'unsafe_member' };
  if (/link or special file/.test(detail)) return { code: 'link_or_special' };
  if (/encrypted|unsupported|end record missing/.test(detail)) return { code: 'unreadable' };
  return { code: 'invalid' };
}

const advice: Record<ZipRefusalCode, string> = {
  empty: 'The ZIP holds no files.',
  unsafe_member: 'A member path is absolute, climbs out with "..", names a drive, or holds a NUL. Re-create the ZIP with relative paths.',
  link_or_special: 'A member is a link or special file. Re-create the ZIP without links.',
  limit: 'The ZIP exceeds a staging limit. Split it or raise the limit in settings.',
  unreadable: 'The ZIP is encrypted, split, or uses an unsupported format. It was kept as one file and not opened. Re-create it without a password using a standard ZIP tool.',
  invalid: 'The ZIP is damaged or inconsistent. It was kept as one file and not opened.',
  confinement_unavailable: 'ZIP files are not expanded here because no operating-system sandbox is available. The ZIP was kept as one file.',
  disabled: 'ZIP expansion is off in this workspace\'s settings. The ZIP was kept as one file.',
  timeout: 'Expanding the ZIP took too long and was stopped.',
  cancelled: 'Expanding the ZIP was stopped because the turn was stopped.',
  helper_failed: 'The ZIP expander stopped unexpectedly.',
};

export function zipRefusal(archive: string, detail: string, forced?: ZipRefusalCode): ZipRefusal {
  const { code, limit } = forced ? { code: forced, limit: undefined } : codeFor(detail);
  const limitText = limit ? ` Limit: ${limit.name} = ${limit.value}.` : '';
  return {
    code,
    archive,
    limit,
    detail,
    message: `${archive} was not expanded: ${detail}.${limitText} ${advice[code]} The original attachment is unchanged.`,
  };
}
