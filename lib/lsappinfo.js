export function parseLsappinfo(text) {
  const s = String(text || "");
  const pick = (...res) => { for (const re of res) { const m = re.exec(s); if (m && m[1] && m[1] !== "[ NULL ]") return m[1]; } return null; };
  const pid = Number(pick(/"pid"\s*=\s*(\d+)/, /\bpid\s*=\s*(\d+)/)) || null;
  return {
    bundle_id: pick(/"CFBundleIdentifier"\s*=\s*"([^"]*)"/, /\bbundleID\s*=\s*"([^"]*)"/i),
    name: pick(/"LSDisplayName"\s*=\s*"([^"]*)"/, /^\s*"([^"]+)"\s+ASN:/m),
    pid,
  };
}
export const firstAsn = (text) => (/(ASN:0x[0-9a-f]+-0x[0-9a-f]+)/i.exec(String(text || "")) || [])[1] || null;
