import { useEffect, useState } from 'react';

export type Theme = 'dark' | 'light';
const KEY = 'cuzdan.theme';

function initial(): Theme {
  const saved = localStorage.getItem(KEY);
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function apply(t: Theme): void {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'light' ? '#f4f6fa' : '#0b0d12');
}

apply(initial());

/** Seçilen tema localStorage'da kalır; ilk açılışta işletim sisteminin tercihi kullanılır. */
export function useTheme(): [Theme, () => void] {
  const [t, setT] = useState<Theme>(initial);
  useEffect(() => {
    apply(t);
    localStorage.setItem(KEY, t);
  }, [t]);
  return [t, () => setT((x) => (x === 'dark' ? 'light' : 'dark'))];
}
