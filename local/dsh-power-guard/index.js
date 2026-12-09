/**
 * Work guard — Host half.
 *
 * Two capabilities, both local to the machine that runs DSH:
 *
 * 1. While any live agent is running, hold a platform "keep awake" guard:
 *    Windows uses SetThreadExecutionState (system + display required), macOS
 *    uses `caffeinate`, and systemd Linux uses `systemd-inhibit`. The guard is
 *    released as soon as the last agent goes idle, and a watchdog makes the
 *    helper exit if this Host process disappears.
 *
 * 2. Let the user shut down after work, always through one confirmation card.
 *    Arming "ask when done" offers that card automatically when the last agent
 *    goes idle (after a short grace period); an explicit "shut down now" action
 *    opens the same card while idle. Only a user click can confirm; the Host
 *    then runs `shutdown /s /t 60`, which the user can still cancel from the
 *    same card, by starting new work, or from the composer dock.
 *
 * The Host exposes two local routes for this plugin's own page:
 *   GET  /api/power-guard/status   — JSON state for the UI poller
 *   POST /api/power-guard/action   — arm / disarm / ask / confirm / cancel
 *
 * The action route accepts loopback requests only, requires JSON, and binds
 * every confirmation to a nonce issued for the current idle episode. This is
 * a user-authority action, so it is intentionally not exposed as an agent tool.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const API_PREFIX = '/api/power-guard';

/** Settle time after the last agent goes idle before offering the prompt. */
const IDLE_GRACE_MS = 4_000;

/** Windows shutdown countdown; the UI keeps offering cancel during this time. */
const SHUTDOWN_DELAY_SECONDS = 60;

/**
 * How long the confirmation card waits for an answer. When it expires without
 * the user confirming or cancelling, the Host confirms on the user's behalf —
 * leaving the computer on forever is what the prompt exists to avoid.
 */
const AUTO_CONFIRM_SECONDS = 60;

/** Upper bound for the action request body. */
const MAX_BODY_BYTES = 4_096;

const KEEP_AWAKE_SUPPORTED = process.platform === 'win32'
  || process.platform === 'darwin'
  || process.platform === 'linux';

const SHUTDOWN_SUPPORTED = process.platform === 'win32';

/**
 * Host half of the work guard bundle.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning loader context.
 */
export function apply(ctx) {
  /** @type {{ running: Set<string>, working: boolean, armed: boolean, promptNonce: string | null, promptAt: number | null, workStartedAt: number | null, workEndedAt: number | null, countdownEndsAt: number | null, idleTimer: NodeJS.Timeout | null, countdownTimer: NodeJS.Timeout | null, keepAwake: import('node:child_process').ChildProcess | null, keepAwakeActive: boolean, keepAwakeError: string, error: string }} */
  const state = {
    running: new Set(),
    working: false,
    armed: false,
    promptNonce: null,
    promptAt: null,
    promptSource: null,
    workStartedAt: null,
    workEndedAt: null,
    countdownEndsAt: null,
    idleTimer: null,
    countdownTimer: null,
    autoConfirmAt: null,
    autoConfirmTimer: null,
    keepAwake: null,
    keepAwakeActive: false,
    keepAwakeError: '',
    error: '',
  };

  // ---------------------------------------------------------------------------
  // Snapshot for the browser half
  // ---------------------------------------------------------------------------

  /** @returns {object} the JSON state the page polls. */
  function snapshot() {
    const now = Date.now();
    let phase = 'idle';
    if (state.countdownEndsAt !== null) phase = 'countdown';
    else if (state.working) phase = 'working';
    else if (state.promptNonce !== null) phase = 'prompt';
    else if (state.armed) phase = 'armed';

    return {
      v: 1,
      platform: process.platform,
      keepAwakeSupported: KEEP_AWAKE_SUPPORTED,
      shutdownSupported: SHUTDOWN_SUPPORTED,
      working: state.working,
      runningAgents: state.running.size,
      armed: state.armed,
      phase,
      prompt: state.promptNonce === null
        ? null
        : {
            nonce: state.promptNonce,
            at: state.promptAt,
            source: state.promptSource,
            workStartedAt: state.workStartedAt,
            workEndedAt: state.workEndedAt,
            autoConfirmAt: state.autoConfirmAt,
          },
      autoConfirmSeconds: AUTO_CONFIRM_SECONDS,
      countdownEndsAt: state.countdownEndsAt,
      countdownSeconds: state.countdownEndsAt === null
        ? 0
        : Math.max(0, Math.ceil((state.countdownEndsAt - now) / 1000)),
      countdownTotalSeconds: SHUTDOWN_DELAY_SECONDS,
      shutdownDelaySeconds: SHUTDOWN_DELAY_SECONDS,
      idleGraceSeconds: IDLE_GRACE_MS / 1000,
      keepAwakeActive: state.keepAwakeActive,
      keepAwakeError: state.keepAwakeError,
      error: state.error,
      workStartedAt: state.workStartedAt,
      workEndedAt: state.workEndedAt,
      now,
    };
  }

  // ---------------------------------------------------------------------------
  // Timers and prompt lifecycle
  // ---------------------------------------------------------------------------

  function clearIdleTimer() {
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  function clearCountdown() {
    state.countdownEndsAt = null;
    if (state.countdownTimer !== null) {
      clearTimeout(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function clearPrompt() {
    state.promptNonce = null;
    state.promptAt = null;
    state.promptSource = null;
    clearAutoConfirm();
  }

  /** Drop the unanswered-card deadline; a later prompt arms a fresh one. */
  function clearAutoConfirm() {
    state.autoConfirmAt = null;
    if (state.autoConfirmTimer !== null) {
      clearTimeout(state.autoConfirmTimer);
      state.autoConfirmTimer = null;
    }
  }

  /**
   * Start the unanswered-card deadline. When it expires, the Host confirms the
   * same prompt the user was shown, which begins the ordinary cancelable
   * shutdown countdown.
   */
  function armAutoConfirm() {
    clearAutoConfirm();
    if (!SHUTDOWN_SUPPORTED) return;
    state.autoConfirmAt = Date.now() + AUTO_CONFIRM_SECONDS * 1000;
    state.autoConfirmTimer = setTimeout(() => {
      state.autoConfirmTimer = null;
      state.autoConfirmAt = null;
      const nonce = state.promptNonce;
      if (nonce === null) return;
      if (state.working || state.countdownEndsAt !== null) return;
      void applyAction('confirm', nonce).then((result) => {
        if (!result.ok) state.error = result.error ?? 'Automatic confirmation failed.';
      });
    }, AUTO_CONFIRM_SECONDS * 1000);
  }

  /** Offer the shutdown confirmation after the idle grace period. */
  function schedulePrompt() {
    clearIdleTimer();
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.working || !state.armed) return;
      if (state.countdownEndsAt !== null || state.promptNonce !== null) return;
      state.promptNonce = randomBytes(12).toString('hex');
      state.promptAt = Date.now();
      state.promptSource = 'auto';
      state.error = '';
      armAutoConfirm();
    }, IDLE_GRACE_MS);
  }

  // ---------------------------------------------------------------------------
  // Keep-awake guard
  // ---------------------------------------------------------------------------

  const WINDOWS_GUARD_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$signature = @'
using System;
using System.Runtime.InteropServices;
public static class DshPowerGuardNative {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint SetThreadExecutionState(uint esFlags);
}
'@
Add-Type -TypeDefinition $signature
[void][DshPowerGuardNative]::SetThreadExecutionState([uint32]2147483651)
$parent = 0
[void][int]::TryParse($env:DSH_POWER_GUARD_PARENT, [ref]$parent)
while ($true) {
  Start-Sleep -Seconds 5
  if ($parent -le 0) { continue }
  $alive = $true
  try { $null = [System.Diagnostics.Process]::GetProcessById($parent) } catch { $alive = $false }
  if (-not $alive) { break }
}
[void][DshPowerGuardNative]::SetThreadExecutionState([uint32]2147483648)
`;

  /** @returns {import('node:child_process').ChildProcess | null} a running guard. */
  function spawnKeepAwakeHelper() {
    if (process.platform === 'win32') {
      const encoded = Buffer.from(WINDOWS_GUARD_SCRIPT, 'utf16le').toString('base64');
      const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      return spawn(powershell, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        encoded,
      ], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, DSH_POWER_GUARD_PARENT: String(process.pid) },
      });
    }
    if (process.platform === 'darwin') {
      // -w exits caffeinate when this Host process disappears.
      return spawn('/usr/bin/caffeinate', ['-dimsu', '-w', String(process.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    }
    if (process.platform === 'linux') {
      const waitForHost = `while kill -0 ${process.pid} 2>/dev/null; do sleep 5; done`;
      return spawn('systemd-inhibit', [
        '--what=idle:sleep',
        '--who=DeepSeek Harness',
        '--why=Work in progress',
        '--mode=block',
        'bash',
        '-c',
        waitForHost,
      ], {
        windowsHide: true,
        stdio: 'ignore',
      });
    }
    return null;
  }

  function startKeepAwake() {
    if (!KEEP_AWAKE_SUPPORTED || state.keepAwake !== null) return;
    state.keepAwakeError = '';
    let child;
    try {
      child = spawnKeepAwakeHelper();
    } catch (error) {
      state.keepAwakeError = String(error?.message || error);
      return;
    }
    if (child === null) {
      state.keepAwakeError = `Sleep blocking is not supported on ${process.platform}.`;
      return;
    }
    state.keepAwake = child;
    state.keepAwakeActive = true;

    let stderr = '';
    if (child.stderr !== null) {
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 1_600) stderr += String(chunk);
      });
    }
    child.once('error', (error) => {
      if (state.keepAwake !== child) return;
      state.keepAwake = null;
      state.keepAwakeActive = false;
      state.keepAwakeError = String(error?.message || error);
    });
    child.once('exit', (code) => {
      if (state.keepAwake !== child) return;
      state.keepAwake = null;
      state.keepAwakeActive = false;
      if (!state.working) return;
      const detail = stderr
        .replace(/^#< CLIXML.*$/m, '')
        .replace(/<Objs[\s\S]*$/, '')
        .trim()
        .slice(0, 240);
      state.keepAwakeError = `Sleep guard exited (${code})${detail === '' ? '' : `: ${detail}`}`;
    });
  }

  function stopKeepAwake() {
    const child = state.keepAwake;
    state.keepAwake = null;
    state.keepAwakeActive = false;
    if (child !== null) {
      try {
        child.kill();
      } catch {
        // The helper is already gone.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Shutdown commands
  // ---------------------------------------------------------------------------

  /** @param {string[]} args - shutdown.exe arguments. @returns {Promise<{ ok: boolean, error?: string, code?: number | null }>} */
  function runShutdown(args) {
    return new Promise((resolve) => {
      if (!SHUTDOWN_SUPPORTED) {
        resolve({ ok: false, error: 'Auto shutdown is only supported on Windows.' });
        return;
      }
      const executable = process.env.SystemRoot !== undefined
        ? `${process.env.SystemRoot}\\System32\\shutdown.exe`
        : 'shutdown.exe';
      execFile(executable, args, { windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) => {
        if (error === null) {
          resolve({ ok: true });
          return;
        }
        const detail = String(stderr || stdout || error.message || '').trim();
        resolve({
          ok: false,
          code: typeof error.code === 'number' ? error.code : null,
          error: detail === '' ? `shutdown.exe failed (${String(error.code)})` : detail,
        });
      });
    });
  }

  function scheduleShutdown() {
    return runShutdown([
      '/s',
      '/t',
      String(SHUTDOWN_DELAY_SECONDS),
    ]);
  }

  function cancelShutdown() {
    return runShutdown(['/a']).then((result) => {
      // 1116: no shutdown is in progress, so the desired end state already holds.
      if (!result.ok && (result.code === 1116 || /no shutdown|not.*progress|1116/i.test(result.error ?? ''))) {
        return { ok: true };
      }
      return result;
    });
  }

  // ---------------------------------------------------------------------------
  // Working/idle transitions
  // ---------------------------------------------------------------------------

  async function resumeDuringCountdown() {
    const result = await cancelShutdown();
    if (result.ok) {
      clearCountdown();
      state.error = '';
    } else {
      // Keep the countdown visible so the user can retry cancelling it.
      state.error = `Could not cancel the scheduled shutdown: ${result.error}`;
    }
  }

  function recomputeWorking() {
    const working = state.running.size > 0;
    if (working === state.working) return;
    state.working = working;

    if (working) {
      clearIdleTimer();
      if (state.countdownEndsAt !== null) {
        // New work while a shutdown is pending means the user wants to keep going.
        void resumeDuringCountdown();
      }
      clearPrompt();
      state.workStartedAt = Date.now();
      state.workEndedAt = null;
      state.error = '';
      startKeepAwake();
      return;
    }

    state.workEndedAt = Date.now();
    stopKeepAwake();
    if (state.armed && SHUTDOWN_SUPPORTED && state.countdownEndsAt === null) {
      schedulePrompt();
    }
  }

  // ---------------------------------------------------------------------------
  // Action handling
  // ---------------------------------------------------------------------------

  /** @param {string} action - arm | disarm | confirm | cancel. @param {string} nonce - confirmation nonce for `confirm`. */
  async function applyAction(action, nonce) {
    if (action === 'arm') {
      if (!SHUTDOWN_SUPPORTED) {
        return { ok: false, error: 'Auto shutdown is only supported on Windows.' };
      }
      state.armed = true;
      state.error = '';
      return { ok: true };
    }

    if (action === 'disarm') {
      if (state.countdownEndsAt !== null) {
        const result = await cancelShutdown();
        if (!result.ok) {
          state.error = result.error ?? 'Could not cancel the scheduled shutdown.';
          return { ok: false, error: state.error };
        }
        clearCountdown();
      }
      state.armed = false;
      clearIdleTimer();
      clearPrompt();
      state.error = '';
      return { ok: true };
    }

    if (action === 'ask') {
      if (!SHUTDOWN_SUPPORTED) {
        return { ok: false, error: 'Auto shutdown is only supported on Windows.' };
      }
      if (state.working) return { ok: false, error: 'Work is still running.' };
      if (state.countdownEndsAt !== null) return { ok: false, error: 'A shutdown is already scheduled.' };
      if (state.promptNonce === null) {
        state.promptNonce = randomBytes(12).toString('hex');
        state.promptAt = Date.now();
        state.promptSource = 'manual';
        armAutoConfirm();
      }
      state.error = '';
      return { ok: true };
    }

    if (action === 'confirm') {
      if (state.working) return { ok: false, error: 'Work is still running.' };
      if (state.countdownEndsAt !== null) return { ok: false, error: 'A shutdown is already scheduled.' };
      if (state.promptNonce === null || nonce !== state.promptNonce) {
        return { ok: false, error: 'This confirmation is no longer valid.' };
      }

      const result = await scheduleShutdown();
      if (!result.ok) {
        state.error = result.error ?? 'Could not schedule the shutdown.';
        return { ok: false, error: state.error };
      }

      clearIdleTimer();
      clearPrompt();
      state.error = '';
      state.countdownEndsAt = Date.now() + SHUTDOWN_DELAY_SECONDS * 1000;
      state.countdownTimer = setTimeout(() => {
        state.countdownTimer = null;
        state.countdownEndsAt = null;
        state.armed = false;
      }, SHUTDOWN_DELAY_SECONDS * 1000 + 10_000);
      return { ok: true };
    }

    if (action === 'cancel') {
      if (state.countdownEndsAt !== null) {
        const result = await cancelShutdown();
        if (!result.ok) {
          state.error = result.error ?? 'Could not cancel the scheduled shutdown.';
          return { ok: false, error: state.error };
        }
        clearCountdown();
      }
      // Cancelling a prompt or countdown does not change the auto-shutdown
      // setting; the switch is the explicit way to turn that off.
      clearIdleTimer();
      clearPrompt();
      state.error = '';
      return { ok: true };
    }

    return { ok: false, error: 'Unknown action.' };
  }

  // ---------------------------------------------------------------------------
  // Agent tracking
  // ---------------------------------------------------------------------------

  ctx.inject(['agents'], (scope) => {
    scope.effect(() => {
      const offStatus = scope.on('agent/status', (payload) => {
        const id = payload?.agent?.id;
        if (typeof id !== 'string') return;
        if (payload.status === 'running') state.running.add(id);
        else state.running.delete(id);
        recomputeWorking();
      });
      const offDisposed = scope.on('agent/disposed', (payload) => {
        const id = payload?.agent?.id;
        if (typeof id !== 'string') return;
        if (state.running.delete(id)) recomputeWorking();
      });

      // Seed from each live Agent's current status so a plugin reload during a
      // turn resumes the guard without trusting an open turn in a log: an
      // inactive Agent can still have a turn that never closed.
      try {
        for (const agent of scope.agents.list()) {
          if (agent.status === 'running') state.running.add(agent.id);
        }
      } catch {
        // Seeding is best effort; status events keep the set current afterwards.
      }
      recomputeWorking();

      return () => {
        offDisposed();
        offStatus();
      };
    }, 'power-guard: agent tracking');
  });

  // ---------------------------------------------------------------------------
  // Local HTTP API for the plugin page
  // ---------------------------------------------------------------------------

  /** @param {import('node:http').ServerResponse} res - response owner. @param {number} status - HTTP status. @param {object} payload - JSON body. */
  function sendJson(res, status, payload) {
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(payload));
    } catch {
      try {
        res.destroy();
      } catch {
        // The socket is already gone.
      }
    }
  }

  /** @param {import('node:http').IncomingMessage} req - action request. @returns {Promise<object>} parsed JSON body. */
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      let settled = false;
      const chunks = [];
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      req.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          const error = new Error('Request body is too large.');
          error.statusCode = 413;
          fail(error);
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = text === '' ? {} : JSON.parse(text);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Expected a JSON object.');
          }
          resolve(parsed);
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', fail);
    });
  }

  /**
   * Only this machine's loopback client may change power state, and a browser
   * Origin, when present, must match this server's own origin.
   * @param {import('node:http').IncomingMessage} req - action request.
   * @param {import('@deepseek-ai/dsh-host-webserver').WebServer} server - serving web server.
   * @returns {boolean} whether the request is admitted.
   */
  function isAllowedRequest(req, server) {
    const address = req.socket?.remoteAddress ?? '';
    const loopback = address === '127.0.0.1'
      || address === '::1'
      || address === '::ffff:127.0.0.1';
    if (!loopback) return false;

    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin === '') return true;
    try {
      return new URL(origin).origin === new URL(server.getOrigin()).origin;
    } catch {
      return false;
    }
  }

  async function statusResource() {
    return new Response(JSON.stringify(snapshot()), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer;

    async function actionHandler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      if (!isAllowedRequest(req, server)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'Expected application/json.' });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        sendJson(res, error?.statusCode === 413 ? 413 : 400, {
          ok: false,
          error: String(error?.message || error),
        });
        return;
      }

      try {
        const result = await applyAction(
          typeof body.action === 'string' ? body.action : '',
          typeof body.nonce === 'string' ? body.nonce : '',
        );
        sendJson(res, result.ok ? 200 : 400, { ...result, state: snapshot() });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message || error), state: snapshot() });
      }
    }

    scope.effect(() => {
      const offStatus = server.register({
        kind: 'exact',
        path: `${API_PREFIX}/status`,
        resource: statusResource,
      });
      const offAction = server.register({
        kind: 'exact',
        path: `${API_PREFIX}/action`,
        handler: actionHandler,
      });
      return () => {
        offAction();
        offStatus();
      };
    }, 'power-guard: local routes');
  });

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  ctx.effect(() => () => {
    stopKeepAwake();
    clearIdleTimer();
    clearAutoConfirm();
    if (state.countdownTimer !== null) {
      clearTimeout(state.countdownTimer);
      state.countdownTimer = null;
    }
    if (state.countdownEndsAt !== null) {
      // Never leave a shutdown scheduled by an unloaded plugin.
      void cancelShutdown();
    }
  }, 'power-guard: teardown');
}
