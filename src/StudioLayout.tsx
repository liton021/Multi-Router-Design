import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, LayoutDashboard, Menu, Plus, Trash2, X } from 'lucide-react';

type StudioLayoutProps = {
  title: string;
  conversations: { id: string; title: string; detail: string }[];
  emptyHint: string;
  currentId: string | null;
  sending: boolean;
  onSelect: (id: string | null) => void;
  onClear: () => void;
  onDashboard: () => void;
  links: ReactNode;
  toolbar: ReactNode;
  children: ReactNode;
};

export function StudioLayout({
  title, conversations, emptyHint, currentId, sending, onSelect, onClear, onDashboard, links, toolbar, children,
}: StudioLayoutProps) {
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!open) return;
    const dialog = drawer.current!;
    const desktop = window.matchMedia('(min-width: 931px)');
    const close = () => setOpen(false);
    desktop.addEventListener('change', close);
    dialog.showModal();
    return () => {
      desktop.removeEventListener('change', close);
      dialog.close();
    };
  }, [open]);

  function select(id: string | null) {
    onSelect(id);
    setOpen(false);
  }

  const sidebar = <>
    <div className="image-sidebar-head">
      <div className="image-sidebar-brand"><img src="/mark.svg" alt="" width="38" /><strong>{title}</strong></div>
      <button className="icon-button image-sidebar-close" aria-label="Close conversation list" onClick={() => setOpen(false)}><X /></button>
    </div>
    <button className="image-sidebar-new" disabled={sending} onClick={() => select(null)}><Plus size={16} /> New conversation</button>
    <div className="image-sidebar-label">Conversations</div>
    <div className="image-sidebar-list">
      {!conversations.length && <p className="image-sidebar-empty">{emptyHint}</p>}
      {conversations.map(({ id, title, detail }) => (
        <button key={id} disabled={sending} className={`image-sidebar-item ${id === currentId ? 'active' : ''}`}
          aria-current={id === currentId ? 'true' : undefined} onClick={() => select(id)}>
          <span className="image-sidebar-item-title">{title}</span>
          <span className="image-sidebar-item-meta">{detail}</span>
        </button>
      ))}
    </div>
    <div className="image-sidebar-foot">
      {links}
      <button className="image-sidebar-link" onClick={onDashboard}><LayoutDashboard size={15} /> Dashboard</button>
      <button className="image-sidebar-link image-sidebar-clear" disabled={!currentId || sending} onClick={() => { onClear(); setOpen(false); }}>
        <Trash2 size={15} /> Clear current
      </button>
    </div>
  </>;

  return <section className="image-screen" aria-label={title}>
    <aside className="image-sidebar" aria-label="Conversations">{sidebar}</aside>
    {open && <dialog ref={drawer} className="conversation-drawer" aria-label="Conversations"
      onCancel={() => setOpen(false)} onClick={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <div className="image-sidebar">{sidebar}</div>
    </dialog>}
    <main className="image-main">
      <header className="image-screen-topbar">
        <button className="icon-button image-hamburger" aria-label="Open conversation list" aria-expanded={open} onClick={() => setOpen(true)}><Menu /></button>
        <button className="button button-secondary image-back" aria-label="Dashboard" onClick={onDashboard}>
          <ArrowLeft size={16} /><span className="image-back-label">Dashboard</span>
        </button>
        <div className="image-top-actions">{toolbar}</div>
      </header>
      {children}
    </main>
  </section>;
}
