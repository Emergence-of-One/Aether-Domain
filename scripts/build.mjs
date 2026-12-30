import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist', 'fresnel');
const DIST_SERVER_DIR = path.join(DIST_DIR, 'server');

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function buildApp() {
  const angularJsonPath = path.join(ROOT_DIR, 'angular.json');
  const angularConfig = JSON.parse(fs.readFileSync(angularJsonPath, 'utf-8'));

  // Temporarily omit outputMode during ng build so @angular-devkit/build-angular:application
  // builds dist/fresnel/browser without requiring @angular/ssr, then restore outputMode: "server"
  // in finally so AI Studio's archive handler packages the full-stack server bundle (app.tar.gz).
  const cliConfig = structuredClone(angularConfig);
  if (cliConfig?.projects?.fresnel?.architect?.build?.options) {
    delete cliConfig.projects.fresnel.architect.build.options.outputMode;
  }

  fs.writeFileSync(angularJsonPath, JSON.stringify(cliConfig, null, 2) + '\n', 'utf-8');

  let buildStatus = 0;
  try {
    const ngBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'ng');
    const res = spawnSync(ngBin, ['build'], {
      cwd: ROOT_DIR,
      stdio: 'inherit'
    });
    buildStatus = res.status ?? 1;
  } finally {
    if (angularConfig?.projects?.fresnel?.architect?.build?.options) {
      angularConfig.projects.fresnel.architect.build.options.outputMode = 'server';
    }
    fs.writeFileSync(angularJsonPath, JSON.stringify(angularConfig, null, 2) + '\n', 'utf-8');
  }

  if (buildStatus !== 0) {
    process.exit(buildStatus);
  }

  // Persist non-secret phantom-gdemo-1 runtime metadata into server/runtime-env.json.
  // Private API keys (GEMINI_API_KEY, HCODE_API_KEY / Hostafricaautomahcode) remain strictly
  // in server process.env at runtime and are never written into dist/ build artifacts.
  const baseRuntimeEnvPayload = {
    GCP_PROJECT: 'phantom-gdemo-1',
    GCP_PROJECT_NUMBER: '20833501260',
    GCP_LOCATION: 'global',
    FRESNEL_GCP_PROJECT: 'phantom-gdemo-1',
    MANAGED_AGENT: 'antigravity-preview-09-2026',
    MODEL: 'gemini-4-argon',
    FALLBACK_MODEL: 'gemini-3.8-flash'
  };
  fs.writeFileSync(
    path.join(ROOT_DIR, 'server', 'runtime-env.json'),
    JSON.stringify(baseRuntimeEnvPayload, null, 2) + '\n',
    'utf-8'
  );

  // Copy backend server/, agent/, public/, server.ts, and metadata.json into dist/fresnel/
  fs.mkdirSync(DIST_SERVER_DIR, { recursive: true });
  copyDirRecursive(path.join(ROOT_DIR, 'server'), DIST_SERVER_DIR);
  copyDirRecursive(path.join(ROOT_DIR, 'agent'), path.join(DIST_DIR, 'agent'));
  copyDirRecursive(path.join(ROOT_DIR, 'public'), path.join(DIST_DIR, 'public'));

  fs.writeFileSync(
    path.join(DIST_SERVER_DIR, 'runtime-env.json'),
    JSON.stringify(baseRuntimeEnvPayload, null, 2) + '\n',
    'utf-8'
  );

  for (const staleSecretFile of [
    path.join(DIST_DIR, '.dev.env.json'),
    path.join(DIST_SERVER_DIR, '.dev.env.json')
  ]) {
    if (fs.existsSync(staleSecretFile)) {
      fs.rmSync(staleSecretFile, { force: true });
    }
  }

  for (const rootFile of ['server.ts', 'metadata.json', '.env.example', 'firebase-applet-config.json']) {
    const srcFile = path.join(ROOT_DIR, rootFile);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(DIST_DIR, rootFile));
    }
  }

  // Create & bundle dist/fresnel/server/server.mjs so Cloud Run has all server npm packages
  // (@google/genai, @supabase/supabase-js, etc.) self-contained without needing /workspace/node_modules.
  const entrySource = `import { startFresnelServer, resolvePortAndHost } from './index.js';

const { port, host } = resolvePortAndHost();
startFresnelServer(port, host);
`;
  const serverMjsOut = path.join(DIST_SERVER_DIR, 'server.mjs');
  const esbuild = await import('esbuild');
  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: DIST_SERVER_DIR,
      sourcefile: 'server-entry.mjs',
      loader: 'js'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: serverMjsOut,
    nodePaths: [path.join(ROOT_DIR, 'node_modules')],
    banner: {
      js: `import { createRequire as __fresnelCreateRequire } from 'node:module';\nconst require = __fresnelCreateRequire(import.meta.url);`
    },
    logLevel: 'warning'
  });
}

await buildApp();
