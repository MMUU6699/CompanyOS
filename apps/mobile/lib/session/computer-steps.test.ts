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
  formatComputerSheetActivity,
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

describe('computer-steps pure reducer, dock lifecycle & anti-stale guarantees', () => {
  test('shouldShowComputerDock shows banner ONLY during active execution and hides on idle, completion, waiting, stop, error, offline', () => {
    const sandboxUrl = 'https://api.example/v1/p/abc/8000';
    const completedTurn = [
      makeTurn('turn-done', [
        makeToolCall({
          id: 'b1',
          name: 'bash',
          kind: 'shell',
          input: { command: 'agent-browser open https://github.com' },
        }),
      ]),
    ];

    // Idle empty session with sandboxUrl -> HIDDEN (no lingering "Ready" dock)
    expect(shouldShowComputerDock({ turns: [], isBusy: false, sandboxUrl })).toBe(false);

    // Finished session with historical steps + sandboxUrl -> HIDDEN (no "Ready · Reading page")
    expect(shouldShowComputerDock({ turns: completedTurn, isBusy: false, sandboxUrl })).toBe(false);

    // Actively executing -> VISIBLE
    expect(shouldShowComputerDock({ turns: completedTurn, isBusy: true, sandboxUrl })).toBe(true);

    // Waiting for user question or tool permission (even while isBusy=true) -> HIDDEN
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        isWaitingForUser: true,
        sandboxUrl,
      }),
    ).toBe(false);

    // Offline -> HIDDEN
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        isOffline: true,
        sandboxUrl,
      }),
    ).toBe(false);

    // Stopped / archived sandbox -> HIDDEN
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        sandboxUrl,
        sandboxStatus: 'stopped',
      }),
    ).toBe(false);
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        sandboxUrl,
        sandboxStatus: 'archived',
      }),
    ).toBe(false);

    // Unreachable or connectError -> HIDDEN
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        sandboxUrl,
        reachability: { checked: true, reachable: false, connection: 'unreachable' },
      }),
    ).toBe(false);
    expect(
      shouldShowComputerDock({
        turns: completedTurn,
        isBusy: true,
        sandboxUrl,
        connectError: { code: 'DAYTONA_ORG_SUSPENDED', message: 'Suspended' },
      }),
    ).toBe(false);
  });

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
      'mcp__manus_tools__tool_search',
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
          makeToolCall({ id: 'u1', name: 'unknown_noop', input: {}, status: 'complete' }),
        ],
        true,
      ),
    ];

    const state = deriveComputerState({ turns, isBusy: true });
    expect(state.steps).toHaveLength(0);
    expect(state.activeStep).toBeNull();
    expect(state.currentRunStep).toBeNull();
    expect(state.isSessionLive).toBe(true);
    expect(state.status).toBe('working');

    const dock = deriveComputerDockView(state, 'en');
    expect(dock.label).toBe('Working');
    expect(dock.label.toLowerCase()).not.toContain('agent');
    expect(dock.detail).toBeNull();
    expect(dock.dotColor).toBe('blue');
    expect(dock.dotAnimated).toBe(true);
    expect(dock.previewDimmed).toBe(false);
    expect(dock.preview).toEqual({ kind: 'inactive', reason: 'working' });
  });

  test('prevents stale tool details, stale screenshots, and cross-turn step bleed into a new turn', () => {
    const sandboxUrl = 'https://api.example/v1/p/abc/8000';
    const turn1 = makeTurn(
      'turn-1',
      [
        makeToolCall({
          id: 'open-1',
          name: 'bash',
          kind: 'shell',
          input: { command: 'agent-browser open https://github.com/Simpleyyt/ai-manus' },
          result: { content: [{ type: 'text', text: 'Title: ai-manus' }], is_error: false },
        }),
        makeToolCall({
          id: 'snap-1',
          name: 'bash',
          kind: 'shell',
          input: { command: 'agent-browser snapshot -i' },
          result: { content: [{ type: 'text', text: 'nav items' }], is_error: false },
        }),
      ],
      false,
    );

    // 1. After Turn 1 finishes: same-turn browser URL carried onto snapshot step,
    //    isSessionLive=false, Ready NEVER pairs with stale "Reading page" or stale screenshot!
    const finishedState = deriveComputerState({ turns: [turn1], isBusy: false, sandboxUrl });
    expect(finishedState.status).toBe('idle');
    expect(finishedState.isSessionLive).toBe(false);
    expect(finishedState.currentRunStep).toBeNull();
    expect(finishedState.steps[1].humanDetail).toBe('Reading page');
    expect(finishedState.steps[1].domain).toBe('github.com');
    expect(finishedState.steps[1].url).toBe('https://github.com/Simpleyyt/ai-manus');

    const finishedDock = deriveComputerDockView(
      finishedState,
      'en',
      undefined,
      'data:image/png;base64,STALE_FRAME',
    );
    expect(finishedDock.detail).toBeNull();
    expect(finishedDock.preview).toEqual({ kind: 'inactive', reason: 'idle' });
    expect(finishedDock.dotAnimated).toBe(false);

    // 2. Turn 2 begins (live=true, no computer tools yet): Turn 1's browser step MUST NOT leak!
    const turn2Empty = makeTurn('turn-2', [], true);
    const turn2StartState = deriveComputerState({
      turns: [turn1, turn2Empty],
      isBusy: true,
      sandboxUrl,
    });
    expect(turn2StartState.status).toBe('working');
    expect(turn2StartState.isSessionLive).toBe(true);
    expect(turn2StartState.currentTurnId).toBe('turn-2');
    expect(turn2StartState.currentRunStep).toBeNull();
    // History still preserves Turn 1 steps for ComputerSheet scrubbing
    expect(turn2StartState.steps).toHaveLength(2);

    const turn2StartDock = deriveComputerDockView(
      turn2StartState,
      'en',
      undefined,
      'data:image/png;base64,STALE_TURN_1_FRAME',
    );
    expect(turn2StartDock.label).toBe('Working');
    expect(turn2StartDock.detail).toBeNull();
    expect(turn2StartDock.preview).toEqual({ kind: 'inactive', reason: 'working' });

    // 3. Turn 2 executes an MCP tool -> dock updates strictly from Turn 2's MCP step
    const turn2Mcp = makeTurn(
      'turn-2',
      [
        makeToolCall({
          id: 'mcp-1',
          name: 'mcp__manus_tools__tool_search',
          input: { query: 'weather api' },
          status: 'running',
          result: undefined,
        }),
      ],
      true,
    );
    const turn2McpState = deriveComputerState({
      turns: [turn1, turn2Mcp],
      isBusy: true,
      sandboxUrl,
    });
    expect(turn2McpState.currentRunStep?.surface).toBe('mcp');
    expect(turn2McpState.currentRunStep?.serverName).toBe('manus-tools');
    expect(turn2McpState.currentRunStep?.methodName).toBe('tool.search');
    const mcpDock = deriveComputerDockView(turn2McpState, 'en');
    expect(mcpDock.label).toBe('Using manus-tools');
    expect(mcpDock.detail).toBe('weather api');
    expect(mcpDock.preview).toEqual({ kind: 'mcp', label: 'manus-tools', snippet: 'weather api' });
  });

  test('drives Working -> Waiting -> Completed -> Error transitions with honest present vs past tense and truthful isLive', () => {
    const sandboxUrl = 'https://api.example/v1/p/abc/8000';
    const liveBrowserTurn = [
      makeTurn(
        'turn-live',
        [
          makeToolCall({
            id: 'b1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'agent-browser open https://github.com/Simpleyyt/ai-manus' },
            status: 'running',
            result: undefined,
          }),
        ],
        true,
      ),
    ];

    const workingState = deriveComputerState({ turns: liveBrowserTurn, isBusy: true, sandboxUrl });
    expect(workingState.isSessionLive).toBe(true);
    expect(resolveComputerStepIndex(workingState.steps, null, workingState.isSessionLive).isLive).toBe(true);
    expect(
      formatComputerSheetActivity('mykortix', workingState.steps[0], true, 'en'),
    ).toEqual({
      title: 'My Kortix is using Browser',
      subtitle: 'Browsing: https://github.com/Simpleyyt/ai-manus',
    });

    // Waiting for user -> isSessionLive=false, dock detail cleared, not animated
    const waitingState = deriveComputerState({
      turns: liveBrowserTurn,
      isBusy: true,
      isWaitingForUser: true,
      sandboxUrl,
    });
    expect(waitingState.status).toBe('waiting');
    expect(waitingState.isSessionLive).toBe(false);
    expect(resolveComputerStepIndex(waitingState.steps, null, waitingState.isSessionLive).isLive).toBe(false);
    const waitingDock = deriveComputerDockView(waitingState, 'en');
    expect(waitingDock.dotAnimated).toBe(false);
    expect(waitingDock.detail).toBeNull();

    // Completed -> past tense ("used Browser"), isLive=false even at latest step!
    const completedState = deriveComputerState({
      turns: [{ ...liveBrowserTurn[0], live: false } as unknown as SessionLogTurn],
      isBusy: false,
      sandboxUrl,
    });
    expect(completedState.status).toBe('idle');
    expect(completedState.isSessionLive).toBe(false);
    const resolvedCompleted = resolveComputerStepIndex(
      completedState.steps,
      null,
      completedState.isSessionLive,
    );
    expect(resolvedCompleted.isAtLatest).toBe(true);
    expect(resolvedCompleted.isLive).toBe(false);
    expect(
      formatComputerSheetActivity('mykortix', completedState.steps[0], false, 'en'),
    ).toEqual({
      title: 'My Kortix used Browser',
      subtitle: 'Visited: https://github.com/Simpleyyt/ai-manus',
    });
    expect(
      formatComputerSheetActivity('My Kortix', completedState.steps[0], false, 'ar'),
    ).toEqual({
      title: 'My Kortix استخدم المتصفح',
      subtitle: 'تصفّح: https://github.com/Simpleyyt/ai-manus',
    });

    // Error -> static red, not live
    const erroredState = deriveComputerState({
      turns: [{ ...liveBrowserTurn[0], live: false, error: { code: 'PROVIDER_ERROR', message: 'Model failed' } } as unknown as SessionLogTurn],
      isBusy: false,
      sandboxUrl,
    });
    expect(erroredState.status).toBe('error');
    expect(erroredState.isSessionLive).toBe(false);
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

  test('normalizes agent names, formats waking/stopped/error copy, and bounds memory on 50k lines / >120 steps', () => {
    expect(getComputerCopy('en').computerTitleFor('mykortix')).toBe("My Kortix's computer");
    expect(getComputerCopy('ar').computerTitleFor('mykortix')).toBe('حاسوب My Kortix');
    expect(getComputerCopy('en').snapshotFallbackBadge).toBe('Last snapshot · View only');
    expect(getComputerCopy('en').snapshotFallbackBadge.toLowerCase()).not.toContain('live');
    expect(getComputerCopy('ar').snapshotFallbackBadge).toBe('آخر لقطة · للمشاهدة فقط');

    const turns = [
      makeTurn(
        'turn-1',
        [
          makeToolCall({
            id: 'bash-1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'NODE_ENV=test bun test src/app.test.ts' },
            result: { content: [{ type: 'text', text: '\u001b[32m✓ 4 pass\u001b[0m\n0 fail' }], is_error: false, exit_code: 0 },
          }),
          makeToolCall({
            id: 'browser-1',
            name: 'bash',
            kind: 'shell',
            input: { command: 'agent-browser open https://github.com/Simpleyyt/ai-manus' },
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
    expect(idleState.steps[0].humanDetail).toBe('bun');
    expect(idleState.steps[1].domain).toBe('github.com');
    expect(idleState.steps[2].diffLines?.some((l) => l.type === 'added' && l.text === 'const b = 3;')).toBe(true);
    expect(formatComputerSheetCaption('mykortix', idleState.steps[1], 'en', true)).toBe(
      'My Kortix is using Browser · github.com',
    );
    expect(formatComputerSheetCaption('mykortix', idleState.steps[1], 'en', false)).toBe(
      'My Kortix used Browser · github.com',
    );

    expect(detectNetworkRestriction('curl: (35) Recv failure: Connection reset by peer')).toBe(true);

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
    expect(resolveComputerStepIndex(bounded.steps, null, false).isAtLatest).toBe(true);
    expect(resolveComputerStepIndex(bounded.steps, null, false).isLive).toBe(false);
    expect(resolveComputerStepIndex(bounded.steps, null, true).isLive).toBe(true);
    expect(deriveDesktopProxyUrl('https://kortix.example/v1/p/abc/8000/')).toBe('https://kortix.example/v1/p/abc/6901/');
    expect(deriveDesktopScreenshotUrl('https://kortix.example/v1/p/abc/8000/')).toBe('https://kortix.example/v1/p/abc/6901/screenshot');
  });
});
