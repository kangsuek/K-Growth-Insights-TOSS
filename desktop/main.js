const { app, BrowserWindow, protocol, net, ipcMain, dialog, shell } = require('electron');
const { spawn, execSync } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const nodenet = require('net');

// ─── Scheme Registration (must be before app.ready) ──────────────────────
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

// ─── Constants ───────────────────────────────────────────────────────────
// 개발 웹서버(8000)와, 그리고 V2 원본 데스크톱 앱(포트 18000)과도 충돌하지 않도록
// 이 저장소 전용 포트를 쓴다(K-Growth-Insights-TOSS/CLAUDE.md의 포트 분리 원칙과 동일).
const BACKEND_PORT = 18100;
const HEALTH_CHECK_URL = `http://localhost:${BACKEND_PORT}/api/health`;
const HEALTH_CHECK_INTERVAL_MS = 500;
const HEALTH_CHECK_TIMEOUT_MS = 60000; // 첫 실행 시 설치 시간 고려하여 60초

// ─── State ───────────────────────────────────────────────────────────────
let mainWindow = null;
let loadingWindow = null;
let backendProcess = null;
let resolvedApiKey = null; // 패키징 모드에서만 채워짐(개발 모드는 웹과 동일하게 미설정)

// ─── Path Helpers ────────────────────────────────────────────────────────
function isPackaged() {
  return app.isPackaged;
}

/** 번들된 백엔드 소스코드 경로 (읽기 전용) */
function getBundledBackendPath() {
  if (isPackaged()) {
    return path.join(process.resourcesPath, 'backend');
  }
  return path.join(__dirname, '..', 'backend');
}

/** 번들된 프론트엔드 dist 경로 (읽기 전용) */
function getFrontendDistPath() {
  if (isPackaged()) {
    return path.join(process.resourcesPath, 'frontend-dist');
  }
  return path.join(__dirname, '..', 'frontend', 'dist');
}

/**
 * 쓰기 가능한 작업 디렉토리 (패키징 모드)
 * ~/Library/Application Support/K-Growth Insights TOSS/
 */
function getWorkspacePath() {
  return app.getPath('userData');
}

// ─── Logging ─────────────────────────────────────────────────────────────
function getLogPath() {
  const logDir = path.join(getWorkspacePath(), 'logs');
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  return logDir;
}

let logStream = null;

function initLogger() {
  const logFile = path.join(getLogPath(), 'app.log');
  logStream = fs.createWriteStream(logFile, { flags: 'a' });
}

function log(level, message) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] [${level}] ${message}`;
  console.log(line);
  if (logStream) {
    logStream.write(line + '\n');
  }
}

// ─── Loading Window ──────────────────────────────────────────────────────
function createLoadingWindow() {
  loadingWindow = new BrowserWindow({
    width: 400,
    height: 320,
    frame: false,
    transparent: false,
    resizable: false,
    center: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // file://로 열면 app.asar 안의 파일을 못 읽는다(grantFileProtocolExtraPrivileges fuse를 껐기 때문,
  // electron-builder.yml). 메인 창과 같은 app:// 스킴으로 연다(registerAppProtocol의 /__loading__/ 분기).
  loadingWindow.loadURL('app://localhost/__loading__/loading.html');
}

function sendLoadingStatus(message) {
  log('INFO', `Loading status: ${message}`);
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    loadingWindow.webContents.send('backend-status', message);
  }
}

// ─── Main Window ─────────────────────────────────────────────────────────
function createMainWindow() {
  const iconPath = path.join(__dirname, 'icons', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL('app://localhost/');

  mainWindow.once('ready-to-show', () => {
    if (loadingWindow && !loadingWindow.isDestroyed()) {
      loadingWindow.close();
      loadingWindow = null;
    }
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ─── Custom Protocol (app://) ────────────────────────────────────────────

/**
 * index.html을 서빙한다. resolvedApiKey가 있으면(패키징 모드) <head> 바로 뒤에
 * window.__API_KEY__를 주입해, 빌드 시점에 고정되는 VITE_API_KEY 대신 설치마다
 * 다른 런타임 키를 정적 프론트 번들에 전달한다(frontend/src/services/api.js가 이 값을
 * 우선 사용).
 */
function serveIndexHtml(frontendDist) {
  const indexPath = path.join(frontendDist, 'index.html');
  if (!resolvedApiKey) {
    return net.fetch(`file://${indexPath}`);
  }
  const html = fs.readFileSync(indexPath, 'utf-8');
  const injected = html.replace(
    '<head>',
    `<head>\n    <script>window.__API_KEY__ = ${JSON.stringify(resolvedApiKey)};</script>`
  );
  return new Response(injected, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function registerAppProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    let urlPath = decodeURIComponent(url.pathname);

    // 로딩 창 파일(loading.html·loading.css)은 앱 코드(app.asar) 안에 있다. 메인 프로세스의 fs는
    // asar를 읽을 수 있으므로 직접 읽어 돌려준다. 허용 목록 밖의 이름은 받지 않는다.
    if (urlPath.startsWith('/__loading__/')) {
      const LOADING_FILES = { 'loading.html': 'text/html; charset=utf-8', 'loading.css': 'text/css; charset=utf-8' };
      const name = urlPath.slice('/__loading__/'.length);
      if (!Object.hasOwn(LOADING_FILES, name)) return new Response('Not found', { status: 404 });
      return new Response(fs.readFileSync(path.join(__dirname, name)), {
        headers: { 'content-type': LOADING_FILES[name] },
      });
    }

    // /api 요청은 백엔드 서버로 프록시
    if (urlPath.startsWith('/api')) {
      const backendUrl = `http://localhost:${BACKEND_PORT}${urlPath}${url.search || ''}`;
      const fetchOptions = {
        method: request.method,
        headers: request.headers,
      };
      // GET/HEAD 이외의 메서드는 body 전달
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
        fetchOptions.body = request.body;
        fetchOptions.duplex = 'half';
      }
      return net.fetch(backendUrl, fetchOptions);
    }

    // 정적 파일 서빙
    const frontendDist = path.resolve(getFrontendDistPath());

    if (urlPath === '/' || urlPath === './') {
      urlPath = '/index.html';
    }

    // urlPath는 렌더러가 요청한 값이라 '..'가 섞여 있을 수 있다. path.join은
    // 그런 세그먼트를 그대로 따라가버리므로(경로 순회), 정규화한 결과가 여전히
    // frontendDist 안에 있는지 반드시 확인한 뒤에만 그 파일을 돌려준다.
    const filePath = path.normalize(path.join(frontendDist, urlPath));
    const isInsideDist = filePath === frontendDist || filePath.startsWith(frontendDist + path.sep);

    if (isInsideDist && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      if (path.basename(filePath) === 'index.html') return serveIndexHtml(frontendDist);
      return net.fetch(`file://${filePath}`);
    }

    return serveIndexHtml(frontendDist); // SPA 라우팅 폴백
  });
}

// ─── uv 경로 탐색 ───────────────────────────────────────────────────────
function findUvPath() {
  // macOS GUI 앱은 셸 PATH를 상속받지 않으므로 직접 탐색
  const commonPaths = [
    path.join(process.env.HOME, '.local', 'bin', 'uv'),
    path.join(process.env.HOME, '.cargo', 'bin', 'uv'),
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
  ];

  for (const p of commonPaths) {
    if (fs.existsSync(p)) {
      log('INFO', `Found uv at: ${p}`);
      return p;
    }
  }

  // 마지막 시도: which
  try {
    const uvPath = execSync('which uv', { encoding: 'utf-8' }).trim();
    if (uvPath && fs.existsSync(uvPath)) {
      log('INFO', `Found uv via which: ${uvPath}`);
      return uvPath;
    }
  } catch {
    // which failed
  }

  return null;
}

// ─── .env 파일 파서 ─────────────────────────────────────────────────────
/**
 * .env 파일을 파싱하여 {key: value} 객체로 반환
 * - 빈 줄, 주석(#) 무시
 * - 플레이스홀더 값(your_*)은 제외
 */
function parseEnvFile(envPath) {
  const vars = {};
  if (!fs.existsSync(envPath)) return vars;

  const content = fs.readFileSync(envPath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;

    const key = trimmed.substring(0, eqIndex).trim();
    let value = trimmed.substring(eqIndex + 1).trim();

    // 따옴표 제거
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    // 플레이스홀더 값 제외
    if (value.startsWith('your_')) continue;

    vars[key] = value;
  }
  return vars;
}

/**
 * userData/.env에 API_KEY가 없으면 무작위로 생성해 추가한다. 데스크톱 앱은
 * 웹/로컬 개발과 달리 기본적으로 인증이 켜진 채 배포된다(나중에 터널로 외부
 * 노출해도 안전하도록).
 */
function ensureApiKey(workspace) {
  const userEnvPath = path.join(workspace, '.env');
  const vars = parseEnvFile(userEnvPath);
  if (vars.API_KEY && vars.API_KEY.trim()) return vars.API_KEY.trim();

  const generated = crypto.randomBytes(32).toString('hex');
  fs.appendFileSync(
    userEnvPath,
    `\n# 데스크톱 앱 보호용 API 키(자동 생성, 필요하면 값을 직접 바꿔도 된다)\nAPI_KEY=${generated}\n`
  );
  log('INFO', 'Generated new API_KEY for this installation');
  return generated;
}

/**
 * userData/.env 파일에서 환경 변수를 로드하여 env 객체에 병합
 * Electron이 직접 .env를 읽어서 백엔드 프로세스에 전달
 */
function loadUserEnv(env) {
  const workspace = getWorkspacePath();
  const userEnvPath = path.join(workspace, '.env');
  const userVars = parseEnvFile(userEnvPath);

  // 경로 키는 무시한다. .env.example의 `DATABASE_PATH=backend/data/kgrowth.db`는
  // 소스 체크아웃 기준 상대 경로라서, 패키징된 앱에서 그대로 쓰면 .app 번들 안을
  // 가리킨다. 경로는 항상 Electron이 userData 기준 절대 경로로 지정한다.
  const PATH_KEYS = new Set(['DATABASE_PATH', 'STOCKS_CONFIG_PATH']);

  let count = 0;
  for (const [key, value] of Object.entries(userVars)) {
    if (PATH_KEYS.has(key)) continue;
    // Electron이 명시적으로 설정한 값은 덮어쓰지 않음
    if (!env[key]) {
      env[key] = value;
      count++;
    }
  }

  log('INFO', `Loaded ${count} env vars from ${userEnvPath}`);

  // API 키 존재 여부 확인. 키는 앱의 설정 → API 키 화면에서 저장할 수 있고(data/api_keys.json,
  // 백엔드가 기동 시 적용), 이 .env는 선택 사항이다 — 여기 없다고 해서 미설정은 아니다.
  const keysFile = path.join(workspace, 'data', 'api_keys.json');
  const savedInApp = fs.existsSync(keysFile) ? '(설정 화면 저장값은 data/api_keys.json에서 별도 적용)' : '';
  if (env.TOSS_CLIENT_ID && env.TOSS_CLIENT_SECRET) {
    log('INFO', 'Toss Open API credentials found in .env');
  } else {
    log('WARN', `Toss Open API credentials not in .env — 설정 → API 키에서 입력하면 실시간 시세가 켜집니다 ${savedInApp}`);
  }
  if (env.NAVER_CLIENT_ID && env.NAVER_CLIENT_ID !== 'your_naver_client_id') {
    log('INFO', 'Naver API credentials found in .env');
  } else {
    log('WARN', `Naver API credentials not in .env — 설정 → API 키에서 입력할 수 있습니다 ${savedInApp}`);
  }
}

// ─── 백엔드 환경 설정 (패키징 모드) ─────────────────────────────────────
function fileHash(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('md5').update(content).digest('hex');
}

/**
 * 패키징된 앱의 첫 실행 시 백엔드 환경 구성
 * - .venv 생성 및 패키지 설치
 * - config, data 디렉토리 초기화
 */
async function setupBackendWorkspace(uvPath) {
  if (!isPackaged()) return true;

  const workspace = getWorkspacePath();
  const bundledBackend = getBundledBackendPath();
  const venvPath = path.join(workspace, '.venv');
  const dataDir = path.join(workspace, 'data');
  const configDir = path.join(workspace, 'config');
  const hashFile = path.join(workspace, '.requirements-hash');

  // 디렉토리 생성
  for (const dir of [dataDir, configDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // stocks.json 복사 (없을 때만)
  const bundledStocks = path.join(bundledBackend, 'config', 'stocks.json');
  const userStocks = path.join(configDir, 'stocks.json');
  if (!fs.existsSync(userStocks) && fs.existsSync(bundledStocks)) {
    fs.copyFileSync(bundledStocks, userStocks);
    log('INFO', 'Copied stocks.json to user config directory');
  }

  // kgrowth.db 시드 복사 (사용자 DB가 아직 없을 때만 — 기존 설치 데이터는 건드리지 않음).
  // build-dmg.sh가 빌드 시점의 웹 앱 DB를 resources/seed/kgrowth.db로 담아 두면,
  // 최초 실행 시 빈 DB 대신 그 데이터로 시작한다(desktop/electron-builder.yml seed 매핑).
  const seedDb = path.join(process.resourcesPath, 'seed', 'kgrowth.db');
  const userDb = path.join(dataDir, 'kgrowth.db');
  if (!fs.existsSync(userDb) && fs.existsSync(seedDb)) {
    fs.copyFileSync(seedDb, userDb);
    log('INFO', 'Seeded kgrowth.db from bundled web app data');
  }

  // 구버전 마이그레이션: 예전 빌드는 경로 환경변수 이름이 어긋나 DB·API 키를
  // .app 번들 안(Resources/backend/data/)에 썼다. 아직 남아 있으면 userData로 옮긴다.
  for (const name of ['kgrowth.db', 'api_keys.json']) {
    const legacy = path.join(bundledBackend, 'data', name);
    const target = path.join(dataDir, name);
    if (fs.existsSync(target) || !fs.existsSync(legacy)) continue;
    if (fs.statSync(legacy).size === 0) continue;
    try {
      fs.copyFileSync(legacy, target);
      log('INFO', `Migrated ${name} from app bundle to ${dataDir}`);
    } catch (err) {
      log('WARN', `Failed to migrate ${name}: ${err.message}`);
    }
  }

  // .env 복사 (없을 때만, 번들된 .env.example에서)
  const userEnv = path.join(workspace, '.env');
  if (!fs.existsSync(userEnv)) {
    const bundledEnvExample = path.join(process.resourcesPath, '.env.example');
    if (fs.existsSync(bundledEnvExample)) {
      fs.copyFileSync(bundledEnvExample, userEnv);
      log('INFO', 'Copied .env.example to user .env');
    }
  }

  // API_KEY가 없으면(신규 설치든, 이 기능이 추가되기 전 기존 설치든) 여기서 생성해
  // 채운다. startBackend()가 곧이어 부르는 loadUserEnv(env)가 이 파일을 다시 읽으므로
  // 자동으로 백엔드 프로세스 env에도 실린다.
  resolvedApiKey = ensureApiKey(workspace);

  // requirements.txt 해시 비교 → 변경 시 재설치
  const reqPath = path.join(bundledBackend, 'requirements.txt');
  const currentHash = fs.existsSync(reqPath) ? fileHash(reqPath) : '';
  const savedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf-8').trim() : '';
  const needsInstall = !fs.existsSync(venvPath) || currentHash !== savedHash;

  if (!needsInstall) {
    log('INFO', 'Backend workspace is up to date');
    return true;
  }

  // venv 생성
  if (!fs.existsSync(venvPath)) {
    sendLoadingStatus('Python 가상환경 생성 중...');
    log('INFO', 'Creating Python virtual environment...');
    try {
      execSync(`"${uvPath}" venv "${venvPath}"`, {
        cwd: bundledBackend,
        encoding: 'utf-8',
        timeout: 30000,
      });
      log('INFO', 'Virtual environment created');
    } catch (err) {
      log('ERROR', `Failed to create venv: ${err.message}`);
      dialog.showErrorBox(
        'Python 환경 생성 실패',
        `가상환경을 만들 수 없습니다.\n\nPython 3.11 이상이 설치되어 있는지 확인해주세요.\n\n${err.message}`
      );
      return false;
    }
  }

  // 패키지 설치
  sendLoadingStatus('Python 패키지 설치 중... (첫 실행 시 1~2분 소요)');
  log('INFO', 'Installing Python packages...');
  try {
    const result = execSync(
      `"${uvPath}" pip install -r "${reqPath}" --python "${path.join(venvPath, 'bin', 'python')}"`,
      {
        cwd: bundledBackend,
        encoding: 'utf-8',
        timeout: 300000, // 5분 타임아웃
        env: {
          ...process.env,
          PATH: `${path.dirname(uvPath)}:${process.env.PATH || ''}`,
          VIRTUAL_ENV: venvPath,
        },
      }
    );
    log('INFO', `Package installation output: ${result.slice(0, 500)}`);
  } catch (err) {
    log('ERROR', `Failed to install packages: ${err.message}`);
    if (err.stderr) log('ERROR', `stderr: ${err.stderr.slice(0, 1000)}`);
    dialog.showErrorBox(
      '패키지 설치 실패',
      `Python 패키지를 설치할 수 없습니다.\n\n인터넷 연결을 확인해주세요.\n\n${err.message}`
    );
    return false;
  }

  // 해시 저장
  fs.writeFileSync(hashFile, currentHash, 'utf-8');
  log('INFO', 'Backend workspace setup complete');
  return true;
}

// ─── Backend Management ──────────────────────────────────────────────────
async function isPortInUse(port) {
  return new Promise((resolve) => {
    const server = nodenet.createServer();
    server.once('error', () => resolve(true));
    server.once('listening', () => {
      server.close();
      resolve(false);
    });
    server.listen(port);
  });
}

async function startBackend() {
  // 포트가 이미 사용 중이면 에러 (다른 프로세스가 같은 포트를 사용하는 경우 방지)
  const portInUse = await isPortInUse(BACKEND_PORT);
  if (portInUse) {
    log('ERROR', `Port ${BACKEND_PORT} is already in use by another process`);
    dialog.showErrorBox(
      '포트 충돌',
      `포트 ${BACKEND_PORT}이 이미 다른 프로세스에서 사용 중입니다.\n\n` +
      `다른 K-Growth Insights TOSS 인스턴스가 실행 중인지 확인해주세요.\n` +
      `앱을 종료한 후 다시 시도해주세요.`
    );
    return false;
  }

  const uvPath = findUvPath();
  if (!uvPath) {
    dialog.showErrorBox(
      'uv를 찾을 수 없습니다',
      'Python 패키지 매니저 uv가 설치되어 있지 않습니다.\n\n' +
      '다음 명령으로 설치해주세요:\n' +
      'curl -LsSf https://astral.sh/uv/install.sh | sh\n\n' +
      '설치 후 앱을 다시 시작해주세요.'
    );
    return false;
  }

  // 패키징 모드: 워크스페이스 설정 (venv + 패키지 설치)
  if (isPackaged()) {
    const setupOk = await setupBackendWorkspace(uvPath);
    if (!setupOk) return false;
  }

  sendLoadingStatus('백엔드 서버를 시작하는 중...');

  const backendPath = getBundledBackendPath();
  const env = {
    ...process.env,
    PATH: `${path.dirname(uvPath)}:${process.env.PATH || ''}`,
    CORS_ORIGINS: 'http://localhost:5173,http://localhost:3000,app://localhost',
  };

  let pythonCmd;
  let args;

  if (isPackaged()) {
    // 패키징 모드: workspace의 venv Python으로 직접 실행
    const workspace = getWorkspacePath();
    const venvPython = path.join(workspace, '.venv', 'bin', 'python');
    const dataDir = path.join(workspace, 'data');
    const configDir = path.join(workspace, 'config');

    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    pythonCmd = venvPython;
    args = ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(BACKEND_PORT), '--no-access-log'];

    // 환경 변수로 경로 설정 (백엔드 코드가 읽기 전용 번들 외부에 쓸 수 있도록).
    // 이름은 backend/app/config.py가 읽는 키와 정확히 같아야 한다.
    // (예전엔 DATABASE_URL/STOCK_CONFIG_PATH로 넘겨 무시됐고, 그 결과 DB·API 키가
    //  .app 번들 안에 쓰여 DMG 재설치 때 통째로 지워졌다.)
    env.DATABASE_PATH = path.join(dataDir, 'kgrowth.db');
    env.STOCKS_CONFIG_PATH = path.join(configDir, 'stocks.json');
    env.VIRTUAL_ENV = path.join(workspace, '.venv');
    // 백엔드 소스는 .app 번들 안에 있어, 그대로 두면 Python이 번들 안에 __pycache__를 써서
    // 코드 서명 봉인이 깨진다(codesign --verify 실패). 바이트코드 캐시는 userData 아래에 둔다.
    env.PYTHONPYCACHEPREFIX = path.join(workspace, '.pycache');
    env.LOG_LEVEL = 'INFO';

    // userData/.env에서 Naver API 키 등 사용자 설정 로드
    // (설정 페이지에서 저장한 API 키는 백엔드가 data/api_keys.json에서 직접 읽는다.)
    loadUserEnv(env);

    log('INFO', `Starting backend: ${pythonCmd} ${args.join(' ')}`);
    log('INFO', `CWD: ${backendPath}`);
    log('INFO', `DATABASE_PATH: ${env.DATABASE_PATH}`);
    log('INFO', `STOCKS_CONFIG_PATH: ${env.STOCKS_CONFIG_PATH}`);
  } else {
    // 개발 모드: uv run 사용
    pythonCmd = uvPath;
    args = ['run', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(BACKEND_PORT), '--no-access-log'];
    log('INFO', `Starting backend (dev): ${pythonCmd} ${args.join(' ')}`);
  }

  backendProcess = spawn(pythonCmd, args, {
    cwd: backendPath,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // stdout/stderr 로깅
  backendProcess.stdout.on('data', (data) => {
    log('BACKEND', data.toString().trim());
  });

  backendProcess.stderr.on('data', (data) => {
    log('BACKEND-ERR', data.toString().trim());
  });

  backendProcess.on('error', (err) => {
    log('ERROR', `Failed to start backend: ${err.message}`);
    dialog.showErrorBox(
      '백엔드 시작 실패',
      `서버를 시작할 수 없습니다: ${err.message}`
    );
  });

  backendProcess.on('exit', (code, signal) => {
    log('INFO', `Backend exited with code=${code}, signal=${signal}`);
    backendProcess = null;
  });

  return true;
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(HEALTH_CHECK_URL, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForBackend() {
  sendLoadingStatus('백엔드 준비 대기 중...');

  const startTime = Date.now();
  while (Date.now() - startTime < HEALTH_CHECK_TIMEOUT_MS) {
    // 백엔드 프로세스가 죽었으면 더 이상 대기하지 않음
    if (!backendProcess) {
      log('ERROR', 'Backend process exited before becoming ready');
      dialog.showErrorBox(
        '백엔드 시작 실패',
        '백엔드 서버가 시작 중 종료되었습니다.\n\n' +
        `상세 로그: ${path.join(getLogPath(), 'app.log')}`
      );
      return false;
    }

    const healthy = await checkHealth();
    if (healthy) {
      sendLoadingStatus('앱을 로드하는 중...');
      log('INFO', `Backend ready after ${Date.now() - startTime}ms`);
      return true;
    }
    await new Promise((r) => setTimeout(r, HEALTH_CHECK_INTERVAL_MS));
  }

  // 타임아웃 시 로그 경로 안내
  const logPath = path.join(getLogPath(), 'app.log');
  dialog.showErrorBox(
    '서버 시작 시간 초과',
    '백엔드 서버가 시작되지 않았습니다.\n\n' +
    'Python 3.11+ 및 uv가 설치되어 있는지 확인해주세요.\n\n' +
    `상세 로그: ${logPath}`
  );
  return false;
}

function stopBackend() {
  if (backendProcess) {
    log('INFO', 'Stopping backend process...');
    backendProcess.kill('SIGTERM');

    setTimeout(() => {
      if (backendProcess) {
        log('WARN', 'Force killing backend process...');
        backendProcess.kill('SIGKILL');
        backendProcess = null;
      }
    }, 5000);
  }
}

// ─── 외부 링크 처리 ──────────────────────────────────────────────────────
// 뉴스·네이버 증권 같은 외부 페이지가 앱 창(preload 상속) 안에서 열리지 않도록, 새 창 요청과
// 앱 밖으로의 이동은 모두 막고 http(s) 주소만 기본 브라우저로 넘긴다.
function isExternalHttpUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isInAppUrl(url) {
  // 로딩 창까지 모두 app://로 열므로 file://은 앱 내부로 보지 않는다.
  return url.startsWith('app://localhost/');
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isInAppUrl(url)) return;
    event.preventDefault();
    if (isExternalHttpUrl(url)) shell.openExternal(url);
  });
});

// ─── IPC Handlers ────────────────────────────────────────────────────────
function setupIpcHandlers() {
  ipcMain.handle('get-app-version', () => app.getVersion());
}

// ─── App Lifecycle ───────────────────────────────────────────────────────
app.whenReady().then(async () => {
  initLogger();
  log('INFO', `App starting (packaged=${isPackaged()})`);
  log('INFO', `Platform: ${process.platform} ${process.arch}`);
  log('INFO', `Electron: ${process.versions.electron}`);
  log('INFO', `userData: ${getWorkspacePath()}`);

  registerAppProtocol();
  setupIpcHandlers();
  createLoadingWindow();

  const started = await startBackend();
  if (!started) {
    app.quit();
    return;
  }

  const ready = await waitForBackend();
  if (!ready) {
    stopBackend();
    app.quit();
    return;
  }

  createMainWindow();
});

app.on('window-all-closed', () => {
  stopBackend();
  app.quit();
});

app.on('before-quit', () => {
  stopBackend();
});

app.on('activate', () => {
  if (mainWindow === null && !loadingWindow) {
    createMainWindow();
  }
});
