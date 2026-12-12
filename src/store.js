// Файловое хранилище токенов порталов: member_id -> запись портала.
// Простое решение для одного процесса. Файл содержит секреты (токены) — права 0600, в git не попадает.
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

export function createFileStore(file) {
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      cache = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      cache = {};
    }
    return cache;
  }

  function persist() {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }

  return {
    get(memberId) {
      return load()[memberId] ?? null;
    },
    list() {
      return Object.values(load());
    },
    findByDomain(domain) {
      const d = String(domain || '').toLowerCase();
      return Object.values(load()).find((p) => p.domain.toLowerCase() === d) ?? null;
    },
    /** Удаляет запись портала (ONAPPUNINSTALL). */
    remove(memberId) {
      const data = load();
      const had = Object.hasOwn(data, memberId);
      delete data[memberId];
      if (had) persist();
      return had;
    },
    /** Объединяет поля с существующей записью и сохраняет. */
    save(memberId, fields) {
      const data = load();
      data[memberId] = { ...(data[memberId] || {}), ...fields, member_id: memberId };
      persist();
      return data[memberId];
    },
  };
}

/** In-memory реализация с тем же интерфейсом (для тестов). */
export function createMemoryStore(initial = {}) {
  const data = structuredClone(initial);
  return {
    get: (id) => data[id] ?? null,
    list: () => Object.values(data),
    findByDomain: (domain) =>
      Object.values(data).find((p) => p.domain.toLowerCase() === String(domain).toLowerCase()) ?? null,
    save(id, fields) {
      data[id] = { ...(data[id] || {}), ...fields, member_id: id };
      return data[id];
    },
    remove(id) {
      const had = Object.hasOwn(data, id);
      delete data[id];
      return had;
    },
  };
}

/** Сравнение секретов за постоянное время. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * Проверка application_token входящего запроса по сохранённому эталону портала.
 * Портал ищется по auth.member_id, а если его нет в запросе — по auth.domain.
 * @returns {object|null} запись портала или null, если проверка не пройдена
 */
export function verifyApplicationToken(store, auth) {
  if (!auth || typeof auth !== 'object') return null;
  const portal = auth.member_id ? store.get(String(auth.member_id)) : store.findByDomain(auth.domain);
  if (!portal) return null;
  return safeEqual(portal.application_token, auth.application_token) ? portal : null;
}
