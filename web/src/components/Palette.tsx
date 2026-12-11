import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons';

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  icon: string;
  run: () => void;
}

/** Ctrl+K (veya /) ile açılan komut paleti: sayfalar ve hızlı eylemler arasında klavyeyle gezinme. */
export function Palette({ items }: { items: PaletteItem[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest?.('input, textarea, select');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === '/' && !typing && !open) {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === 'Escape') setOpen(false);
    };
    const ext = () => setOpen(true);
    window.addEventListener('keydown', on);
    window.addEventListener('palette:open', ext);
    return () => {
      window.removeEventListener('keydown', on);
      window.removeEventListener('palette:open', ext);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setQ('');
      setI(0);
      setTimeout(() => input.current?.focus(), 0);
    }
  }, [open]);

  const shown = useMemo(() => {
    const n = q.trim().toLocaleLowerCase('tr-TR');
    return n ? items.filter((x) => (x.label + ' ' + (x.hint ?? '')).toLocaleLowerCase('tr-TR').includes(n)) : items;
  }, [q, items]);

  if (!open) return null;
  const pick = (x?: PaletteItem) => {
    if (!x) return;
    setOpen(false);
    x.run();
  };

  return (
    <div className="palette-back" onMouseDown={() => setOpen(false)}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-in">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            placeholder="Sayfa veya eylem ara…"
            onChange={(e) => {
              setQ(e.target.value);
              setI(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setI((v) => Math.min(v + 1, shown.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setI((v) => Math.max(v - 1, 0));
              } else if (e.key === 'Enter') pick(shown[i]);
            }}
          />
          <span className="kbd">Esc</span>
        </div>
        <div className="palette-list">
          {shown.length === 0 && <div className="empty">Sonuç yok</div>}
          {shown.map((x, k) => (
            <div key={x.id} className={`palette-item ${k === i ? 'on' : ''}`} onMouseEnter={() => setI(k)} onClick={() => pick(x)}>
              <Icon name={x.icon} />
              <span>{x.label}</span>
              {x.hint && <span className="faint" style={{ marginLeft: 'auto', fontSize: 12 }}>{x.hint}</span>}
            </div>
          ))}
        </div>
        <div className="palette-foot faint">
          <span><span className="kbd">↑</span> <span className="kbd">↓</span> gezin</span>
          <span><span className="kbd">Enter</span> aç</span>
          <span><span className="kbd">Ctrl</span> + <span className="kbd">K</span> aç/kapat</span>
        </div>
      </div>
    </div>
  );
}
