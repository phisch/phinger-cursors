#!/usr/bin/env node
/**
 * Builds Windows cursor packages (.cur / .ani + install.inf) from the
 * phinger-cursors theme.
 *
 * The theme JSON describes every cursor as a pair of SVG sprites (24px and
 * 32px base grid). This script rasterizes those sprites with resvg at the
 * Windows image sizes, transfers the hotspot coordinates that the Figma
 * document stores inside each sprite (`<g id="hotspot"><rect id="center">`),
 * applies the left-handed flips known from the X11 build and renders the
 * spinner animations for `progress` and `wait`.
 *
 * Two flavors are produced:
 *  - default: each .cur/.ani embeds all sizes (24..128), so Windows picks a
 *    sharp image on any DPI / scaling setting.
 *  - `-24px`: each file contains a single 24px image. Windows then always
 *    renders a 24px cursor, which suits 1080p screens at 100% scaling where
 *    the default set looks too big.
 *
 * Usage: node scripts/build-windows.mjs [--zip]
 *        optional filters: --variant=light|dark --flavor=default|24px
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeAni, encodeCur } from './lib/curani.mjs';
import { alphaBoundingBox, composeOnCanvas, pngToRgba, renderSvg, rgbaToPng } from './lib/render.mjs';
import {
  documentForElements,
  findById,
  linkParents,
  parseSvg,
  serializeSvg,
  wrapWithTransform,
} from './lib/svg.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const THEME_DIR = join(REPO_ROOT, 'theme');
const THEME_JSON = join(THEME_DIR, 'cursor-theme.json');
const OUTPUT_DIR = join(REPO_ROOT, 'build', 'windows');

/** Windows image sizes embedded in the default flavor. */
const DEFAULT_SIZES = [24, 32, 48, 64, 96, 128];
/** Spinner animation: 30 frames of 50ms cover the designed 1500ms loop. */
const FRAME_COUNT = 30;
const FRAME_DURATION_MS = 50;

/**
 * Windows scheme slots in the positional order of a Windows 11 scheme
 * string (as written by the built-in "Windows Aero" scheme):
 * Arrow, Help, AppStarting, Wait, Crosshair, IBeam, NWPen, No, SizeNS,
 * SizeWE, SizeNWSE, SizeNESW, SizeAll, UpArrow, Hand, Pin, Person.
 *
 * The theme has no "pin" or "person" sprites, so those two positions stay
 * empty — the built-in Aero scheme does the same for Crosshair and IBeam.
 */
const WINDOWS_CURSORS = [
  { file: 'Arrow.cur', theme: 'default', reg: 'Arrow', animated: false },
  { file: 'Help.cur', theme: 'help', reg: 'Help', animated: false },
  { file: 'AppStarting.ani', theme: 'progress', reg: 'AppStarting', animated: true },
  { file: 'Wait.ani', theme: 'wait', reg: 'Wait', animated: true },
  { file: 'Crosshair.cur', theme: 'crosshair', reg: 'Crosshair', animated: false },
  { file: 'IBeam.cur', theme: 'text', reg: 'IBeam', animated: false },
  { file: 'Pen.cur', theme: 'pen', reg: 'NWPen', animated: false },
  { file: 'No.cur', theme: 'not-allowed', reg: 'No', animated: false },
  { file: 'SizeNS.cur', theme: 'ns-resize', reg: 'SizeNS', animated: false },
  { file: 'SizeWE.cur', theme: 'ew-resize', reg: 'SizeWE', animated: false },
  { file: 'SizeNWSE.cur', theme: 'nwse-resize', reg: 'SizeNWSE', animated: false },
  { file: 'SizeNESW.cur', theme: 'nesw-resize', reg: 'SizeNESW', animated: false },
  { file: 'SizeAll.cur', theme: 'move', reg: 'SizeAll', animated: false },
  { file: 'UpArrow.cur', theme: 'up', reg: 'UpArrow', animated: false },
  { file: 'Hand.cur', theme: 'pointer', reg: 'Hand', animated: false },
  // The "Pin" and "Person" slots have no dedicated sprites in the theme, so
  // they reuse the copy cursor (arrow with a badge), which matches the badge
  // style of the built-in Windows cursors.
  { file: 'Copy.cur', theme: 'copy', reg: 'Pin', animated: false },
  { file: 'Copy.cur', theme: 'copy', reg: 'Person', animated: false },
];

const FLAVORS = [
  { id: 'default', folderSuffix: '', schemeSuffix: '', sizes: DEFAULT_SIZES },
  // Windows stretches cursor canvases to the system cursor size (32px at
  // 100% scaling — the standard Windows cursor size), so a plain small
  // image would be upscaled and rendered at normal size. These flavors
  // instead draw the glyph centered on a 32px canvas, which keeps it
  // genuinely smaller than the standard cursor.
  { id: '24px', folderSuffix: '-24px', schemeSuffix: ' (24px)', sizes: [24], canvas: 32, pad: 4 },
  { id: '20px', folderSuffix: '-20px', schemeSuffix: ' (20px)', sizes: [20], canvas: 32, pad: 6 },
];

/**
 * The hand glyph reads slightly larger than the other designs, so the
 * pointer is rendered one pixel smaller at every size.
 */
const CURSOR_SIZE_NUDGE = { pointer: -1 };

const ARGUMENTS = new Map(
  process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => {
    const [name, value = 'true'] = arg.slice(2).split('=');
    return [name, value];
  }),
);

const theme = JSON.parse(readFileSync(THEME_JSON, 'utf8'));

/** Parsed sprite SVGs, kept pristine; transforms work on clones. */
const spriteCache = new Map();
/** Rendered PNGs, keyed by everything that changes the pixels. */
const renderCache = new Map();
/** Measured part bounding boxes, keyed by sprite file + selector. */
const bboxCache = new Map();

function cloneTree(node, parent = null) {
  if (node.type !== 'element') return { type: 'text', value: node.value };
  const copy = {
    type: node.type,
    tag: node.tag,
    attrs: { ...node.attrs },
    children: node.children.map((child) => cloneTree(child, null)),
    parent,
  };
  for (const child of copy.children) {
    if (child.type === 'element') linkParents(child, copy);
  }
  return copy;
}

function loadSprite(file) {
  if (!spriteCache.has(file)) {
    const source = readFileSync(join(THEME_DIR, file), 'utf8');
    spriteCache.set(file, linkParents(parseSvg(source)));
  }
  return spriteCache.get(file);
}

function canvasSize(root) {
  const viewBox = String(root.attrs.viewBox ?? '').split(/\s+/).map(Number);
  if (viewBox.length === 4 && viewBox[2] > 0) return viewBox[2];
  return Number(root.attrs.width);
}

/**
 * The Figma export marks the hotspot with a 1x1 rect inside
 * `<g id="hotspot">`. Extract its position and strip the marker so it never
 * shows up in the rendered cursor.
 */
function extractHotspot(root) {
  const group = findById(root, 'hotspot');
  if (!group) throw new Error('sprite has no hotspot marker');
  const rect = findById(group, 'center') ?? group.children.find((child) => child.tag === 'rect');
  if (!rect) throw new Error('hotspot marker has no rect');
  const hotspot = {
    x: Number(rect.attrs.x ?? 0),
    y: Number(rect.attrs.y ?? 0),
    width: Number(rect.attrs.width ?? 1),
  };
  group.parent.children.splice(group.parent.children.indexOf(group), 1);
  return hotspot;
}

/** Center of the painted pixels of one element, measured at sprite scale. */
function measureElement(file, selector, canvas) {
  const key = `${file}|${selector}`;
  if (!bboxCache.has(key)) {
    const pristine = loadSprite(file);
    const element = findById(pristine, selector.slice(1));
    if (!element) throw new Error(`${file}: no element matches ${selector}`);
    const png = renderSvg(documentForElements(pristine, [element]), canvas);
    const box = alphaBoundingBox(pngToRgba(png));
    bboxCache.set(key, {
      cx: (box.xmin + box.xmax) / 2,
      cy: (box.ymin + box.ymax) / 2,
    });
  }
  return bboxCache.get(key);
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

/**
 * Prepare a sprite document for one rendered image: clone the pristine SVG,
 * strip the hotspot marker and, for animated cursors, apply the rotation of
 * the requested frame.
 */
function prepareSprite(cursor, sprite, animation, frameIndex) {
  const root = cloneTree(loadSprite(sprite.file));
  const canvas = canvasSize(root);
  const hotspot = extractHotspot(root);

  if (animation && frameIndex !== null) {
    const element = findById(root, animation.selector.slice(1));
    if (!element) throw new Error(`${sprite.file}: no element matches ${animation.selector}`);
    const { cx, cy } = measureElement(sprite.file, animation.selector, canvas);
    const progress = frameIndex / FRAME_COUNT;
    const degrees = easeInOutCubic(progress) * animation.degrees;
    wrapWithTransform(element, `rotate(${degrees.toFixed(3)} ${cx} ${cy})`);
  }

  return { root, canvas, hotspot };
}

/** Render one PNG of a cursor at a Windows size (cached). */
function renderCursorImage(variantName, cursor, animation, frameIndex, size, flavor) {
  const cacheKey = [flavor.id, variantName, cursor.name, animation?.selector ?? 'static', frameIndex ?? 'static', size].join('|');
  if (renderCache.has(cacheKey)) return renderCache.get(cacheKey);

  const renderSize = size + (CURSOR_SIZE_NUDGE[cursor.name] ?? 0);
  const spriteSize = renderSize % 32 === 0 ? 32 : 24;
  const sprite = cursor.sprites.find((entry) => entry.file.endsWith(`_${spriteSize}.svg`));
  if (!sprite) throw new Error(`${cursor.name}: no ${spriteSize}px sprite`);

  const { root, hotspot } = prepareSprite(cursor, sprite, animation, frameIndex);
  const scaleX = renderSize / spriteSize;
  let png = renderSvg(serializeSvg(root), renderSize);
  let image = {
    png,
    size: renderSize,
    hotspot: {
      x: Math.round(hotspot.x * scaleX),
      y: Math.round(hotspot.y * scaleX),
    },
  };

  if (flavor.canvas && flavor.canvas !== renderSize) {
    // Windows stretches the canvas to the system cursor size anyway, so the
    // small flavors draw the glyph onto a standard-size canvas to keep its
    // real (smaller) size. The canvas stays pixel-aligned (glyph and canvas
    // sizes are integer multiples), so this is loss-free.
    image = {
      png: rgbaToPng(composeOnCanvas(pngToRgba(png), flavor.canvas, flavor.pad)),
      size: flavor.canvas,
      hotspot: {
        x: image.hotspot.x + flavor.pad,
        y: image.hotspot.y + flavor.pad,
      },
    };
  }

  renderCache.set(cacheKey, image);
  return image;
}

function encodeStaticCursor(variantName, cursor, flavor) {
  const images = flavor.sizes.map((size) => renderCursorImage(variantName, cursor, null, null, size, flavor));
  return encodeCur(images);
}

function encodeAnimatedCursor(variantName, cursor, animation, flavor) {
  const frames = [];
  for (let frameIndex = 0; frameIndex < FRAME_COUNT; frameIndex += 1) {
    const images = flavor.sizes.map((size) => renderCursorImage(variantName, cursor, animation, frameIndex, size, flavor));
    frames.push({ cur: encodeCur(images), delayMs: FRAME_DURATION_MS });
  }
  return encodeAni(frames);
}

function installInf(schemeName, cursorDir, slots) {
  // Scheme string: one position per Windows slot, in the fixed order of the
  // built-in Aero scheme (17 positions, all filled — Pin and Person reuse
  // the copy sprite). The CopyFiles list keeps one entry per unique file.
  // The scheme value is written as REG_EXPAND_SZ, the same type Windows
  // itself uses when saving a scheme.
  const schemeString = slots.map((slot) => `%10%\\%CUR_DIR%\\${slot.file}`).join(',');
  const files = [...new Set(slots.map((slot) => slot.file))];
  // Pointing the current cursor slots at the new scheme's files makes the
  // Mouse Properties dialog preselect the new scheme when it opens (Windows
  // matches the slots against the registered schemes), so the user only has
  // to press OK.
  const wreg = slots
    .map((slot) => `HKCU,"Control Panel\\Cursors",${slot.reg},0x00020000,"%10%\\%CUR_DIR%\\${slot.file}"`)
    .join('\r\n');
  const lines = [
    '[Version]',
    'signature="$CHICAGO$"',
    '',
    '[DefaultInstall]',
    'CopyFiles = Scheme.Cur',
    'AddReg = Scheme.Reg, Scheme.Wreg, Scheme.OpenDialog',
    '',
    '[DestinationDirs]',
    'Scheme.Cur = 10,"%CUR_DIR%"',
    '',
    '[Scheme.Cur]',
    ...files,
    '',
    '[Scheme.Reg]',
    `HKCU,"Control Panel\\Cursors\\Schemes","%SCHEME_NAME%",0x00020000,"${schemeString}"`,
    '',
    '[Scheme.Wreg]',
    wreg,
    '',
    // RunPostSetupCmd is not processed by the "Install" verb on current
    // Windows builds, so the Mouse Properties dialog is opened through the
    // RunOnce mechanism instead, exactly like other cursor packs (clickgen,
    // antiden/macOS-cursors) do it.
    '[Scheme.OpenDialog]',
    'HKLM,"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce\\Setup\\","",,"rundll32.exe shell32.dll,Control_RunDLL main.cpl @0,1"',
    '',
    '[Strings]',
    `CUR_DIR = "Cursors\\${cursorDir}"`,
    `SCHEME_NAME = "${schemeName}"`,
    '',
  ];
  return lines.join('\r\n');
}

function uninstallBat(schemeName, cursorFolder) {
  const lines = [
    '@echo off',
    'setlocal',
    '',
    `set "SCHEME=${schemeName}"`,
    `set "CUR_DIR=%SystemRoot%\\Cursors\\${cursorFolder}"`,
    '',
    'rem Removes the scheme from the list, deletes the copied cursors and',
    'rem resets any cursor slot that still points into the scheme folder.',
    'net session >nul 2>&1',
    'if %errorlevel% neq 0 (',
    '  echo Requesting administrator rights...',
    '  powershell.exe -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b',
    ')',
    '',
    'if exist "%CUR_DIR%\\Arrow.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v Arrow /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_arrow.cur" >nul',
    'if exist "%CUR_DIR%\\Help.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v Help /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_helpsel.cur" >nul',
    'if exist "%CUR_DIR%\\AppStarting.ani" reg add "HKCU\\Control Panel\\Cursors" /f /v AppStarting /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_working.ani" >nul',
    'if exist "%CUR_DIR%\\Wait.ani" reg add "HKCU\\Control Panel\\Cursors" /f /v Wait /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_busy.ani" >nul',
    'if exist "%CUR_DIR%\\Crosshair.cur" reg delete "HKCU\\Control Panel\\Cursors" /f /v Crosshair >nul 2>&1',
    'if exist "%CUR_DIR%\\IBeam.cur" reg delete "HKCU\\Control Panel\\Cursors" /f /v IBeam >nul 2>&1',
    'if exist "%CUR_DIR%\\Pen.cur" reg delete "HKCU\\Control Panel\\Cursors" /f /v NWPen >nul 2>&1',
    'if exist "%CUR_DIR%\\No.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v No /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_unavail.cur" >nul',
    'if exist "%CUR_DIR%\\SizeNS.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v SizeNS /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_ns.cur" >nul',
    'if exist "%CUR_DIR%\\SizeWE.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v SizeWE /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_ew.cur" >nul',
    'if exist "%CUR_DIR%\\SizeNWSE.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v SizeNWSE /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_nwse.cur" >nul',
    'if exist "%CUR_DIR%\\SizeNESW.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v SizeNESW /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_nesw.cur" >nul',
    'if exist "%CUR_DIR%\\SizeAll.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v SizeAll /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_move.cur" >nul',
    'if exist "%CUR_DIR%\\UpArrow.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v UpArrow /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_up.cur" >nul',
    'if exist "%CUR_DIR%\\Hand.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v Hand /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_link.cur" >nul',
    'if exist "%CUR_DIR%\\Copy.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v Pin /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_pin.cur" >nul',
    'if exist "%CUR_DIR%\\Copy.cur" reg add "HKCU\\Control Panel\\Cursors" /f /v Person /t REG_EXPAND_SZ /d "%%SystemRoot%%\\Cursors\\aero_person.cur" >nul',
    '',
    'reg delete "HKCU\\Control Panel\\Cursors\\Schemes" /f /v "%SCHEME%" >nul 2>&1',
    'rmdir /s /q "%CUR_DIR%"',
    '',
    'echo The "%SCHEME%" scheme was uninstalled.',
    'echo If cursors still show the old design, pick another scheme in Mouse',
    'echo Properties once, or sign out and back in.',
    'pause',
    '',
  ];
  return lines.join('\r\n');
}

function writeZip(sourceDir, targetFile) {
  const zip = spawnSync('zip', ['-r', '-q', targetFile, '.'], { cwd: sourceDir });
  if (zip.status === 0) return;
  // Git Bash often has no zip binary; fall back to PowerShell on Windows.
  const powershell = spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path (Join-Path '${sourceDir}' '*') -DestinationPath '${targetFile}' -Force`,
  ]);
  if (powershell.status !== 0) {
    console.warn(`! could not create ${targetFile}, skipping zip`);
  }
}

const titleCase = (value) => value.charAt(0).toUpperCase() + value.slice(1);

const startedAt = Date.now();
const variantFilter = ARGUMENTS.get('variant');
const flavorFilter = ARGUMENTS.get('flavor');

mkdirSync(OUTPUT_DIR, { recursive: true });

for (const variant of theme.variants) {
  if (variantFilter && variant.name !== variantFilter) continue;
  const variantTitle = `Phinger Cursors ${titleCase(variant.name)}`;

  for (const flavor of FLAVORS) {
    if (flavorFilter && flavor.id !== flavorFilter) continue;
    const folder = `phinger-cursors-${variant.name}${flavor.folderSuffix}`;
    const folderDir = join(OUTPUT_DIR, folder);
    // Flat layout: install.inf and uninstall.bat sit next to the cursor
    // files, so the whole folder can be zipped as-is.
    mkdirSync(folderDir, { recursive: true });

    const slots = [];
    for (const slot of WINDOWS_CURSORS) {
      const cursor = variant.cursors.find((entry) => entry.name === slot.theme);
      if (!cursor) {
        console.warn(`  ! ${variant.name}: cursor "${slot.theme}" missing, skipping ${slot.file}`);
        continue;
      }

      const animation = slot.animated ? cursor.sprites[0].animations?.[0] : null;
      const animationConfig = animation && {
        selector: animation.selector,
        degrees: animation.instructions.find((entry) => entry.name === 'rotate')?.args.degrees ?? 360,
      };

      const blob = animationConfig
        ? encodeAnimatedCursor(variant.name, cursor, animationConfig, flavor)
        : encodeStaticCursor(variant.name, cursor, flavor);
      writeFileSync(join(folderDir, slot.file), blob);
      slots.push(slot);
    }

      const schemeName = `${variantTitle}${flavor.schemeSuffix}`;
      writeFileSync(join(folderDir, 'install.inf'), installInf(schemeName, folder, slots), 'utf8');
      writeFileSync(join(folderDir, 'uninstall.bat'), uninstallBat(schemeName, folder), 'utf8');
      console.log(`built ${folder} (${slots.length} cursors)`);
  }
}

if (ARGUMENTS.get('zip')) {
  writeZip(OUTPUT_DIR, join(OUTPUT_DIR, 'phinger-cursors-windows.zip'));
  console.log('created phinger-cursors-windows.zip');
}

console.log(`done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
