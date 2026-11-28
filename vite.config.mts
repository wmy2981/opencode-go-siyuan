/**
 * 构建配置。
 *
 * 宿主用 CommonJS 加载插件，集市要的是「包根目录扁平」的 zip，两件事都由这里产出：
 * - 开发（`--mode development`）：仓库根目录就是插件目录，配合 `--watch` 原地更新
 *   index.js / index.css 与 i18n，宿主里重载插件即可生效；
 * - 生产（`--mode production`）：先清空 dist，再放 index.js、index.css、i18n，
 *   以及 plugin.json 声明的图片、provider-icon.svg、README*.md 和 plugin.json，
 *   最后打成不带目录前缀的 package.zip。
 */
import {zipSync} from "fflate";
import fs from "node:fs";
import path from "node:path";
import {
    defineConfig,
    type Plugin,
} from "vite";

const root = import.meta.dirname;
const pluginManifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));

/**
 * 供 AI 设置页的 provider 卡片直接引用的图标：思源把插件目录托管在 /plugins/<name>/ 下，
 * 所以这个文件必须出现在包根目录，前端才能用 <img src="/plugins/opencode-go-siyuan/..."> 加载。
 * 顶栏按钮的品牌图标也从这一份文件来（构建时抽出内层图形注入源码），不另存一份路径数据。
 */
const providerIcon = (() => {
    const source = path.join(root, "assets", "provider-icon.svg");
    const markup = fs.readFileSync(source, "utf8");
    const inner = /<svg[^>]*\sviewBox="([^"]+)"[^>]*>([\s\S]*?)<\/svg>/i.exec(markup);
    if (!inner) {
        throw new Error(`${source} 里找不到带 viewBox 的内层 <svg>`);
    }
    return {viewBox: inner[1], body: inner[2].trim()};
})();

/**
 * icon / preview 的实际文件名由 plugin.json 决定（集市要求包根目录下与字段同名）。
 * 源文件放在 assets/ 下，打包时复制到包根目录。
 */
function imageAssets(): {source: string; name: string;}[] {
    return [
        ["icon", "icon.png"],
        ["preview", "preview.png"],
    ].flatMap(([field, legacyName]) => {
        const fileName = pluginManifest[field] ||
            (fs.existsSync(path.join(root, "assets", legacyName)) ? legacyName : "");
        if (!fileName) {
            return [];
        }
        const source = path.join(root, "assets", fileName);
        if (!fs.existsSync(source)) {
            throw new Error(`plugin.json 的 ${field} 声明了 ${fileName}，但 ${source} 不存在`);
        }
        return [{source, name: fileName}];
    });
}

/** 生产包里除产物与 i18n 以外的静态文件：图片、供应商图标、全部 README*.md 和 plugin.json。 */
function packageFiles(): {source: string; name: string;}[] {
    const extraAssets = ["provider-icon.svg"]
        .filter((fileName) => fs.existsSync(path.join(root, "assets", fileName)))
        .map((fileName) => ({source: path.join(root, "assets", fileName), name: fileName}));
    const readmes = fs.readdirSync(root)
        .filter((name) => /^README.*\.md$/.test(name))
        .map((name) => ({source: path.join(root, name), name}));
    return [
        ...imageAssets(),
        ...extraAssets,
        ...readmes,
        {source: path.join(root, "plugin.json"), name: "plugin.json"},
    ];
}

/** 把产物目录里的全部文件按相对路径塞进一个扁平 zip（集市按根目录取文件）。 */
function writePackageZip(source: string, target: string): void {
    const files: Record<string, Uint8Array> = {};
    const collect = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                collect(full);
                continue;
            }
            files[path.relative(source, full).split(path.sep).join("/")] = fs.readFileSync(full);
        }
    };
    collect(source);
    fs.writeFileSync(target, zipSync(files, {level: 9}));
}

/**
 * 压缩后必须还留着 console 调用：插件出问题时控制台一片空白，
 * 远比多几 KB 难查。日志走 core/log.ts，被 minimizer 悄悄删掉就等于失明。
 */
function assertConsoleKept(bundle: string): void {
    if (!bundle.includes("console.")) {
        throw new Error(
            "the minified bundle has no console calls: the minifier dropped the logs, check the build config",
        );
    }
}

/**
 * 产物收尾：i18n 由宿主在运行时按语言读取，必须与 index.js 一起就位；
 * 生产模式再补静态文件、打 zip。开发模式下不动仓库根目录里的同名文件。
 *
 * 许可声明在 `generateBundle` 里贴到产物最前面：`output.banner` 会被压缩阶段当普通注释删掉。
 */
function buildArtifacts(options: {production: boolean; outDir: string; banner: string;}): Plugin {
    const outDir = path.join(root, options.outDir);
    return {
        name: "opencode-go:artifacts",
        apply: "build",
        generateBundle(_options, bundle) {
            if (!options.production) {
                return;
            }
            for (const chunk of Object.values(bundle)) {
                if (chunk.type === "chunk" && chunk.fileName === "index.js") {
                    chunk.code = `${options.banner}\n${chunk.code}`;
                }
            }
        },
        writeBundle() {
            fs.cpSync(path.join(root, "src/i18n"), path.join(outDir, "i18n"), {recursive: true});
            const indexJs = fs.readFileSync(path.join(outDir, "index.js"), "utf8");
            assertConsoleKept(indexJs);
            if (!options.production) {
                return;
            }
            for (const file of packageFiles()) {
                fs.copyFileSync(file.source, path.join(outDir, file.name));
            }
            writePackageZip(outDir, path.join(root, "package.zip"));
        },
    };
}

export default defineConfig(({mode}) => {
    const production = mode === "production";
    const outDir = production ? "dist" : ".";
    const licenseLines = fs.readFileSync(path.join(root, "LICENSE"), "utf8").trimEnd().split(/\r?\n/);
    const banner = [
        "/*!",
        ...licenseLines.map((line) => (line ? ` * ${line}` : " *")),
        " */",
    ].join("\n");
    return {
        // 没有页面入口，也就没有 public/ 目录
        publicDir: false,
        // 构建期常量：插件标识里的版本号取自 plugin.json（源码里不再写死版本字面量），
        // 顶栏按钮的品牌图标图形取自 assets/provider-icon.svg。开发与生产构建都注入，
        // 避免两条路径行为不一致。
        define: {
            __PLUGIN_VERSION__: JSON.stringify(pluginManifest.version),
            __PROVIDER_ICON_VIEWBOX__: JSON.stringify(providerIcon.viewBox),
            __PROVIDER_ICON_BODY__: JSON.stringify(providerIcon.body),
        },
        build: {
            outDir,
            // 开发时 outDir 就是仓库根目录：清空等于删掉源码，Vite 也因此每次启动提示
            // 「outDir 与 root 相同」，那正是要的行为
            emptyOutDir: production,
            copyPublicDir: false,
            // 桌面端与移动端的 WebView 都不算新，沿用改造前的 ES6 目标
            target: "es2015",
            sourcemap: production ? false : "inline",
            minify: production,
            lib: {
                entry: path.join(root, "src/index.ts"),
                // 宿主用 CommonJS 加载 index.js，集市也只认包根目录下的这个名字
                formats: ["cjs"],
                fileName: () => "index.js",
                // 集市要求包根目录必须有 index.css
                cssFileName: "index",
            },
            rolldownOptions: {
                // siyuan 是宿主的运行时包，只在 npm 上有类型声明，不打进包里
                external: ["siyuan"],
            },
        },
        plugins: [buildArtifacts({production, outDir, banner})],
    };
});
