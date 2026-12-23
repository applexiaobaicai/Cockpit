const MAP: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', css: 'css', scss: 'scss', less: 'less', html: 'html', vue: 'html',
  md: 'markdown', yml: 'yaml', yaml: 'yaml', py: 'python', java: 'java', go: 'go',
  rs: 'rust', sh: 'shell', bash: 'shell', zsh: 'shell', sql: 'sql', xml: 'xml',
  toml: 'ini', ini: 'ini',
};

/** 根据文件扩展名推断 Monaco 语言 id */
export function langOf(file: string): string {
  const ext = (file.split('.').pop() || '').toLowerCase();
  return MAP[ext] || 'plaintext';
}
