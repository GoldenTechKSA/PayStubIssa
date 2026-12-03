/** '/configs/template-simple/paystub-config.xml' → 'template-simple'; null when the path has no template-<name> folder. */
export function templateKeyOf(configPath: string | undefined | null): string | null {
  const m = /(?:^|\/)(template-[a-z0-9-]+)\//.exec(configPath ?? '');
  return m ? m[1] : null;
}
