// Минимальный загрузчик .env без зависимостей (формат KEY=VALUE, # — комментарии).
import { readFileSync } from 'node:fs';

export function parseDotEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    out[m[1]] = value;
  }
  return out;
}

/** Читает .env (если есть) и дополняет env, не перезаписывая уже заданные переменные. */
export function loadDotEnv(path = '.env', env = process.env) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return env;
    throw err;
  }
  for (const [k, v] of Object.entries(parseDotEnv(text))) {
    if (env[k] === undefined) env[k] = v;
  }
  return env;
}
