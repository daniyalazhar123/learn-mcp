import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const WIDGETS = [
  {
    key: "ordersTable",
    fileName: "orders-table.html",
    uri: "ui://stockroom/orders-table.html",
    title: "Stockroom Orders Table",
    entry: path.join(rootDir, "widgets", "orders-table", "index.tsx"),
  },
  {
    key: "salesChart",
    fileName: "sales-chart.html",
    uri: "ui://stockroom/sales-chart.html",
    title: "Stockroom Sales Chart",
    entry: path.join(rootDir, "widgets", "sales-chart", "index.tsx"),
  },
  {
    key: "orderForm",
    fileName: "order-form.html",
    uri: "ui://stockroom/order-form.html",
    title: "Stockroom Order Form",
    entry: path.join(rootDir, "widgets", "order-form", "index.tsx"),
  },
  {
    key: "taskStatus",
    fileName: "task-status.html",
    uri: "ui://stockroom/task-status.html",
    title: "Stockroom Task Status",
    entry: path.join(rootDir, "widgets", "task-status", "index.tsx"),
  },
];

const FORBIDDEN_PATTERNS = [
  { label: "external <script src>", regex: /<script\b[^>]*\bsrc\s*=/i },
  { label: "external <link href>", regex: /<link\b[^>]*\bhref\s*=\s*["']https?:/i },
  { label: "CDN URL", regex: /https?:\/\/(esm\.sh|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)/i },
  { label: "ChatGPT-only window.openai", regex: /\bwindow\.openai\b/ },
];

// Esbuild plugin for vendor bundle:
// 1. Prunes Zod v4's ~50 unused non-English locale files (~258 KB) down to English only.
// 2. Deduplicates nested @modelcontextprotocol/core copies so only one copy is bundled.
const optimizeVendorPlugin = {
  name: "optimize-widget-vendor",
  setup(build) {
    build.onResolve({ filter: /(^|\/)locales\/index\.js$/ }, (args) => {
      if (args.importer.replaceAll("\\", "/").includes("/node_modules/zod/v4/")) {
        return { path: "zod-locales-en-only", namespace: "virtual" };
      }
    });
    build.onLoad({ filter: /^zod-locales-en-only$/, namespace: "virtual" }, () => ({
      contents: `export { default as en } from ${JSON.stringify(
        path.join(rootDir, "node_modules", "zod", "v4", "locales", "en.js"),
      )};`,
      resolveDir: rootDir,
    }));

    build.onResolve({ filter: /^@modelcontextprotocol\/core(\/.*)?$/ }, async (args) => {
      if (args.pluginData?.deduped) return null;
      return build.resolve(args.path, {
        resolveDir: rootDir,
        kind: args.kind,
        pluginData: { deduped: true },
      });
    });
  },
};

// Maps shared runtime imports in each widget bundle to the single deduplicated
// vendor runtime embedded once in src/widgets/generated.ts and inlined before
// each widget script when assembling self-contained ui:// HTML.
const externalizeToVendorPlugin = {
  name: "externalize-to-vendor",
  setup(build) {
    const shims = {
      react: `const R = globalThis.__STOCKROOM_VENDOR__.react; export const { useCallback, useEffect, useMemo, useRef, useState } = R; export default R;`,
      "react/jsx-runtime": `export const { jsx, jsxs, Fragment } = globalThis.__STOCKROOM_VENDOR__.jsxRuntime;`,
      "react-dom/client": `export const { createRoot } = globalThis.__STOCKROOM_VENDOR__.reactDomClient;`,
      "@modelcontextprotocol/ext-apps/react": `export const { useApp, useDocumentTheme, useHostStyles } = globalThis.__STOCKROOM_VENDOR__.extAppsReact;`,
    };
    build.onResolve(
      { filter: /^(react|react\/jsx-runtime|react-dom\/client|@modelcontextprotocol\/ext-apps\/react)$/ },
      (args) => ({ path: args.path, namespace: "vendor-shim" }),
    );
    build.onLoad({ filter: /.*/, namespace: "vendor-shim" }, (args) => ({
      contents: shims[args.path],
      loader: "js",
    }));
  },
};

function escapeInlineScript(code) {
  return code.replaceAll("</script", "<\\/script");
}

function wrapHtml(title, css, vendorJs, widgetJs) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title}</title><style>${css}</style></head><body><div id="root"></div><script>${escapeInlineScript(vendorJs)}</script><script>${escapeInlineScript(widgetJs)}</script></body></html>`;
}

function formatSizes(content) {
  const buf = Buffer.from(content, "utf8");
  const gz = zlib.gzipSync(buf, { level: 9 });
  return `${(buf.length / 1024).toFixed(1)} KB minified / ${(gz.length / 1024).toFixed(1)} KB gzip`;
}

async function buildAll() {
  const distDir = path.join(rootDir, "dist", "widgets");
  fs.mkdirSync(distDir, { recursive: true });

  const outDir = path.join(rootDir, "src", "widgets");
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Minify shared CSS once.
  const rawCss = fs.readFileSync(path.join(rootDir, "widgets", "shared", "theme.css"), "utf8");
  const cssResult = await esbuild.transform(rawCss, {
    loader: "css",
    minify: true,
  });
  const minCss = cssResult.code.trim();

  // 2. Build shared React + @modelcontextprotocol/ext-apps/react vendor bundle ONCE (production, minified, tree-shaken).
  const vendorEntry = `
    import { useCallback, useEffect, useMemo, useRef, useState } from "react";
    import { jsx, jsxs, Fragment } from "react/jsx-runtime";
    import { createRoot } from "react-dom/client";
    import { useApp, useDocumentTheme, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
    globalThis.__STOCKROOM_VENDOR__ = {
      react: { useCallback, useEffect, useMemo, useRef, useState },
      jsxRuntime: { jsx, jsxs, Fragment },
      reactDomClient: { createRoot },
      extAppsReact: { useApp, useDocumentTheme, useHostStyles },
    };
  `;

  const vendorBuild = await esbuild.build({
    stdin: {
      contents: vendorEntry,
      resolveDir: rootDir,
      loader: "js",
      sourcefile: "vendor-entry.js",
    },
    bundle: true,
    minify: true,
    treeShaking: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    drop: ["debugger"],
    legalComments: "none",
    plugins: [optimizeVendorPlugin],
  });

  const vendorJs = vendorBuild.outputFiles[0]?.text;
  if (!vendorJs) {
    throw new Error("esbuild produced no output for shared widget vendor bundle");
  }
  console.log(`Built shared vendor runtime (stored once in Worker): ${formatSizes(vendorJs)}`);
  console.log(`Built shared CSS (stored once in Worker): ${formatSizes(minCss)}`);

  // 3. Build each widget's own thin bundle against the shared vendor runtime.
  const widgetScripts = {};

  for (const widget of WIDGETS) {
    const result = await esbuild.build({
      entryPoints: [widget.entry],
      bundle: true,
      minify: true,
      treeShaking: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      define: {
        "process.env.NODE_ENV": '"production"',
      },
      drop: ["debugger"],
      legalComments: "none",
      plugins: [externalizeToVendorPlugin],
    });

    const widgetJs = result.outputFiles[0]?.text;
    if (!widgetJs) {
      throw new Error(`esbuild produced no output for ${widget.key}`);
    }

    const html = wrapHtml(widget.title, minCss, vendorJs, widgetJs);

    for (const check of FORBIDDEN_PATTERNS) {
      if (check.regex.test(html)) {
        throw new Error(`Widget "${widget.key}" failed portability check: found ${check.label}`);
      }
    }

    fs.writeFileSync(path.join(distDir, widget.fileName), html, "utf8");
    widgetScripts[widget.key] = widgetJs;

    console.log(
      `Built ${widget.fileName}: full self-contained HTML = ${formatSizes(html)} | widget-only JS = ${formatSizes(widgetJs)}`,
    );
  }

  // 4. Write src/widgets/generated.ts with ONE copy of vendor JS + CSS (no duplicate React across 3 widgets in the Worker).
  const generatedTs = `// AUTO-GENERATED by scripts/build-widgets.mjs — do not edit by hand.
// Self-contained React MCP Apps bundles using @modelcontextprotocol/ext-apps ONLY.
// Shared React + ext-apps vendor runtime and CSS are stored ONCE in the Worker bundle
// and assembled into self-contained single-file HTML per ui:// resource.

export const WIDGET_URIS = {
  ORDERS_TABLE: "ui://stockroom/orders-table.html",
  SALES_CHART: "ui://stockroom/sales-chart.html",
  ORDER_FORM: "ui://stockroom/order-form.html",
  TASK_STATUS: "ui://stockroom/task-status.html",
} as const;

const WIDGET_CSS = ${JSON.stringify(minCss)};
const WIDGET_VENDOR_JS = ${JSON.stringify(escapeInlineScript(vendorJs))};

function assembleWidgetHtml(title: string, widgetJs: string): string {
  return (
    \`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>\${title}</title><style>\${WIDGET_CSS}</style></head><body><div id="root"></div><script>\${WIDGET_VENDOR_JS}</script><script>\${widgetJs}</script></body></html>\`
  );
}

const ORDERS_TABLE_JS = ${JSON.stringify(escapeInlineScript(widgetScripts.ordersTable))};
const SALES_CHART_JS = ${JSON.stringify(escapeInlineScript(widgetScripts.salesChart))};
const ORDER_FORM_JS = ${JSON.stringify(escapeInlineScript(widgetScripts.orderForm))};
const TASK_STATUS_JS = ${JSON.stringify(escapeInlineScript(widgetScripts.taskStatus))};

export const WIDGET_HTML = {
  ordersTable: assembleWidgetHtml("Stockroom Orders Table", ORDERS_TABLE_JS),
  salesChart: assembleWidgetHtml("Stockroom Sales Chart", SALES_CHART_JS),
  orderForm: assembleWidgetHtml("Stockroom Order Form", ORDER_FORM_JS),
  taskStatus: assembleWidgetHtml("Stockroom Task Status", TASK_STATUS_JS),
} as const;
`;

  const generatedPath = path.join(outDir, "generated.ts");
  fs.writeFileSync(generatedPath, generatedTs, "utf8");
  console.log(`Wrote src/widgets/generated.ts (all ${WIDGETS.length} widgets deduplicated): ${formatSizes(generatedTs)}`);
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
