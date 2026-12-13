// 用 Playwright CLI 给 assets/preview.html 截图，生成插件预览图。
//
// 支持两种模式：
// 1. 注入模式（推荐）：assets/preview.html 在 <head> 中包含 <!--PREVIEW_STYLES--> 占位符时，
//    自动从本机思源安装目录只读加载本体 CSS、daylight 主题与图标集（可用 SIYUAN_RESOURCES
//    指定资源根目录），并现场编译 src/index.scss 注入，做到与真机样式一致；
//    若页面使用思源内置 SVG 图标，需在 </body> 之前引入 <script src="icon.js"></script>
//    （该脚本直接向 document.body 注入 symbol 精灵，放 <head> 会因 document.body 为 null 报错）；
// 2. 静态模式：assets/preview.html 不含该占位符时，直接对静态页面截图。
//
// 体积上限 512KiB 是集市的硬性要求（超出即被拒绝）；1024*768 只是 plugin-sample/README.md 给的
// 建议尺寸，上游不校验尺寸。body 规则里必须以 px 写死这两个尺寸，脚本据此复核。
// 先截到临时目录，任何一步失败都不会覆盖已有文件。
//
// 首次使用前需要下载 Chromium：pnpm exec playwright install chromium。
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {createRequire} from "node:module";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import sharp from "sharp";

const EXPECTED_WIDTH = 1024;
const EXPECTED_HEIGHT = 768;
const MAX_BYTES = 512 * 1024;
const STYLES_PLACEHOLDER = "<!--PREVIEW_STYLES-->";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "assets", "preview.html");
const pngPath = path.join(root, "assets", "preview.png");
const scssPath = path.join(root, "src", "index.scss");
const cssPath = path.join(root, "src", "index.css");

/** 兼容 pnpm 严格 node_modules 布局解析 playwright CLI 路径。 */
function resolvePlaywrightCli() {
    const require = createRequire(import.meta.url);
    try {
        const pkgPath = require.resolve("playwright/package.json");
        const cli = path.join(path.dirname(pkgPath), "cli.js");
        if (fs.existsSync(cli)) {
            return cli;
        }
    } catch {
        // 回退到常规相对路径探测
    }
    const fallback = path.join(root, "node_modules", "playwright", "cli.js");
    return fs.existsSync(fallback) ? fallback : "";
}

/** 只读探测本机思源安装目录的静态 resources 目录（不访问用户工作空间与数据目录）。 */
function findSiyuanResources() {
    const candidates = [];
    if (process.env.SIYUAN_RESOURCES) {
        candidates.push(process.env.SIYUAN_RESOURCES);
    }
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]) {
        if (!base) {
            continue;
        }
        candidates.push(path.join(base, "SiYuan", "resources"));
        candidates.push(path.join(base, "siyuan", "resources"));
        candidates.push(path.join(base, "Programs", "SiYuan", "resources"));
        candidates.push(path.join(base, "Programs", "siyuan", "resources"));
    }
    candidates.push(
        "/Applications/SiYuan.app/Contents/Resources",
        path.join(os.homedir(), "Applications", "SiYuan.app", "Contents", "Resources"),
        "/opt/SiYuan/resources",
        // Docker 镜像的资源根是 /opt/siyuan（没有 resources/ 这一层）
        "/opt/siyuan",
        "/usr/lib/siyuan/resources",
        "/usr/share/siyuan/resources",
    );
    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
        if (!dir) {
            continue;
        }
        // Windows 安装器会额外创建 siyuan.exe 硬链接；macOS/Linux 常见做法是软链到 /usr/local/bin，
        // 内核本体始终叫 SiYuan-Kernel[.exe]，位于 <资源根>/kernel/
        for (const name of ["siyuan", "siyuan.exe", "SiYuan-Kernel", "SiYuan-Kernel.exe"]) {
            const exe = path.join(dir, name);
            if (!fs.existsSync(exe)) {
                continue;
            }
            let real = exe;
            try {
                // 软链必须先解析，否则 dirname 会落在 /usr/local/bin 之类的目录
                real = fs.realpathSync(exe);
            } catch {
                // 解析失败时按原路径继续
            }
            const binDir = path.dirname(real);
            candidates.push(path.dirname(binDir));
            candidates.push(binDir);
        }
    }
    for (const candidate of candidates) {
        if (isSiyuanResources(candidate)) {
            return candidate;
        }
    }
    return "";
}

function isSiyuanResources(dir) {
    return fs.existsSync(path.join(dir, "appearance", "themes", "daylight", "theme.css"))
        && fs.existsSync(path.join(dir, "stage", "build", "app"))
        && fs.existsSync(path.join(dir, "appearance", "icons"));
}

/**
 * 应用主体样式：思源用 webpack 打包，产物是 stage/build/app 下一组 base.<hash>.css。
 * 优先按 index.html 里 <link rel="stylesheet"> 实际引用的文件逐个加载（可能不止一个），
 * 解析不到 index.html 时退回体积最大的一个 base.*.css。
 */
function findHostCss(resources) {
    const buildDir = path.join(resources, "stage", "build", "app");
    const isBaseCss = (name) => /^base\..*\.css$/.test(name);
    const referenced = [];
    try {
        const html = fs.readFileSync(path.join(buildDir, "index.html"), "utf8");
        // html-webpack-plugin 生成的标签是 <link href="…" rel="stylesheet">，属性顺序不固定
        const tagPattern = /<link\b[^>]*>/gi;
        let tag = tagPattern.exec(html);
        while (tag !== null) {
            if (/\brel="stylesheet"/i.test(tag[0])) {
                const href = /\bhref="([^"]+)"/i.exec(tag[0])?.[1];
                const name = href ? path.basename(href.split("?")[0]) : "";
                const file = path.join(buildDir, name);
                if (isBaseCss(name) && fs.existsSync(file) && !referenced.includes(file)) {
                    referenced.push(file);
                }
            }
            tag = tagPattern.exec(html);
        }
    } catch {
        // 没有 index.html 时退回下面的启发式
    }
    if (referenced.length > 0) {
        return referenced;
    }
    const files = fs.readdirSync(buildDir)
        .filter(isBaseCss)
        .map((name) => path.join(buildDir, name))
        .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return files.length > 0 ? [files[0]] : [];
}

/** 图标 symbol 集：优先用 litheness（思源默认图标主题）。 */
function findIcons(resources) {
    const iconsDir = path.join(resources, "appearance", "icons");
    const preferred = path.join(iconsDir, "litheness", "icon.js");
    if (fs.existsSync(preferred)) {
        return preferred;
    }
    for (const name of fs.readdirSync(iconsDir)) {
        const candidate = path.join(iconsDir, name, "icon.js");
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return "";
}

/** 编译插件 SCSS（优先 sass-embedded，其次 sass）；若项目直接用 CSS 则读取 CSS。 */
async function loadPluginCss() {
    if (fs.existsSync(scssPath)) {
        let sass;
        try {
            sass = await import("sass-embedded");
        } catch {
            try {
                sass = await import("sass");
            } catch {
                throw new Error("sass-embedded (or sass) is required to compile src/index.scss; run `pnpm add -D sass-embedded@latest`");
            }
        }
        const compiled = await sass.compileAsync(scssPath, {style: "expanded"});
        return compiled.css;
    }
    if (fs.existsSync(cssPath)) {
        return fs.readFileSync(cssPath, "utf8");
    }
    return "";
}

const playwrightCli = resolvePlaywrightCli();
if (!playwrightCli) {
    console.error("Playwright not found; run `pnpm install` first.");
    process.exit(1);
}

const html = fs.readFileSync(htmlPath, "utf8");
const width = /body\s*\{[^}]*?width:\s*(\d+)px/s.exec(html)?.[1];
const height = /body\s*\{[^}]*?height:\s*(\d+)px/s.exec(html)?.[1];

if (width !== String(EXPECTED_WIDTH) || height !== String(EXPECTED_HEIGHT)) {
    console.error(
        `assets/preview.html must declare body { width: ${EXPECTED_WIDTH}px; height: ${EXPECTED_HEIGHT}px } `
        + `(found ${width}x${height})`,
    );
    process.exit(1);
}

const injectHostStyles = html.includes(STYLES_PLACEHOLDER);
let resources = "";
let hostCss = [];
let themeCss = "";
let icons = "";

if (injectHostStyles) {
    resources = findSiyuanResources();
    if (resources === "") {
        console.error(
            "SiYuan installation not found; preview injection mode needs the app CSS. "
            + "Set SIYUAN_RESOURCES to the app's resources directory (containing appearance/ and stage/).",
        );
        process.exit(1);
    }
    hostCss = findHostCss(resources);
    themeCss = path.join(resources, "appearance", "themes", "daylight", "theme.css");
    icons = findIcons(resources);
    if (hostCss.length === 0 || icons === "") {
        console.error(`Could not find the app stylesheet or icon set under ${resources}`);
        process.exit(1);
    }
}

// 先截到临时目录：任何一步失败都不会破坏仓库里已有的 preview.png
const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "siyuan-preview-"));
let failure = "";

try {
    let targetPagePath = htmlPath;

    if (injectHostStyles) {
        fs.copyFileSync(themeCss, path.join(shotDir, "theme.css"));
        fs.copyFileSync(icons, path.join(shotDir, "icon.js"));
        const links = ['<link rel="stylesheet" href="theme.css">'];
        hostCss.forEach((file, index) => {
            const name = `host-${index}.css`;
            fs.copyFileSync(file, path.join(shotDir, name));
            links.push(`<link rel="stylesheet" href="${name}">`);
        });
        const pluginCss = await loadPluginCss();
        if (pluginCss) {
            fs.writeFileSync(path.join(shotDir, "plugin.css"), pluginCss);
            links.push('<link rel="stylesheet" href="plugin.css">');
        }
        targetPagePath = path.join(shotDir, "preview.html");
        fs.writeFileSync(targetPagePath, html.replace(STYLES_PLACEHOLDER, links.join("\n")));
    }

    const shotPath = path.join(shotDir, "preview.png");
    try {
        execFileSync(process.execPath, [
            playwrightCli,
            "screenshot",
            "--browser=chromium",
            `--viewport-size=${EXPECTED_WIDTH},${EXPECTED_HEIGHT}`,
            "--wait-for-timeout=500",
            pathToFileURL(targetPagePath).href,
            shotPath,
        ], {stdio: ["ignore", "ignore", "inherit"]});
    } catch {
        throw new Error("Screenshot failed; if Chromium is missing, run: pnpm exec playwright install chromium");
    }

    const metadata = await sharp(shotPath).metadata();
    const actual = `${metadata.width}x${metadata.height}`;
    if (actual !== `${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}`) {
        throw new Error(`The screenshot is ${actual}, expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}`);
    }

    const before = fs.statSync(shotPath).size;
    const optimized = await sharp(shotPath)
        .png({compressionLevel: 9, palette: true, quality: 92, effort: 10})
        .toBuffer();
    if (optimized.length > MAX_BYTES) {
        throw new Error(`The compressed preview is ${optimized.length} bytes, over the marketplace limit of ${MAX_BYTES}`);
    }

    fs.writeFileSync(pngPath, optimized);
    console.log(`assets/preview.png: ${before} -> ${optimized.length} bytes (${actual}, limit ${MAX_BYTES})`);
    if (injectHostStyles) {
        console.log(`host css: ${hostCss.map((file) => path.relative(resources, file)).join(", ")}`);
    }
} catch (error) {
    failure = error.message;
} finally {
    fs.rmSync(shotDir, {recursive: true, force: true});
}

if (failure) {
    console.error(failure);
    process.exit(1);
}
