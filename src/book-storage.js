import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function writeAtomic(path, contents, { createOnly = false } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents);
    if (createOnly) {
      // Publish a complete checkpoint without replacing a concurrent writer's checkpoint.
      await link(temporary, path);
    } else {
      await rename(temporary, path);
    }
    return true;
  } catch (error) {
    if (createOnly && error.code === 'EEXIST') return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readOptional(path, encoding) {
  try {
    return await readFile(path, encoding);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function readJson(path, contents) {
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`Повреждён JSON: ${path}`, { cause: error });
  }
}

export async function createBookFolder(root) {
  await mkdir(root, { recursive: true });
  const entries = await readdir(root);
  let id = entries.reduce((largest, entry) => {
    const number = Number(entry);
    return /^[1-9]\d*$/u.test(entry) && Number.isSafeInteger(number)
      ? Math.max(largest, number) : largest;
  }, 0);

  while (id < Number.MAX_SAFE_INTEGER) {
    const folder = join(root, String(++id));
    try {
      await mkdir(folder);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      continue;
    }
    await mkdir(join(folder, '.state'));
    return { id, folder };
  }
  throw new Error(`Не удалось выделить номер книги: ${root}`);
}
