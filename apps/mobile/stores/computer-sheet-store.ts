import { create } from 'zustand';

export type ComputerSheetTab = 'steps' | 'terminal' | 'desktop';

export interface ComputerWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ComputerSheetState {
  openSessionId: string | null;
  initialTab: ComputerSheetTab;
  originRect: ComputerWindowRect | null;
  openComputer: (
    sessionId: string,
    tab?: ComputerSheetTab,
    originRect?: ComputerWindowRect | null,
  ) => void;
  closeComputer: () => void;
}

export const useComputerSheetStore = create<ComputerSheetState>()((set) => ({
  openSessionId: null,
  initialTab: 'steps',
  originRect: null,
  openComputer: (sessionId, tab = 'steps', originRect = null) =>
    set({ openSessionId: sessionId, initialTab: tab, originRect }),
  closeComputer: () => set({ openSessionId: null, originRect: null }),
}));
