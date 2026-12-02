import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { create } from 'zustand';
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from '@myaioffice/shared';
import HomePage from '@/app/page';

const useSmokeStore = create<{ count: number }>(() => ({ count: 1 }));

describe('web dependency smoke', () => {
  it('renders React 19 component with @ alias, zustand, lucide-react, and shared', () => {
    render(<HomePage />);
    expect(screen.getByText(/MyAiOffice Hazırlanıyor/i)).toBeTruthy();
    expect(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxBudgetUsd).toBe(2);
    expect(useSmokeStore.getState().count).toBe(1);
  });
});
