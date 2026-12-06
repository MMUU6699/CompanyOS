import { describe, expect, test } from 'bun:test';
import type { SessionLogTurn, ToolCallBlock } from '@kortix/sdk';
import {
  MAX_COMPUTER_STEPS,
  MAX_STEP_LINES,
  MAX_STEP_OUTPUT_CHARS,
  classifyComputerTool,
  deriveComputerDockView,
  deriveComputerState,
  deriveDesktopProxyUrl,
  deriveDesktopScreenshotUrl,
  detectNetworkRestriction,
  extractFirstCommandWord,
  formatComputerSheetCaption,
  getComputerCopy,
  isBrowserShellCommand,
  isLocalhostPreviewUrl,
  isOrchestrationTool,
  resolveComputerStepIndex,
  shouldShowComputerDock,
  stripShellEnvPrefix,
  truncateStepText,
} from './computer-steps';

function makeToolCall(overrides: Partial<ToolCallBlock> & { id: string; name: string }): ToolCallBlock {
  return {
    type: 'tool_call',
    call_id: `call_${overrides.id}`,
    kind: 'other',
    input: {},
    status: 'complete',
    result: {
      content: [{ type: 'text', text: '' }],
      is_error: false,
    },
    ...overrides,
  };
}

function makeTurn(id: string, blocks: ToolCallBlock[], live = false): SessionLogTurn {
  return {
    id,
    live,
    blocks,
  } as unknown as SessionLogTurn;
}

describe('computer-steps pure reducer & mapper', () => {
  test('classifies delegation/orchestration vs real computer tools by actual behavior and prevents blank cards', () => {
    const excludedNames = [
      'agent',
      'subagent',
      'agent_spawn',
      'agent_task',
      'agent_message',
      'agent_status',
      'task',
      'task_create',
      'task_stop',
      'send_message',
      'list_agents',
      'workflow',
      'session_spawn',
      'session_read',
      'session_get',
      'todowrite',
      'question',
      'kortix_memory',
      'kortix_schedules',
      'kortix_goals',
      'kortix_agents',
      'kortix_sessions',
      'kortix_people',
      'kortix_usage',
      'prune',
      'skill',
    ];
    for (const name of excludedNames) {
      expect(isOrchestrationTool(name)).toBe(true);
    }

    // Real computer / external / sandbox tools must NOT be blanket-excluded
    const includedComputerTools = [
      'agent-browser',
      'agent_browser',
      'bash',
      'read',
      'write',
      'edit',
      'codemode',
      'kortix_connectors',
      'kortix_apps',
      'kortix_artifacts',
      'kortix_drives',
      'mcp__github__list_issues',
    ];
    for (const name of includedComputerTools) {
      expect(isOrchestrationTool(name)).toBe(false);
    }

    const turns = [
      makeTurn(
        'turn-orch',
        [
          makeToolCall({ id: 'a1', name: 'agent', input: { prompt: 'do work' }, status: 'running', result: undefined }),
          makeToolCall({ id: 'a2', name: 'agent_spawn', input: { task: 'sub work' }, status: 'running', result: undefined }),
          makeToolCall({ id: 'm1', name: 'kortix_memory', input: { action: 'save' } }),
          makeToolCall({ id: 't1', name: 'todowrite', input: { todos: [] } }),
          makeToolCall({ id: 's1', name: 'send_message', input: { to: 'writer' } }),
          // Empty unknown tool with zero args/output must not produce a blank card
          makeToolCall({ id: 'u1', name: 'unknown_noop', input: {}, status: 'complete' }),
        ],
        true,
      ),
    ];

    const state = deriveComputerState({ turns, isBusy: true });
    expect(state.steps).toHaveLength(0);
    expect(state.activeStep).toBeNull();
    expect(state.status).toBe('working');
    expect(shouldShowComputerDock({ turns, isBusy: false })).toBe(false);
    expect(shouldShowComputerDock({ turns, isBusy: true })).toBe(true);
    expect(
      shouldShowComputerDock({
        turns,
        isBusy: false,
        sandboxUrl: 'https://api.example/v1/p/abc/4096',
      }),
    ).toBe(true);

    const dock = deriveComputerDockView(state, 'en');
    expect(dock.label).toBe('Working');
    expect(dock.label.toLowerCase()).not.toContain('agent');
    expect(dock.detail).toBeNull();
    expect(dock.dotColor).toBe('blue');
    expect(dock.dotAnimated).toBe(true);
    expect(dock.previewDimmed).toBe(false);
    expect(dock.preview.kind).toBe('inactive');
  });

  test('drives Ready -> Working -> Waiting -> Completed -> Error transitions with Manus animation strictly gated to Working', () => {
    const sandboxUrl = 'https://api.example/v1/p/abc/8000';
    const bashTurn = [
      makeTurn(
        'turn-1',
        [
          makeToolCall({
            id: 'sh1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'ls -la' },
            status: 'complete',
            result: { content: [{ type: 'text', text: 'README.md\npackage.json' }], is_error: false },
          }),
        ],
        false,
      ),
    ];

    // 1. Ready (empty) -> static green, NOT animated
    const readyEmpty = deriveComputerDockView(deriveComputerState({ turns: [], isBusy: false, sandboxUrl }), 'en');
    expect(readyEmpty.label).toBe('Ready');
    expect(readyEmpty.dotColor).toBe('green');
    expect(readyEmpty.dotAnimated).toBe(false);
    expect(readyEmpty.pulseMode).toBe('steady');

    // 2. Working -> blue animated Manus Lottie
    const working = deriveComputerDockView(deriveComputerState({ turns: bashTurn, isBusy: true, sandboxUrl }), 'en');
    expect(working.dotColor).toBe('blue');
    expect(working.dotAnimated).toBe(true);
    expect(working.pulseMode).toBe('heartbeat');

    // 3. Waiting for user (pending permission/question even while isBusy is still true) -> stops animation
    const waiting = deriveComputerDockView(
      deriveComputerState({ turns: bashTurn, isBusy: true, isWaitingForUser: true, sandboxUrl }),
      'en',
    );
    expect(waiting.label).toBe('Waiting for you');
    expect(waiting.dotColor).toBe('amber');
    expect(waiting.dotAnimated).toBe(false);
    expect(waiting.pulseMode).toBe('steady');

    // 4. Completed -> Ready, static green, NOT animated
    const completed = deriveComputerDockView(deriveComputerState({ turns: bashTurn, isBusy: false, sandboxUrl }), 'en');
    expect(completed.label).toBe('Ready');
    expect(completed.dotColor).toBe('green');
    expect(completed.dotAnimated).toBe(false);

    // 5. Error (latest turn errored, not busy) -> static red, NOT animated
    const erroredTurn = [
      { ...bashTurn[0], error: { code: 'PROVIDER_ERROR', message: 'Model failed' } } as unknown as SessionLogTurn,
    ];
    const errored = deriveComputerDockView(deriveComputerState({ turns: erroredTurn, isBusy: false, sandboxUrl }), 'en');
    expect(errored.dotColor).toBe('red');
    expect(errored.dotAnimated).toBe(false);
    expect(errored.pulseMode).toBe('alert');
  });

  test('classifies env-prefixed agent-browser, xdg-open, playwright as Browser and other shell as Terminal', () => {
    expect(stripShellEnvPrefix('DISPLAY=:1 AGENT_BROWSER_HEADED=false agent-browser open https://github.com/Simpleyyt/ai-manus')).toBe(
      'agent-browser open https://github.com/Simpleyyt/ai-manus',
    );
    expect(extractFirstCommandWord('NODE_ENV=production git status -s')).toBe('git');

    expect(isBrowserShellCommand('AGENT_BROWSER_HEADED=false agent-browser open https://github.com/Simpleyyt/ai-manus')).toBe(true);
    expect(isBrowserShellCommand('DISPLAY=:1 agent-browser snapshot -i')).toBe(true);
    expect(isBrowserShellCommand('DISPLAY=:1 xdg-open https://github.com')).toBe(true);
    expect(isBrowserShellCommand('npx playwright open https://github.com')).toBe(true);
    expect(isBrowserShellCommand('ls -la /workspace')).toBe(false);

    expect(classifyComputerTool('bash', { command: 'ls -la' }, 'shell')).toBe('terminal');
    expect(classifyComputerTool('bash', { command: 'AGENT_BROWSER_HEADED=false agent-browser open https://github.com/Simpleyyt/ai-manus' }, 'shell')).toBe('browser');
    expect(classifyComputerTool('edit', { filePath: '/workspace/app.ts' }, 'edit')).toBe('files');
    expect(classifyComputerTool('web_search', { query: 'daytona docs' }, 'web_search')).toBe('mcp');
  });

  test('isLocalhostPreviewUrl allows only real local preview servers, never external sites or voxl', () => {
    expect(isLocalhostPreviewUrl('http://localhost:3000')).toBe(true);
    expect(isLocalhostPreviewUrl('https://api.example.com/v1/p/ext-123/3000/')).toBe(true);
    expect(isLocalhostPreviewUrl('https://github.com/Simpleyyt/ai-manus')).toBe(false);
    expect(isLocalhostPreviewUrl('https://api.example.com/v1/p/ext-123/6901/')).toBe(false);
    expect(isLocalhostPreviewUrl('https://api.example.com/v1/p/ext-123/8000')).toBe(false);
  });

  test('extracts browser domain without bash header, humanized details, file diffs, and compact vs active dock states', () => {
    const turns = [
      makeTurn(
        'turn-1',
        [
          makeToolCall({
            id: 'bash-1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'NODE_ENV=test bun test src/app.test.ts', description: 'bash' },
            result: { content: [{ type: 'text', text: '\u001b[32m✓ 4 pass\u001b[0m\n0 fail' }], is_error: false, exit_code: 0 },
          }),
          makeToolCall({
            id: 'browser-1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'DISPLAY=:1 AGENT_BROWSER_HEADED=true agent-browser open https://github.com/Simpleyyt/ai-manus' },
            result: { content: [{ type: 'text', text: 'Title: Simpleyyt/ai-manus' }], is_error: false },
          }),
          makeToolCall({
            id: 'edit-1',
            name: 'edit',
            kind: 'edit',
            input: { filePath: '/workspace/src/index.ts', oldString: 'const a = 1;\n', newString: 'const a = 2;\nconst b = 3;\n' },
            result: { content: [{ type: 'text', text: 'Updated file' }], is_error: false },
          }),
        ],
        false,
      ),
    ];

    const idleState = deriveComputerState({
      turns,
      isBusy: false,
      sandboxUrl: 'https://api.example.com/v1/p/ext-123/8000',
    });

    expect(idleState.status).toBe('idle');
    expect(idleState.steps).toHaveLength(3);
    expect(idleState.desktopProxyUrl).toBe('https://api.example.com/v1/p/ext-123/6901/');
    expect(idleState.desktopScreenshotUrl).toBe('https://api.example.com/v1/p/ext-123/6901/screenshot');

    expect(idleState.steps[0].title).toBe('Terminal');
    expect(idleState.steps[0].humanDetail).toBe('bun');
    expect(idleState.steps[1].title).toBe('Browser');
    expect(idleState.steps[1].domain).toBe('github.com');
    expect(idleState.steps[2].humanDetail).toBe('index.ts');
    expect(idleState.steps[2].diffLines?.some((l) => l.type === 'added' && l.text === 'const b = 3;')).toBe(true);

    // Ready dock: green steady orb, "Ready", dimmed last preview, stepCount=3, canOpenLiveDesktop=true
    const readyDock = deriveComputerDockView(idleState, 'en', undefined, 'data:image/png;base64,AAA');
    expect(readyDock.dotColor).toBe('green');
    expect(readyDock.dotAnimated).toBe(false);
    expect(readyDock.pulseMode).toBe('steady');
    expect(readyDock.previewDimmed).toBe(true);
    expect(readyDock.label).toBe('Ready');
    expect(readyDock.stepCount).toBe(3);
    expect(readyDock.canOpenLiveDesktop).toBe(true);
    expect(readyDock.canWake).toBe(false);
    expect(readyDock.accessibilityLabel).toContain('3 steps');

    // Waking dock: amber breathing orb, "Waking the computer" + queued notice folded in
    const wakingState = deriveComputerState({
      turns: [],
      isBusy: false,
      sandboxUrl: 'https://api.example.com/v1/p/ext-123/8000',
      reachability: { checked: true, reachable: false, connection: 'waking' },
    });
    const wakingDock = deriveComputerDockView(wakingState, 'en', undefined, null, 2);
    expect(wakingDock.dotColor).toBe('amber');
    expect(wakingDock.dotAnimated).toBe(false);
    expect(wakingDock.pulseMode).toBe('breathe');
    expect(wakingDock.label).toBe('Waking the computer');
    expect(wakingDock.detail).toBe('2 queued');

    // Inactive (stopped/archived) dock: grey dormant orb, "Computer is inactive", canWake=true
    const stoppedState = deriveComputerState({
      turns: [],
      isBusy: false,
      sandboxUrl: 'https://api.example.com/v1/p/ext-123/8000',
      sandboxStatus: 'stopped',
    });
    const stoppedDock = deriveComputerDockView(stoppedState, 'en');
    expect(stoppedDock.dotColor).toBe('grey');
    expect(stoppedDock.dotAnimated).toBe(false);
    expect(stoppedDock.pulseMode).toBe('dormant');
    expect(stoppedDock.canWake).toBe(true);
    expect(stoppedDock.label).toBe('Computer is inactive');

    // Typed error dock: red alert orb + short typed reason
    const creditsErr = deriveComputerState({
      turns: [],
      isBusy: false,
      connectError: { code: 'DAYTONA_ORG_SUSPENDED', title: 'Suspended', message: 'Add credits' },
    });
    const errDock = deriveComputerDockView(creditsErr, 'en');
    expect(errDock.dotColor).toBe('red');
    expect(errDock.dotAnimated).toBe(false);
    expect(errDock.pulseMode).toBe('alert');
    expect(errDock.label).toBe('Out of credits');
    expect(errDock.accessibilityLabel).toContain('Add credits');

    // Captions & humanized titles in EN and AR (including raw `mykortix` slug normalization)
    expect(getComputerCopy('en').computerTitleFor('mykortix')).toBe("My Kortix's computer");
    expect(getComputerCopy('ar').computerTitleFor('mykortix')).toBe('حاسوب My Kortix');
    expect(getComputerCopy('en').computerTitleFor('My Kortix')).toBe("My Kortix's computer");
    expect(getComputerCopy('ar').computerTitleFor('My Kortix')).toBe('حاسوب My Kortix');
    expect(formatComputerSheetCaption('mykortix', idleState.steps[1], 'en')).toBe(
      'My Kortix is using Browser · github.com',
    );
    expect(formatComputerSheetCaption('My Kortix', idleState.steps[1], 'ar')).toBe(
      'My Kortix يستخدم المتصفح · github.com',
    );
  });

  test('maps Daytona plan egress restriction and bounds memory on 50k lines / >120 steps', () => {
    expect(detectNetworkRestriction('curl: (35) Recv failure: Connection reset by peer')).toBe(true);
    const restricted = deriveComputerState({
      turns: [
        makeTurn('t-net', [
          makeToolCall({
            id: 'nr1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'agent-browser open https://www.google.com' },
            result: { content: [{ type: 'text', text: 'net::ERR_QUIC_PROTOCOL_ERROR' }], is_error: false },
          }),
        ]),
      ],
      isBusy: false,
    });
    expect(restricted.status).toBe('network_restricted');
    const nrDock = deriveComputerDockView(restricted, 'en');
    expect(nrDock.dotColor).toBe('red');
    expect(nrDock.label).toBe('Network restricted');
    expect(nrDock.detail).toBe('google.com');
    expect(nrDock.accessibilityLabel).toContain('network restricted by your Daytona plan: google.com');

    const huge = Array.from({ length: 50_000 }, (_, i) => `line ${i}: log`).join('\n');
    const trunc = truncateStepText(huge);
    expect(trunc.truncated).toBe(true);
    expect(trunc.text.length).toBeLessThanOrEqual(MAX_STEP_OUTPUT_CHARS);
    expect(trunc.lineCount).toBeLessThanOrEqual(MAX_STEP_LINES);

    const many = Array.from({ length: 140 }, (_, i) =>
      makeToolCall({ id: `s-${i}`, name: 'bash', kind: 'shell', input: { command: `echo ${i}` } }),
    );
    const bounded = deriveComputerState({ turns: [makeTurn('t-many', many)], isBusy: false });
    expect(bounded.steps).toHaveLength(MAX_COMPUTER_STEPS);
    expect(resolveComputerStepIndex(bounded.steps, null).isLive).toBe(true);
    expect(deriveDesktopProxyUrl('https://kortix.example/v1/p/abc/8000/')).toBe('https://kortix.example/v1/p/abc/6901/');
    expect(deriveDesktopScreenshotUrl('https://kortix.example/v1/p/abc/8000/')).toBe('https://kortix.example/v1/p/abc/6901/screenshot');
  });
});
