#!/usr/bin/env node
/* global __dirname */
/**
 * Refreshes assets/icons/generated.json from the Iconify registry in
 * assets/icons/index.tsx and locally authored internal SVGs.
 * Run explicitly with: node scripts/regenerate-icons.js
 */

const path = require('path');
const fs = require('fs');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'icons', 'index.tsx');
const INTERNAL_DIR = path.join(ROOT, 'assets', 'icons', 'internal');
const OUT_DIR = path.join(ROOT, 'assets', 'icons');
const OUT_FILE = path.join(OUT_DIR, 'generated.json');
const API_BASE = 'https://api.iconify.design';
const CHUNK_MAX_URL_LENGTH = 3500; // leave margin under typical 4 KB URL caps

function extractIcons() {
  const content = fs.readFileSync(SRC, 'utf-8');
  const sourceFile = ts.createSourceFile(
    SRC,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let iconsInitializer = null;

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;

    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === 'icons') {
        iconsInitializer = declaration.initializer;
        break;
      }
    }
    if (iconsInitializer) break;
  }

  if (!iconsInitializer || !ts.isArrayLiteralExpression(iconsInitializer)) {
    throw new Error('Could not find icons array in assets/icons/index.tsx');
  }

  const names = iconsInitializer.elements
    .filter((element) => ts.isStringLiteralLike(element))
    .map((element) => element.text);
  return Array.from(new Set(names));
}

function groupByPrefix(icons) {
  const byPrefix = new Map();
  for (const icon of icons) {
    const [prefix, name] = icon.split(':');
    if (!prefix || !name) {
      console.warn(`Skipping invalid icon name: ${icon}`);
      continue;
    }
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
    byPrefix.get(prefix).push(name);
  }
  return byPrefix;
}

function chunkByUrlLength(names, urlPrefix) {
  // `urlPrefix` approximates the static part of the request URL so we chunk
  // names before the full URL grows past API gateway limits.
  const chunks = [];
  let current = [];
  let currentLen = urlPrefix.length;
  for (const name of names) {
    const added = name.length + 1; // +1 for comma
    if (current.length > 0 && currentLen + added > CHUNK_MAX_URL_LENGTH) {
      chunks.push(current);
      current = [];
      currentLen = urlPrefix.length;
    }
    current.push(name);
    currentLen += added;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The fields that place an icon's box. */
const BOX = ['left', 'top', 'width', 'height'];

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isOptional = (value, check) => value === undefined || check(value);
const isOffset = (value) => typeof value === 'number' && Number.isFinite(value);
const isDimension = (value) => isOffset(value) && value > 0;

/** The box and transform fields an Iconify icon or alias may carry. */
function hasIconProps(entry) {
  return (
    isObject(entry) &&
    isOptional(entry.left, isOffset) &&
    isOptional(entry.top, isOffset) &&
    isOptional(entry.width, isDimension) &&
    isOptional(entry.height, isDimension) &&
    isOptional(entry.rotate, Number.isInteger) &&
    isOptional(entry.hFlip, (flip) => typeof flip === 'boolean') &&
    isOptional(entry.vFlip, (flip) => typeof flip === 'boolean')
  );
}

/** Check an Iconify icon-set reply before any of it reaches generated.json. */
function parseIconSet(reply, prefix) {
  const fail = (what) => {
    throw new Error(`[${prefix}] malformed API reply: ${what}`);
  };
  if (!isObject(reply)) fail('not an object');
  if (!hasIconProps(reply)) fail('box');
  const icons = reply.icons ?? {};
  const aliases = reply.aliases ?? {};
  if (!isObject(icons) || !isObject(aliases)) fail('icons or aliases');
  for (const [name, icon] of Object.entries(icons)) {
    if (!hasIconProps(icon) || typeof icon.body !== 'string') fail(`icon ${name}`);
  }
  for (const [name, alias] of Object.entries(aliases)) {
    // An alias takes its body from its parent; it never carries one.
    if (!hasIconProps(alias) || typeof alias.parent !== 'string' || 'body' in alias) {
      fail(`alias ${name}`);
    }
  }
  const notFound = reply.not_found ?? [];
  if (!Array.isArray(notFound) || notFound.some((n) => typeof n !== 'string')) fail('not_found');
  const { left, top, width, height } = reply;
  return { left, top, width, height, icons, aliases, notFound };
}

async function fetchPrefix(prefix, names) {
  const urlPrefix = `${API_BASE}/${prefix}.json?icons=`;
  const chunks = chunkByUrlLength(names, urlPrefix);
  const merged = { icons: {}, aliases: {} };

  for (const chunk of chunks) {
    const url = `${urlPrefix}${chunk.join(',')}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      console.warn(`[${prefix}] HTTP ${res.status} for ${chunk.length} icons`);
      continue;
    }
    const body = parseIconSet(await res.json(), prefix);
    for (const key of BOX) if (body[key] != null) merged[key] = body[key];
    Object.assign(merged.icons, body.icons);
    Object.assign(merged.aliases, body.aliases);
    if (body.notFound.length > 0) {
      console.warn(`[${prefix}] not found: ${body.notFound.join(', ')}`);
    }
  }
  return merged;
}

/** An icon, or an alias merged onto its parent as Iconify merges them: its
 *  own box fields win, quarter turns add up and flips cancel in pairs. */
function resolveIcon(collection, name, seen = new Set()) {
  if (collection.icons[name]) return collection.icons[name];
  if (seen.has(name)) return null; // cycle guard
  seen.add(name);
  const alias = collection.aliases[name];
  if (!alias) return null;
  const parent = resolveIcon(collection, alias.parent, seen);
  if (!parent) return null;
  const merged = {
    ...parent,
    rotate: (parent.rotate ?? 0) + (alias.rotate ?? 0),
    hFlip: Boolean(parent.hFlip) !== Boolean(alias.hFlip),
    vFlip: Boolean(parent.vFlip) !== Boolean(alias.vFlip),
  };
  for (const key of BOX) if (alias[key] !== undefined) merged[key] = alias[key];
  return merged;
}

/** Bake an icon's flips and rotation into its body, as Iconify's iconToSVG
 *  does: flip, then turn about the box's centre; a flip moves the box to the
 *  origin and a quarter turn swaps its sides. */
function transformIcon(icon, box) {
  let { left, top, width, height } = box;
  const transforms = [];
  let rotation = icon.rotate ?? 0;
  if (icon.hFlip && icon.vFlip) rotation += 2;
  else if (icon.hFlip || icon.vFlip) {
    transforms.push(
      icon.hFlip
        ? `translate(${width + left} ${0 - top}) scale(-1 1)`
        : `translate(${0 - left} ${height + top}) scale(1 -1)`
    );
    left = top = 0;
  }
  rotation = ((rotation % 4) + 4) % 4;
  if (rotation === 1) transforms.unshift(`rotate(90 ${height / 2 + top} ${height / 2 + top})`);
  if (rotation === 2) {
    transforms.unshift(`rotate(180 ${width / 2 + left} ${height / 2 + top})`);
  }
  if (rotation === 3) transforms.unshift(`rotate(-90 ${width / 2 + left} ${width / 2 + left})`);
  if (rotation % 2 === 1) [left, top, width, height] = [top, left, height, width];
  const body = transforms.length
    ? `<g transform="${transforms.join(' ')}">${icon.body}</g>`
    : icon.body;
  return { body, viewBox: [left, top, width, height] };
}

function formatSvg(body, viewBox) {
  // Match the committed format exactly: viewBox + width/height="1em", no xmlns.
  return `<svg viewBox="${viewBox.join(' ')}" width="1em" height="1em" >${body}</svg>`;
}

function parseInternalSvg(text, name) {
  // Internal SVGs are authored as a single <svg viewBox="...">…body…</svg>.
  // Strip the wrapper and lift the viewBox so we can re-emit in the same shape
  // the iconify pipeline produces. Color must be `currentColor` so the runtime
  // `color` prop flows through unchanged.
  const svgMatch = text.match(/<svg\b([^>]*)>([\s\S]*)<\/svg>/i);
  if (!svgMatch) throw new Error(`[internal:${name}] missing <svg> root`);
  const attrs = svgMatch[1];
  const inner = svgMatch[2].trim();
  const viewBoxMatch = attrs.match(/viewBox\s*=\s*"([^"]+)"/i);
  if (!viewBoxMatch) throw new Error(`[internal:${name}] missing viewBox attribute`);
  const parts = viewBoxMatch[1].trim().split(/\s+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`[internal:${name}] viewBox must be "minX minY width height"`);
  }
  return { body: inner, width: parts[2], height: parts[3] };
}

function loadInternalIcons() {
  // Scan assets/icons/internal/*.svg. Each file's basename becomes the
  // `internal:<basename>` registry key. Disk presence is the source of truth —
  // no parallel allowlist to maintain.
  if (!fs.existsSync(INTERNAL_DIR)) return [];
  const files = fs
    .readdirSync(INTERNAL_DIR)
    .filter((f) => f.endsWith('.svg'))
    .sort();
  const entries = [];
  for (const file of files) {
    const name = path.basename(file, '.svg');
    const text = fs.readFileSync(path.join(INTERNAL_DIR, file), 'utf-8');
    const { body, width, height } = parseInternalSvg(text, name);
    entries.push([
      `internal:${name}`,
      { svg: formatSvg(body, [0, 0, width, height]), width: 16, height: 16 },
    ]);
  }
  return entries;
}

(async () => {
  const icons = extractIcons();
  console.log(`Found ${icons.length} icons in ${path.relative(ROOT, SRC)}`);

  const byPrefix = groupByPrefix(icons);
  // The `internal:` prefix is resolved locally from
  // assets/icons/internal/*.svg — skip it in the iconify API loop. (If the
  // icons array doesn't list any internal:* entries, this is a no-op.)
  byPrefix.delete('internal');
  console.log(`Grouped into ${byPrefix.size} iconify prefix(es)`);

  const entries = [];
  for (const [prefix, names] of byPrefix) {
    process.stdout.write(`  [${prefix}] fetching ${names.length}... `);
    try {
      const collection = await fetchPrefix(prefix, names);
      let hits = 0;
      for (const name of names) {
        const full = `${prefix}:${name}`;
        const icon = resolveIcon(collection, name);
        if (!icon) {
          console.warn(`\n    [${full}] not returned by API`);
          continue;
        }
        // Iconify's defaults: a 16x16 box at the origin.
        const drawn = transformIcon(icon, {
          left: icon.left ?? collection.left ?? 0,
          top: icon.top ?? collection.top ?? 0,
          width: icon.width ?? collection.width ?? 16,
          height: icon.height ?? collection.height ?? 16,
        });
        entries.push([
          full,
          {
            svg: formatSvg(drawn.body, drawn.viewBox),
            width: 16, // stored width/height default to 16 in committed file
            height: 16,
          },
        ]);
        hits += 1;
      }
      console.log(`ok (${hits}/${names.length})`);
    } catch (err) {
      console.log('failed');
      console.error(err);
    }
  }

  const internalEntries = loadInternalIcons();
  if (internalEntries.length > 0) {
    console.log(`[internal] bundled ${internalEntries.length} custom icon(s)`);
  }
  entries.push(...internalEntries);

  const generatedNames = new Set(entries.map(([name]) => name));
  const missing = icons.filter((name) => !generatedNames.has(name));
  if (missing.length > 0) {
    throw new Error(`Registry unchanged: missing ${missing.join(', ')}`);
  }

  // Stable ordering: follow the source array's order for iconify entries,
  // then internal:* alphabetically at the end (they fall through to the 1e9
  // bucket because they aren't required to be listed in the icons array).
  const order = new Map(icons.map((name, idx) => [name, idx]));
  entries.sort((a, b) => {
    const ao = order.get(a[0]) ?? 1e9;
    const bo = order.get(b[0]) ?? 1e9;
    if (ao !== bo) return ao - bo;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(Object.fromEntries(entries), null, 2) + '\n', 'utf-8');
  console.log(`Wrote ${entries.length} icons → ${path.relative(ROOT, OUT_FILE)}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
